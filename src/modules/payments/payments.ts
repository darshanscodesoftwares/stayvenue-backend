import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../database/query.js';
import { deviceDetails } from '../../database/idempotency.js';
import { audit, db, one, paginate, transaction } from '../../database/query.js';
import {
  ApiError,
  dateQuery,
  id,
  pageQuery,
  paramId,
  paymentMethod,
  positiveMoney,
  reasons,
  send,
  text,
} from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';
import { paymentPdf } from '../invoices/print.js';

const parentType = z.enum(['booking', 'invoice']);
const inputSchema = z.object({
  parent_type: parentType,
  parent_id: id,
  request_id: id,
  amount: positiveMoney,
  kind: z.enum(['payment', 'deposit']).default('payment'),
  method: paymentMethod,
  reference: text,
  notes: text,
  // When the money was collected, if it was recorded offline.
  received_at: z.iso.datetime({ offset: true }).optional(),
  // The payments shown when this one was typed in.
  known: z.array(id).max(1000).optional(),
});

type Target = {
  booking: string | null;
  invoice: string | null;
  status: string;
  currency: string;
  balance: string;
};
type PaymentRecord = {
  id: string;
  booking_id: string | null;
  invoice_id: string | null;
  amount: string;
  method: string;
  kind: string;
  reference: string;
  notes: string;
};

async function lockTarget(
  client: Db,
  type: 'booking' | 'invoice',
  recordId: string,
): Promise<Target> {
  const link =
    type === 'invoice'
      ? await one<{ booking_id: string | null }>(
          client,
          'SELECT booking_id FROM invoices WHERE id=$1',
          [recordId],
        )
      : null;
  const bookingId = type === 'booking' ? recordId : (link?.booking_id ?? null);
  if (bookingId)
    await one(client, 'SELECT id FROM bookings WHERE id=$1 FOR UPDATE', [
      bookingId,
    ]);
  if (type === 'invoice')
    await one(client, 'SELECT id FROM invoices WHERE id=$1 FOR UPDATE', [
      recordId,
    ]);

  const summary = await one<{
    status: string;
    currency: string;
    balance: string;
  }>(
    client,
    `SELECT status,currency,balance FROM ${type === 'booking' ? 'booking_summary' : 'invoice_summary'} WHERE id=$1`,
    [recordId],
  );
  return {
    booking: bookingId,
    invoice: bookingId ? null : recordId,
    ...summary,
  };
}

/** Refuses a change of a payment that was refunded since it was read. */
export async function checkRefunds(
  client: Db,
  paymentId: string,
  known: number | undefined,
) {
  if (known === undefined) return;
  const { same } = await one<{ same: boolean }>(
    client,
    'SELECT refunded=$2::numeric AS same FROM payment_balances WHERE id=$1',
    [paymentId, known],
  );
  if (!same)
    throw new ApiError(
      409,
      'REFUND_CHECK',
      'Another refund was recorded on this payment in the meantime. Check it before you go on.',
    );
}

export const paymentRouter = Router();
paymentRouter.get('/', async (req, res) => {
  const filters = pageQuery
    .extend({ ...dateQuery.shape, method: paymentMethod.optional() })
    .parse(req.query);
  send(
    res,
    await paginate(
      `SELECT p.id,p.receipt_number,p.kind,p.method,p.amount,p.net,p.refunded,p.currency,p.reference,p.notes,p.received_at,refundable_payment(p.id) AS refundable_amount,
    coalesce(i.number,b.reference) AS target_reference,c.name AS customer_name
    FROM payment_balances p LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN invoices i ON i.id=p.invoice_id
    JOIN customers c ON c.id=coalesce(b.customer_id,i.customer_id) CROSS JOIN business_settings s
    WHERE s.id AND (p.receipt_number || ' ' || c.name || ' ' || p.reference) ILIKE '%' || $1 || '%'
      AND ($2::text IS NULL OR p.method=$2) AND ($3::date IS NULL OR (p.received_at AT TIME ZONE s.timezone)::date >= $3)
      AND ($4::date IS NULL OR (p.received_at AT TIME ZONE s.timezone)::date <= $4)`,
      [
        filters.q,
        filters.method ?? null,
        filters.from ?? null,
        filters.to ?? null,
      ],
      filters.page,
      filters.limit,
      'received_at DESC,id',
    ),
  );
});

paymentRouter.post('/', async (req, res) => {
  const input = inputSchema.parse(req.body);
  const actor = account(res);
  const outcome = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1))', [
      input.request_id,
    ]);
    const target = await lockTarget(client, input.parent_type, input.parent_id);
    const existing = await client.query<PaymentRecord>(
      'SELECT * FROM payments WHERE request_id=$1',
      [input.request_id],
    );
    const prior = existing.rows[0];
    if (prior) {
      const { same } = await one<{ same: boolean }>(
        client,
        'SELECT $1::numeric=$2::numeric AS same',
        [prior.amount, input.amount],
      );
      if (
        !same ||
        prior.booking_id !== target.booking ||
        prior.invoice_id !== target.invoice ||
        prior.method !== input.method ||
        prior.kind !== input.kind ||
        prior.reference !== input.reference ||
        prior.notes !== input.notes
      ) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This payment request has already been used with different details.',
        );
      }
      return { record: prior, reused: true };
    }
    const cancelledBooking = target.booking
      ? await client.query(
          'SELECT booking_id FROM booking_cancellations WHERE booking_id=$1',
          [target.booking],
        )
      : null;
    if (
      (target.status === 'cancelled' && !cancelledBooking?.rowCount) ||
      (input.parent_type === 'invoice' && target.status !== 'issued')
    ) {
      throw new ApiError(
        409,
        'PAYMENT_UNAVAILABLE',
        'Payments require an active booking or an issued invoice.',
      );
    }
    if (input.kind === 'deposit' && input.parent_type !== 'booking')
      throw new ApiError(
        422,
        'DEPOSIT_TARGET',
        'Security deposits belong to bookings.',
      );
    if (input.known) {
      // Two people may have typed in the same money, so a person decides.
      const others = await client.query(
        `SELECT 1 FROM payments WHERE kind=$3 AND NOT id=ANY($4::uuid[])
          AND (booking_id=$1 OR invoice_id=$2) LIMIT 1`,
        [target.booking, target.invoice, input.kind, input.known],
      );
      if (others.rowCount)
        throw new ApiError(
          409,
          'PAYMENT_CHECK',
          'Another payment was recorded here in the meantime. Check that this is not the same one.',
        );
    }
    const settings = await one<{ payment_methods: string[] }>(
      client,
      'SELECT payment_methods FROM business_settings WHERE id',
    );
    if (!settings.payment_methods.includes(input.method))
      throw new ApiError(
        422,
        'METHOD_DISABLED',
        'This payment method is disabled in Settings.',
      );
    let balance = target.balance;
    if (cancelledBooking?.rowCount) {
      const settlement = await one<{ balance: string }>(
        client,
        'SELECT balance FROM booking_summary WHERE id=$1',
        [target.booking],
      );
      balance = settlement.balance;
    }
    if (input.parent_type === 'booking' && !cancelledBooking?.rowCount) {
      const activeInvoice = await client.query<{
        balance: string;
        status: string;
      }>(
        "SELECT balance,status FROM invoice_summary WHERE booking_id=$1 AND status <> 'cancelled'",
        [target.booking],
      );
      const invoice = activeInvoice.rows[0];
      if (invoice?.status === 'issued') balance = invoice.balance;
    }
    const { over } = await one<{ over: boolean }>(
      client,
      'SELECT $1::numeric>$2::numeric AS over',
      [input.amount, balance],
    );
    if (input.kind === 'payment' && over)
      throw new ApiError(
        409,
        'OVERPAYMENT',
        'The payment exceeds the outstanding balance.',
      );
    const record = await one<PaymentRecord>(
      client,
      `INSERT INTO payments
      (id,request_id,booking_id,invoice_id,kind,method,amount,currency,reference,notes,created_by,received_at)
      -- The device knows the payment by this ID, so it can refund it offline.
      VALUES($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,least(coalesce($11::timestamptz,now()),now())) RETURNING *`,
      [
        input.request_id,
        target.booking,
        target.invoice,
        input.kind,
        input.method,
        input.amount,
        target.currency,
        input.reference,
        input.notes,
        actor.id,
        input.received_at ?? null,
      ],
    );
    await audit(client, actor.id, 'recorded', 'payment', record.id, {
      kind: input.kind,
    });
    return { record, reused: false };
  });
  send(res, outcome.record, outcome.reused ? 200 : 201);
});

paymentRouter.post('/:id/refunds', adminOnly, async (req, res) => {
  const paymentId = paramId(req);
  const input = z
    .object({
      request_id: id,
      amount: positiveMoney,
      reason: reasons.shape.reason,
      reference: text,
    })
    .parse(req.body);
  const { made_at, base_refunded } = deviceDetails(req.body);
  const result = await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2))', [
      input.request_id,
    ]);
    const payment = await one<PaymentRecord>(
      client,
      'SELECT * FROM payments WHERE id=$1',
      [paymentId],
    );
    await lockTarget(
      client,
      payment.booking_id ? 'booking' : 'invoice',
      payment.booking_id ?? payment.invoice_id!,
    );
    const existing = await client.query<{ id: string; same: boolean }>(
      `SELECT id,
      (payment_id=$2 AND amount=$3::numeric AND reason=$4 AND reference=$5) AS same FROM refunds WHERE request_id=$1`,
      [
        input.request_id,
        paymentId,
        input.amount,
        input.reason,
        input.reference,
      ],
    );
    if (existing.rows[0]) {
      if (!existing.rows[0].same)
        throw new ApiError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This refund request has already been used.',
        );
      return {
        record: await one(client, 'SELECT * FROM refunds WHERE id=$1', [
          existing.rows[0].id,
        ]),
        reused: true,
      };
    }
    await checkRefunds(client, paymentId, base_refunded);
    const { over } = await one<{ over: boolean }>(
      client,
      'SELECT $2::numeric>refundable_payment(id) AS over FROM payment_balances WHERE id=$1',
      [paymentId, input.amount],
    );
    if (over)
      throw new ApiError(
        409,
        'REFUND_EXCEEDS_PAYMENT',
        'The refund exceeds the unrefunded amount.',
      );
    const record = await one(
      client,
      `INSERT INTO refunds(request_id,payment_id,amount,reason,reference,created_by,refunded_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        input.request_id,
        paymentId,
        input.amount,
        input.reason,
        input.reference,
        account(res).id,
        made_at,
      ],
    );
    await audit(client, account(res).id, 'refunded', 'payment', paymentId, {
      refundId: record.id,
    });
    return { record, reused: false };
  });
  send(res, result.record, result.reused ? 200 : 201);
});

paymentRouter.get('/:id/receipt', async (req, res) => {
  const payment = await one(
    db(),
    `SELECT p.*, coalesce(i.number,b.reference) AS target_reference,
    c.name AS customer_name,s.name AS business_name,s.address AS business_address,s.timezone
    FROM payment_balances p LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN invoices i ON i.id=p.invoice_id
    JOIN customers c ON c.id=coalesce(b.customer_id,i.customer_id) CROSS JOIN business_settings s WHERE p.id=$1 AND s.id`,
    [paramId(req)],
  );
  const pdf = paymentPdf(res, payment.receipt_number);
  pdf
    .moveDown(2)
    .fontSize(20)
    .text(payment.business_name)
    .fontSize(10)
    .text(payment.business_address);
  pdf
    .moveDown()
    .fontSize(16)
    .text(
      payment.kind === 'deposit'
        ? 'Security deposit receipt'
        : 'Payment receipt',
    )
    .moveDown();
  for (const [label, value] of [
    ['Receipt number', payment.receipt_number],
    [
      'Date',
      new Intl.DateTimeFormat('en-IN', {
        timeZone: payment.timezone,
        dateStyle: 'medium',
      }).format(payment.received_at),
    ],
    ['Received from', payment.customer_name],
    ['Reference', payment.target_reference],
    ['Method', payment.method.replaceAll('_', ' ')],
    ['Amount received', `${payment.currency} ${payment.amount}`],
    ['Transaction reference', payment.reference || '—'],
  ])
    pdf.fontSize(10).text(`${label}: ${value}`);
  pdf.end();
});
