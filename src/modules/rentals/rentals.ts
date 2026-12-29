import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../database/query.js';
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
      lease.starts_on::text,lease.ends_on::text,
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
    [chosen + '-01'],
  );
  send(res, { month: chosen, currency: settings.currency, items: rows });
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
      const result = await transaction(async (client) => {
        const prior = updating
          ? await one<{ id: string; shop_id: string; customer_id: string }>(
              client,
              'SELECT id,shop_id,customer_id FROM shop_leases WHERE id=$1',
              [paramId(req)],
            )
          : null;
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
                security_deposit=$4,starts_on=$5,ends_on=$6,updated_at=now() WHERE id=$7 RETURNING id`,
              [...values, prior.id],
            )
          : await one<{ id: string }>(
              client,
              `INSERT INTO shop_leases(customer_id,monthly_rent,monthly_maintenance,security_deposit,starts_on,ends_on,shop_id)
                VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
              [...values, shopId],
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
        return lease;
      });
      send(res, result, updating ? 200 : 201);
    },
  );
}

/** Creates the month's missing bills as drafts, to check before issuing. */
rentalRouter.post('/bills', async (req, res) => {
  const input = z.object({ month, lease_id: id.optional() }).parse(req.body);
  const first = input.month + '-01';
  const created = await transaction(async (client) => {
    const settings = await one<Settings>(client, settingsSql);
    const { early } = await one<{ early: boolean }>(
      client,
      `SELECT $1::date > date_trunc('month',$2::date) + interval '1 month' AS early`,
      [first, settings.today],
    );
    if (early)
      throw new ApiError(
        422,
        'BILL_TOO_EARLY',
        'Bills can be created up to one month ahead.',
      );
    // Locked first, then checked, so a double click cannot bill a month twice.
    await client.query(
      `SELECT lease.id FROM shop_leases lease WHERE ${coversMonth}
        AND ($2::uuid IS NULL OR lease.id=$2) ORDER BY lease.id FOR UPDATE`,
      [first, input.lease_id ?? null],
    );
    const { rows } = await client.query<{
      id: string;
      customer_id: string;
      shop: string;
      monthly_rent: string;
      monthly_maintenance: string;
      label: string;
    }>(
      `SELECT lease.id,lease.customer_id,shop.number AS shop,lease.monthly_rent::text,
        lease.monthly_maintenance::text,to_char($1::date,'FMMonth YYYY') AS label
       FROM shop_leases lease JOIN shops shop ON shop.id=lease.shop_id
       WHERE ${coversMonth} AND ($2::uuid IS NULL OR lease.id=$2) AND NOT EXISTS(${currentBill})
       ORDER BY shop.number`,
      [first, input.lease_id ?? null],
    );
    const invoices: string[] = [];
    for (const lease of rows) {
      const invoice = await one<{ id: string }>(
        client,
        `INSERT INTO invoices(customer_id,invoice_date,discount_type,discount_value,tax_rate,currency)
          VALUES($1,$2,'fixed',0,$3,$4) RETURNING id`,
        [
          lease.customer_id,
          settings.today,
          settings.tax_rate,
          settings.currency,
        ],
      );
      await client.query(
        'INSERT INTO rental_invoices(invoice_id,lease_id,month,shop) VALUES($1,$2,$3,$4)',
        [invoice.id, lease.id, first, lease.shop],
      );
      const line = { quantity: '1', unit: 'month' };
      await setItems(client, invoice.id, [
        {
          ...line,
          kind: 'rent',
          description: `Shop rent for the month of ${lease.label}`,
          unit_price: lease.monthly_rent,
          hsn: rentCode,
        },
        ...(Number(lease.monthly_maintenance) > 0
          ? [
              {
                ...line,
                kind: 'rent' as const,
                description: `Common Area Maintenance Charges (CAM) for the month of ${lease.label}`,
                unit_price: lease.monthly_maintenance,
                hsn: maintenanceCode,
              },
            ]
          : []),
      ]);
      await audit(client, account(res).id, 'created', 'invoice', invoice.id, {
        leaseId: lease.id,
        month: input.month,
      });
      invoices.push(invoice.id);
    }
    return invoices;
  });
  send(res, { created: created.length, invoices: created }, 201);
});
