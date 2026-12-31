import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../database/query.js';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import { audit, db, one, transaction } from '../../database/query.js';
import {
  ApiError,
  date,
  id,
  money,
  paramId,
  positiveMoney,
  send,
} from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';
import { setItems } from '../invoices/invoices.js';
import { settingsSql, type Settings } from '../settings/settings.js';

// Renting non-residential property, and the code SRC prints for maintenance.
const rentCode = '997212';
const maintenanceCode = '998719';

const month = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Choose a month');
const leaseInput = z
  .object({
    customer_id: id,
    monthly_rent: positiveMoney,
    monthly_maintenance: money.default('0'),
    security_deposit: money.default('0'),
    starts_on: date,
    ends_on: date.nullish().transform((value) => value ?? null),
  })
  .refine(
    ({ starts_on, ends_on }) => !ends_on || ends_on >= starts_on,
    'The end date must be on or after the start date',
  );

/** A rental counts for every month it covers at least one day of. */
const coversMonth = `lease.starts_on < ($1::date + interval '1 month')
  AND (lease.ends_on IS NULL OR lease.ends_on >= $1::date)`;
/** A month's bill starts on the rental's own day, if it has not ended by then. */
const periodStart = 'rental_period_start(lease.starts_on,$1::date)';
const billable = `(${coversMonth} AND ${periodStart} <= coalesce(lease.ends_on,'infinity'))`;
const currentBill = `SELECT 1 FROM rental_invoices bill JOIN invoices i ON i.id=bill.invoice_id
  WHERE bill.lease_id=lease.id AND bill.month=$1::date AND i.status<>'cancelled'`;

export const rentalRouter = Router();

rentalRouter.get('/', async (req, res) => {
  const settings = await one<Settings>(db(), settingsSql);
  const chosen = month
    .default(settings.today.slice(0, 7))
    .parse(req.query.month);
  const { rows } = await db().query(
    `SELECT shop.id AS shop_id,shop.number AS shop,shop.business_type,shop.default_price::text,
      lease.id AS lease_id,lease.customer_id,customer.name AS tenant,customer.mobile,
      customer.email,customer.address,customer.gstin,
      lease.monthly_rent::text,lease.monthly_maintenance::text,lease.security_deposit::text,
      lease.starts_on::text,lease.ends_on::text,lease.updated_at,
      ${billable} AS billable,${periodStart}::text AS period_start,${periodStart}<=$2::date AS due,
      bill.id AS invoice_id,bill.number AS invoice_number,bill.status AS invoice_status,
      bill.payment_status,bill.total,bill.balance,
      coalesce((SELECT sum(summary.balance) FROM rental_invoices past
        JOIN invoice_summary summary ON summary.id=past.invoice_id
        WHERE past.lease_id=lease.id AND past.month<$1::date AND summary.status='issued'),0) AS earlier_dues
     FROM shops shop
     LEFT JOIN shop_leases lease ON lease.shop_id=shop.id AND ${coversMonth}
     LEFT JOIN customers customer ON customer.id=lease.customer_id
     LEFT JOIN LATERAL (
       SELECT summary.* FROM rental_invoices link JOIN invoice_summary summary ON summary.id=link.invoice_id
       WHERE link.lease_id=lease.id AND link.month=$1::date AND summary.status<>'cancelled' LIMIT 1
     ) bill ON true
     WHERE shop.active OR lease.id IS NOT NULL
     ORDER BY shop.number,lease.starts_on`,
    [chosen + '-01', settings.today],
  );
  send(res, { month: chosen, currency: settings.currency, items: rows });
});

/** One shop with everyone who rents or rented it, and all its bills. */
rentalRouter.get('/shops/:id', async (req, res) => {
  const shopId = paramId(req);
  const [settings, shop, rentals, bills] = await Promise.all([
    one<Settings>(db(), settingsSql),
    one(
      db(),
      `SELECT id,number,business_type,area,default_price::text,notes,active,updated_at
        FROM shops WHERE id=$1`,
      [shopId],
    ),
    db().query(
      `SELECT lease.id,lease.customer_id,customer.name AS tenant,customer.mobile,customer.email,
        customer.gstin,customer.address,lease.monthly_rent::text,lease.monthly_maintenance::text,
        lease.security_deposit::text,lease.starts_on::text,lease.ends_on::text
       FROM shop_leases lease JOIN customers customer ON customer.id=lease.customer_id
       WHERE lease.shop_id=$1 ORDER BY lease.starts_on DESC,lease.id`,
      [shopId],
    ),
    db().query(
      `SELECT summary.id,summary.number,summary.status,summary.payment_status,summary.customer_name,
        to_char(link.month,'YYYY-MM') AS month,link.period_start::text,link.period_end::text,
        summary.total,summary.paid,summary.balance
       FROM rental_invoices link JOIN shop_leases lease ON lease.id=link.lease_id
       JOIN invoice_summary summary ON summary.id=link.invoice_id
       WHERE lease.shop_id=$1 ORDER BY link.month DESC,summary.id LIMIT 120`,
      [shopId],
    ),
  ]);
  send(res, {
    currency: settings.currency,
    today: settings.today,
    shop,
    rentals: rentals.rows,
    bills: bills.rows,
  });
});

async function checkFree(
  client: Db,
  shopId: string,
  input: z.output<typeof leaseInput>,
  except: string | null,
) {
  const taken = await client.query(
    `SELECT 1 FROM shop_leases WHERE shop_id=$1 AND id IS DISTINCT FROM $4
      AND daterange(starts_on,ends_on,'[]') && daterange($2::date,$3::date,'[]')`,
    [shopId, input.starts_on, input.ends_on, except],
  );
  if (taken.rowCount)
    throw new ApiError(
      409,
      'SHOP_RENTED',
      'This shop already has a tenant during those dates. End that rental first.',
    );
}

for (const method of ['post', 'put'] as const) {
  const updating = method === 'put';
  rentalRouter[method](
    updating ? '/leases/:id' : '/leases',
    adminOnly,
    async (req, res) => {
      const input = leaseInput.parse(req.body);
      const values = [
        input.customer_id,
        input.monthly_rent,
        input.monthly_maintenance,
        input.security_deposit,
        input.starts_on,
        input.ends_on,
      ];
      const device = deviceDetails(req.body);
      const result = await onceTransaction(
        req,
        account(res).id,
        async (client) => {
          const prior = updating
            ? await one<{
                id: string;
                shop_id: string;
                customer_id: string;
                starts_on: string;
              }>(
                client,
                'SELECT id,shop_id,customer_id,starts_on::text FROM shop_leases WHERE id=$1',
                [paramId(req)],
              )
            : null;
          if (prior)
            await checkVersion(
              client,
              'shop_leases',
              prior.id,
              device.base_updated_at,
            );
          const { today } = await one<Settings>(client, settingsSql);
          const shopId = prior?.shop_id ?? id.parse(req.body.shop_id);
          // Two people cannot give the same shop to different tenants.
          await one(client, 'SELECT id FROM shops WHERE id=$1 FOR UPDATE', [
            shopId,
          ]);
          await checkFree(client, shopId, input, prior?.id ?? null);
          if (prior && prior.customer_id !== input.customer_id) {
            const billed = await client.query(
              'SELECT 1 FROM rental_invoices WHERE lease_id=$1 LIMIT 1',
              [prior.id],
            );
            if (billed.rowCount)
              throw new ApiError(
                409,
                'RENTAL_BILLED',
                'This tenant already has bills. End this rental and add the new tenant.',
              );
          }
          const lease = prior
            ? await one<{ id: string }>(
                client,
                `UPDATE shop_leases SET customer_id=$1,monthly_rent=$2,monthly_maintenance=$3,
                security_deposit=$4,starts_on=$5,ends_on=$6,updated_at=now() WHERE id=$7 RETURNING id,updated_at`,
                [...values, prior.id],
              )
            : await one<{ id: string }>(
                client,
                `INSERT INTO shop_leases(customer_id,monthly_rent,monthly_maintenance,security_deposit,starts_on,ends_on,shop_id,billed_through,id)
                VALUES($1,$2,$3,$4,$5,$6,$7,rental_billed_before($5,$8),coalesce($9::uuid,gen_random_uuid())) RETURNING id,updated_at`,
                [...values, shopId, today, device.id ?? null],
              );
          if (prior && prior.starts_on !== input.starts_on)
            await client.query(
              `UPDATE shop_leases SET billed_through=rental_billed_before(starts_on,$2)
              WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM rental_invoices WHERE lease_id=$1)`,
              [prior.id, today],
            );
          // Anyone renting a shop is listed as a tenant.
          await client.query(
            "UPDATE customers SET kind='tenant' WHERE id=$1 AND kind<>'tenant'",
            [input.customer_id],
          );
          await audit(
            client,
            account(res).id,
            updating ? 'updated' : 'created',
            'shop_lease',
            lease.id,
          );
          await billDue(client, lease.id);
          return lease;
        },
      );
      send(res, result, updating ? 200 : 201);
    },
  );
}

/** Drafts a month's bills, skipping any rental already billed for it. */
async function billMonth(
  client: Db,
  bill: {
    month: string;
    lease: string | null;
    dueOnly: boolean;
    /** The ID a device already gave the bill of this one shop. */
    invoice?: string;
  },
  actor: string | null,
) {
  const settings = await one<Settings>(client, settingsSql);
  // Locked first, then checked, so a double click cannot bill a month twice.
  await client.query(
    `SELECT lease.id FROM shop_leases lease WHERE ${coversMonth}
      AND ($2::uuid IS NULL OR lease.id=$2) ORDER BY lease.id FOR UPDATE`,
    [bill.month, bill.lease],
  );
  const { rows } = await client.query<{
    id: string;
    customer_id: string;
    shop: string;
    monthly_rent: string;
    monthly_maintenance: string;
    starts: string;
    ends: string;
    ends_on: string | null;
    label: string;
  }>(
    `SELECT id,customer_id,shop,monthly_rent,monthly_maintenance,ends_on::text,starts::text,ends::text,
      CASE WHEN extract(day FROM starts)=1 AND ends=(starts + interval '1 month')::date - 1
        THEN 'for the month of ' || to_char(starts,'FMMonth YYYY')
        ELSE 'from ' || to_char(starts,'FMDD Mon YYYY') || ' to ' || to_char(ends,'FMDD Mon YYYY') END AS label
     FROM (SELECT lease.id,lease.customer_id,shop.number AS shop,lease.monthly_rent::text,
        lease.monthly_maintenance::text,lease.ends_on,${periodStart} AS starts,
        least(rental_period_start(lease.starts_on,($1::date + interval '1 month')::date) - 1,lease.ends_on) AS ends
       FROM shop_leases lease JOIN shops shop ON shop.id=lease.shop_id
       WHERE ${billable} AND ($2::uuid IS NULL OR lease.id=$2) AND NOT EXISTS(${currentBill})
         AND (NOT $3::boolean OR ${periodStart}<=$4::date)) due
     ORDER BY shop`,
    [bill.month, bill.lease, bill.dueOnly, settings.today],
  );
  const invoices: string[] = [];
  for (const lease of rows) {
    const invoice = await one<{ id: string }>(
      client,
      `INSERT INTO invoices(customer_id,invoice_date,discount_type,discount_value,tax_rate,currency,id)
        VALUES($1,$2,'fixed',0,$3,$4,coalesce($5::uuid,gen_random_uuid())) RETURNING id`,
      [
        lease.customer_id,
        settings.today,
        settings.tax_rate,
        settings.currency,
        bill.invoice ?? null,
      ],
    );
    await client.query(
      `INSERT INTO rental_invoices(invoice_id,lease_id,month,shop,period_start,period_end,rental_ends)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        invoice.id,
        lease.id,
        bill.month,
        lease.shop,
        lease.starts,
        lease.ends,
        lease.ends_on,
      ],
    );
    const line = { quantity: '1', unit: 'month', kind: 'rent' as const };
    await setItems(client, invoice.id, [
      {
        ...line,
        description: `Shop rent ${lease.label}`,
        unit_price: lease.monthly_rent,
        hsn: rentCode,
      },
      ...(Number(lease.monthly_maintenance) > 0
        ? [
            {
              ...line,
              description: `Common Area Maintenance Charges (CAM) ${lease.label}`,
              unit_price: lease.monthly_maintenance,
              hsn: maintenanceCode,
            },
          ]
        : []),
    ]);
    await audit(client, actor, 'created', 'invoice', invoice.id, {
      leaseId: lease.id,
      month: bill.month.slice(0, 7),
      automatic: actor === null,
    });
    invoices.push(invoice.id);
  }
  return invoices;
}

/** Drafts every bill whose start date has come, once per rental and month. */
async function billDue(client: Db, only: string | null = null) {
  const { today } = await one<Settings>(client, settingsSql);
  await client.query(
    'SELECT id FROM shop_leases WHERE $1::uuid IS NULL OR id=$1 ORDER BY id FOR UPDATE',
    [only],
  );
  const { rows } = await client.query<{ id: string; month: string }>(
    `SELECT lease.id,due.month::date::text AS month FROM shop_leases lease
      CROSS JOIN LATERAL generate_series(
        greatest(lease.billed_through + interval '1 month',date_trunc('month',lease.starts_on)),
        date_trunc('month',$1::date),interval '1 month') AS due(month)
      WHERE ($2::uuid IS NULL OR lease.id=$2)
        AND rental_period_start(lease.starts_on,due.month::date)<=least($1::date,lease.ends_on)
      ORDER BY due.month,lease.id`,
    [today, only],
  );
  let created = 0;
  for (const { id: lease, month: due } of rows) {
    created += (
      await billMonth(client, { month: due, lease, dueOnly: true }, null)
    ).length;
    await client.query('UPDATE shop_leases SET billed_through=$2 WHERE id=$1', [
      lease,
      due,
    ]);
  }
  return created;
}
export const createDueBills = () => transaction((client) => billDue(client));

/** Creates missing bills as drafts, to check before issuing. One shop can be billed early. */
rentalRouter.post('/bills', async (req, res) => {
  const input = z
    .object({ month, lease_id: id.optional(), invoice_id: id.optional() })
    .parse(req.body);
  const first = input.month + '-01';
  const result = await onceTransaction(req, account(res).id, async (client) => {
    const { today } = await one<Settings>(client, settingsSql);
    const { early } = await one<{ early: boolean }>(
      client,
      `SELECT $1::date > date_trunc('month',$2::date) + interval '1 month' AS early`,
      [first, today],
    );
    if (early)
      throw new ApiError(
        422,
        'BILL_TOO_EARLY',
        'Bills can be created up to one month ahead.',
      );
    const created = await billMonth(
      client,
      {
        month: first,
        lease: input.lease_id ?? null,
        dueOnly: !input.lease_id,
        invoice: input.lease_id && input.invoice_id,
      },
      account(res).id,
    );
    if (created.length || !input.lease_id)
      return { created: created.length, invoices: created };
    // Already billed, perhaps automatically: the device continues with that bill.
    const current = await client.query<{ id: string }>(
      `SELECT i.id FROM rental_invoices bill JOIN invoices i ON i.id=bill.invoice_id
        WHERE bill.lease_id=$1 AND bill.month=$2 AND i.status<>'cancelled'`,
      [input.lease_id, first],
    );
    if (!current.rows[0] && input.invoice_id)
      throw new ApiError(
        409,
        'NOT_BILLABLE',
        'This rental has no bill to create for that month.',
      );
    return { created: 0, invoices: current.rows.map((row) => row.id) };
  });
  send(res, result, 201);
});
