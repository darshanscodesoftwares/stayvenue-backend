import { gstBreakdowns } from '../billing/gst.js';
import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import type { Db } from '../../database/query.js';
import { audit, db, groupBy, one, paginate } from '../../database/query.js';
import {
  ApiError,
  date,
  dateQuery,
  id,
  money,
  name,
  pageQuery,
  paramId,
  quantity,
  reasons,
  send,
} from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';
import {
  paymentStatuses,
  pricing,
  validatePricing,
} from '../billing/validation.js';
import { settingsSql, type Settings } from '../settings/settings.js';
import { printInvoice } from './print.js';
import { printRentalInvoice } from './rentalPrint.js';

const invoiceStatus = z.enum(['draft', 'issued', 'cancelled']);
const invoiceLine = z.object({
  kind: z.enum(['lodging', 'venue', 'service', 'rent']).default('service'),
  description: name,
  quantity: quantity.default('1'),
  unit: name.default('item'),
  unit_price: money,
  hsn: z
    .string()
    .trim()
    .regex(/^(\d{4,8})?$/, 'Enter a 4 to 8 digit HSN/SAC code')
    .default(''),
});
const invoiceInput = z.object({
  customer_id: id,
  invoice_date: date.optional(),
  items: z.array(invoiceLine).min(1).max(70),
  ...pricing,
});

type InvoiceHead = {
  id: string;
  status: 'draft' | 'issued' | 'cancelled';
  booking_id: string | null;
  customer_id: string;
  customer_snapshot: Record<string, string> | null;
  business_snapshot: Settings | null;
  number: string | null;
  currency: string;
  invoice_day: string;
  booking_reference: string | null;
  cancellation: object | null;
  priced_subtotal: string;
  subtotal: string;
  package_price: string | null;
  discount: string;
  taxable: string;
  tax: string;
  tax_rate: string;
  total: string;
  paid: string;
  balance: string;
};
export type InvoiceItem = z.infer<typeof invoiceLine> & {
  id: string;
  amount: string;
};

async function customerDetails(client: Db, id: string) {
  return one<Record<string, string>>(
    client,
    'SELECT name,mobile,email,address,gstin FROM customers WHERE id=$1',
    [id],
  );
}
async function snapshotSettings(client: Db) {
  return one<Settings>(client, settingsSql);
}
export async function invoiceDetail(client: Db, invoiceId: string) {
  const [invoice] = await invoiceDetails(client, [invoiceId]);
  if (!invoice) throw new ApiError(404, 'NOT_FOUND', 'Record not found');
  return invoice;
}

/** Several invoices at once, with a fixed number of queries. */
export async function invoiceDetails(
  client: Db,
  ids: string[],
  { logo = true } = {},
) {
  const heads = await client.query<InvoiceHead>(
    `SELECT summary.*,${logo ? '' : "summary.business_snapshot - 'logo' AS business_snapshot,"}summary.invoice_date::text AS invoice_day,
       cancellation.details AS cancellation, booking.cancelled_reason AS cancellation_reason
       FROM invoice_summary summary
       LEFT JOIN booking_cancellations cancellation ON cancellation.booking_id=summary.booking_id
       LEFT JOIN bookings booking ON booking.id=summary.booking_id WHERE summary.id=ANY($1::uuid[])`,
    [ids],
  );
  const lines = await client.query<InvoiceItem & { invoice_id: string }>(
    'SELECT *,round(quantity*unit_price,2) AS amount FROM invoice_items WHERE invoice_id=ANY($1::uuid[]) ORDER BY position',
    [ids],
  );
  const payments = await client.query<{
    invoice_id: string | null;
    booking_id: string | null;
    receipt_number: string;
    method: string;
    amount: string;
    refunded: string;
    received_at: Date;
  }>(
    `SELECT id,invoice_id,booking_id,receipt_number,method,amount,net,refunded,reference,notes,received_at,currency,refundable_payment(id) AS refundable_amount,
      (SELECT request_id FROM payments WHERE id=payment_balances.id) AS request_id FROM payment_balances
      WHERE kind='payment' AND (invoice_id=ANY($1::uuid[]) OR booking_id=ANY($2::uuid[])) ORDER BY received_at DESC`,
    [ids, heads.rows.flatMap((head) => head.booking_id ?? [])],
  );
  const rentals = await client.query<{
    invoice_id: string;
    lease_id: string;
    shop: string;
    month: string;
    month_label: string;
    period_start: string | null;
    period_end: string | null;
    rental_ends: string | null;
  }>(
    `SELECT invoice_id,lease_id,shop,to_char(month,'YYYY-MM') AS month,period_start::text,period_end::text,rental_ends::text,
      CASE WHEN period_start IS NULL OR (extract(day FROM period_start)=1 AND period_end=(period_start + interval '1 month')::date - 1)
        THEN to_char(month,'FMMonth YYYY')
        ELSE to_char(period_start,'FMDD Mon YYYY') || ' to ' || to_char(period_end,'FMDD Mon YYYY') END AS month_label
      FROM rental_invoices WHERE invoice_id=ANY($1::uuid[])`,
    [ids],
  );
  const people = await client.query<{
    id: string;
    details: Record<string, string>;
  }>(
    `SELECT id,jsonb_build_object('name',name,'mobile',mobile,'email',email,'address',address,'gstin',gstin) AS details
      FROM customers WHERE id=ANY($1::uuid[])`,
    [heads.rows.map((head) => head.customer_id)],
  );
  const customers = new Map(people.rows.map((row) => [row.id, row.details]));
  const settings = await snapshotSettings(client);
  const gst = await gstBreakdowns(client, ids, 'invoice');
  // A booking's payments also count for its invoice.
  const paymentsOf = groupBy(
    payments.rows,
    (row) => row.booking_id ?? row.invoice_id ?? '',
  );
  const linesOf = groupBy(lines.rows, (row) => row.invoice_id);
  return heads.rows.map((head) => {
    const { customer_snapshot, business_snapshot, ...publicHead } = head;
    return {
      ...publicHead,
      gst_breakdown: gst.get(head.id),
      rental: rentals.rows.find((row) => row.invoice_id === head.id),
      items: linesOf.get(head.id) ?? [],
      payments: paymentsOf.get(head.booking_id ?? head.id) ?? [],
      customer: customer_snapshot ?? customers.get(head.customer_id) ?? {},
      business: business_snapshot ?? {
        ...settings,
        ...(logo ? {} : { logo: '' }),
      },
    };
  });
}

export type PrintableInvoice = Awaited<ReturnType<typeof invoiceDetail>> & {
  /** Printed as a price estimate to send before the real invoice. */
  proforma?: boolean;
};

async function lockInvoice(client: Db, invoiceId: string) {
  const link = await one<{ booking_id: string | null }>(
    client,
    'SELECT booking_id FROM invoices WHERE id=$1',
    [invoiceId],
  );
  if (link.booking_id)
    await one(client, 'SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [
      link.booking_id,
    ]);
  return one<InvoiceHead>(
    client,
    'SELECT * FROM invoices WHERE id=$1 FOR UPDATE',
    [invoiceId],
  );
}

export async function setItems(
  client: Db,
  invoiceId: string,
  items: z.output<typeof invoiceLine>[],
) {
  for (const [index, item] of items.entries()) {
    await client.query(
      `INSERT INTO invoice_items(invoice_id,kind,description,quantity,unit,unit_price,position,hsn)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        invoiceId,
        item.kind,
        item.description,
        item.quantity,
        item.unit,
        item.unit_price,
        index,
        item.hsn,
      ],
    );
  }
}

/** The booking's current invoice, or a new draft with the same charges. */
async function draftFromBooking(client: Db, booking_id: string) {
  const booking = await one(
    client,
    'SELECT * FROM bookings WHERE id=$1 FOR UPDATE',
    [booking_id],
  );
  if (booking.status === 'cancelled')
    throw new ApiError(
      409,
      'BOOKING_CANCELLED',
      'A cancelled booking cannot be invoiced.',
    );
  const existing = await client.query<{ id: string }>(
    "SELECT id FROM invoices WHERE booking_id=$1 AND status <> 'cancelled'",
    [booking_id],
  );
  if (existing.rows[0])
    return { invoiceId: existing.rows[0].id, created: false };
  const settings = await snapshotSettings(client);
  const invoice = await one<InvoiceHead>(
    client,
    `INSERT INTO invoices
      (booking_id,customer_id,invoice_date,package_price,discount_type,discount_value,tax_rate,currency)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      booking_id,
      booking.customer_id,
      settings.today,
      booking.package_price,
      booking.discount_type,
      booking.discount_value,
      booking.tax_rate,
      booking.currency,
    ],
  );
  await client.query(
    'DELETE FROM gst_profiles WHERE record_id=$1 AND NOT EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=$2)',
    [invoice.id, booking_id],
  );
  // The invoice keeps the rate the booking was quoted at.
  await client.query(
    'UPDATE gst_profiles SET gst_rate=booking.gst_rate FROM gst_profiles booking WHERE gst_profiles.record_id=$1 AND booking.record_id=$2',
    [invoice.id, booking_id],
  );
  await client.query(
    `INSERT INTO invoice_items(invoice_id,kind,description,quantity,unit,unit_price,position)
      SELECT $1,kind,description,quantity,unit,unit_price,position FROM booking_items WHERE booking_id=$2`,
    [invoice.id, booking_id],
  );
  return { invoiceId: invoice.id, created: true };
}

/** An invoice issued offline sends the total it showed, which must still be right. */
const issueInput = z.object({ expected_total: money.optional() });

async function issueInvoice(
  client: Db,
  invoiceId: string,
  actor: string,
  expected?: string,
) {
  const invoice = await lockInvoice(client, invoiceId);
  if (expected !== undefined) {
    const { same } = await one<{ same: boolean }>(
      client,
      'SELECT total=$2::numeric AS same FROM invoice_summary WHERE id=$1',
      [invoiceId, expected],
    );
    if (!same)
      throw new ApiError(
        409,
        'INVOICE_CHANGED',
        'The charges changed after this invoice was made offline. Discard it, check the booking or bill, and issue it again.',
      );
  }
  if (invoice.status === 'issued') return invoiceDetail(client, invoiceId);
  if (invoice.status !== 'draft')
    throw new ApiError(
      409,
      'INVOICE_LOCKED',
      'Only a draft invoice can be issued.',
    );
  if (invoice.booking_id) {
    const booking = await one<{ status: string }>(
      client,
      'SELECT status FROM bookings WHERE id=$1',
      [invoice.booking_id],
    );
    if (booking.status === 'cancelled')
      throw new ApiError(
        409,
        'BOOKING_CANCELLED',
        'A cancelled booking cannot be invoiced.',
      );
  }
  const customer = await customerDetails(client, invoice.customer_id);
  const business = await snapshotSettings(client);
  const totals = await one<
    InvoiceHead & { discount_type: string; discount_value: string }
  >(client, 'SELECT * FROM invoice_summary WHERE id=$1', [invoiceId]);
  validatePricing(totals, totals);
  const rental = await client.query(
    'SELECT 1 FROM rental_invoices WHERE invoice_id=$1',
    [invoiceId],
  );
  const [series, prefix] = rental.rowCount
    ? ['rental_invoice_number', business.rental_invoice_prefix]
    : ['invoice_number', business.invoice_prefix];
  await client.query(
    `UPDATE invoices SET status='issued',number=$2 || '-' || nextval($5::regclass),
      issued_at=now(),updated_at=now(),customer_snapshot=$3,business_snapshot=$4 WHERE id=$1`,
    [invoiceId, prefix, customer, business, series],
  );
  await audit(client, actor, 'issued', 'invoice', invoiceId);
  return invoiceDetail(client, invoiceId);
}

export const invoiceRouter = Router();
invoiceRouter.get('/', async (req, res) => {
  const filters = pageQuery
    .extend({
      ...dateQuery.shape,
      status: invoiceStatus.optional(),
      payment_status: paymentStatuses.optional(),
      customer_id: id.optional(),
      type: z.enum(['booking', 'rental']).optional(),
    })
    .parse(req.query);
  send(
    res,
    await paginate(
      `SELECT id,number,booking_reference,booking_id,customer_name,status,invoice_date::text AS invoice_day,
    created_at,payment_status,total,paid,balance,currency,rental.shop,to_char(rental.month,'YYYY-MM') AS rental_month,rental.period_start::text,rental.period_end::text
    FROM invoice_summary LEFT JOIN rental_invoices rental ON rental.invoice_id=invoice_summary.id
    WHERE (coalesce(number,'Draft') || ' ' || customer_name || ' ' || coalesce(booking_reference,'') || ' ' || coalesce(rental.shop,'')) ILIKE '%' || $1 || '%'
      AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR payment_status=$3) AND ($4::uuid IS NULL OR customer_id=$4)
      AND ($5::date IS NULL OR invoice_date >= $5) AND ($6::date IS NULL OR invoice_date <= $6)
      AND ($7::text IS NULL OR (rental.invoice_id IS NOT NULL)=($7='rental'))`,
      [
        filters.q,
        filters.status ?? null,
        filters.payment_status ?? null,
        filters.customer_id ?? null,
        filters.from ?? null,
        filters.to ?? null,
        filters.type ?? null,
      ],
      filters.page,
      filters.limit,
      'created_at DESC,id',
    ),
  );
});
invoiceRouter.get('/:id', async (req, res) =>
  send(res, await invoiceDetail(db(), paramId(req))),
);

invoiceRouter.post('/from-booking', async (req, res) => {
  const input = issueInput
    .extend({ booking_id: id, issue: z.boolean().default(false) })
    .parse(req.body);
  const actor = account(res).id;
  const result = await onceTransaction(req, actor, async (client) => {
    const { invoiceId, created } = await draftFromBooking(
      client,
      input.booking_id,
    );
    if (created)
      await audit(client, actor, 'created', 'invoice', invoiceId, {
        bookingId: input.booking_id,
      });
    const data = input.issue
      ? await issueInvoice(client, invoiceId, actor, input.expected_total)
      : await invoiceDetail(client, invoiceId);
    return { data, created };
  });
  send(res, result.data, result.created ? 201 : 200);
});

for (const method of ['post', 'put'] as const) {
  const updating = method === 'put';
  invoiceRouter[method](updating ? '/:id' : '/', async (req, res) => {
    const input = invoiceInput.parse(req.body);
    const device = deviceDetails(req.body);
    const data = await onceTransaction(req, account(res).id, async (client) => {
      const settings = await snapshotSettings(client);
      const values = [
        input.customer_id,
        input.invoice_date ?? settings.today,
        input.package_price,
        input.discount_type,
        input.discount_value,
        input.tax_rate ?? settings.tax_rate,
      ];
      let invoiceId: string;
      if (updating) {
        invoiceId = paramId(req);
        const prior = await lockInvoice(client, invoiceId);
        if (prior.status !== 'draft')
          throw new ApiError(
            409,
            'INVOICE_LOCKED',
            'Only draft invoices can be edited.',
          );
        await checkVersion(
          client,
          'invoices',
          invoiceId,
          device.base_updated_at,
        );
        if (prior.booking_id && prior.customer_id !== input.customer_id)
          throw new ApiError(
            409,
            'BOOKING_CUSTOMER',
            'The customer is fixed by the booking.',
          );
        const rental = await client.query(
          'SELECT 1 FROM rental_invoices WHERE invoice_id=$1',
          [invoiceId],
        );
        if (rental.rowCount && prior.customer_id !== input.customer_id)
          throw new ApiError(
            409,
            'RENTAL_CUSTOMER',
            'The customer is fixed by the shop rental.',
          );
        await client.query(
          `UPDATE invoices SET customer_id=$1,invoice_date=$2,package_price=$3,discount_type=$4,
          discount_value=$5,tax_rate=$6,updated_at=now() WHERE id=$7`,
          [...values, invoiceId],
        );
        await client.query('DELETE FROM invoice_items WHERE invoice_id=$1', [
          invoiceId,
        ]);
      } else {
        invoiceId = (
          await one<InvoiceHead>(
            client,
            `INSERT INTO invoices(customer_id,invoice_date,package_price,discount_type,discount_value,tax_rate,currency,id)
          VALUES($1,$2,$3,$4,$5,$6,$7,coalesce($8::uuid,gen_random_uuid())) RETURNING id`,
            [...values, settings.currency, device.id ?? null],
          )
        ).id;
      }
      await setItems(client, invoiceId, input.items);
      const saved = await invoiceDetail(client, invoiceId);
      validatePricing(input, saved);
      await audit(
        client,
        account(res).id,
        updating ? 'updated' : 'created',
        'invoice',
        invoiceId,
      );
      return saved;
    });
    send(res, data, updating ? 200 : 201);
  });
}

invoiceRouter.post('/:id/issue', async (req, res) => {
  const invoiceId = paramId(req);
  const { expected_total } = issueInput.parse(req.body ?? {});
  const actor = account(res).id;
  const result = await onceTransaction(req, actor, (client) =>
    issueInvoice(client, invoiceId, actor, expected_total),
  );
  send(res, result);
});

invoiceRouter.post('/:id/cancel', adminOnly, async (req, res) => {
  const invoiceId = paramId(req);
  const { reason } = reasons.parse(req.body);
  const actor = account(res).id;
  const result = await onceTransaction(req, actor, async (client) => {
    const invoice = await lockInvoice(client, invoiceId);
    if (invoice.status === 'cancelled')
      throw new ApiError(
        409,
        'INVOICE_LOCKED',
        'This invoice is already cancelled.',
      );
    if (!invoice.booking_id) {
      const { paid } = await one<{ paid: boolean }>(
        client,
        'SELECT paid>0 AS paid FROM invoice_summary WHERE id=$1',
        [invoiceId],
      );
      if (paid)
        throw new ApiError(
          409,
          'PAYMENT_EXISTS',
          'Refund collected payments before cancelling this direct invoice.',
        );
    }
    await client.query(
      "UPDATE invoices SET status='cancelled',cancelled_reason=$2,updated_at=now() WHERE id=$1",
      [invoiceId, reason],
    );
    await audit(client, actor, 'cancelled', 'invoice', invoiceId, {
      reason,
    });
    return invoiceDetail(client, invoiceId);
  });
  send(res, result);
});

async function sendPdf(
  res: Response,
  invoice: Awaited<ReturnType<typeof invoiceDetail>>,
  inline: boolean,
  proforma = false,
) {
  if (proforma && (invoice.status !== 'draft' || invoice.cancellation))
    throw new ApiError(
      409,
      'PROFORMA_UNAVAILABLE',
      'A proforma is only for charges that have not been invoiced yet.',
    );
  if (
    proforma &&
    !invoice.rental &&
    !invoice.items.some((item) => item.kind === 'venue')
  )
    throw new ApiError(
      409,
      'PROFORMA_UNAVAILABLE',
      'A proforma is only for the hall and shop rent, not for rooms.',
    );
  const currentBusiness = await snapshotSettings(db());
  const print = invoice.rental ? printRentalInvoice : printInvoice;
  print(
    res,
    {
      ...invoice,
      proforma,
      business: { ...invoice.business, logo: currentBusiness.logo },
    },
    inline,
  );
}

invoiceRouter.get('/:id/pdf', async (req, res) => {
  await sendPdf(
    res,
    await invoiceDetail(db(), paramId(req)),
    req.query.inline === 'true',
    req.query.proforma === 'true',
  );
});

/** Priced exactly like the invoice would be, without creating one. */
invoiceRouter.get('/proforma/:id', async (req, res) => {
  const bookingId = paramId(req);
  const client = await db().connect();
  let invoice;
  try {
    await client.query('BEGIN');
    const { invoiceId } = await draftFromBooking(client, bookingId);
    invoice = await invoiceDetail(client, invoiceId);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  await sendPdf(res, invoice, true, true);
});
