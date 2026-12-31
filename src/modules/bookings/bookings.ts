import { gstBreakdowns } from '../billing/gst.js';
import {
  cancellationLocalTime,
  cancellationPolicy,
  cancellationPreview,
} from '../cancellation/policy.js';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../database/query.js';
import { audit, db, groupBy, one, paginate } from '../../database/query.js';
import {
  ApiError,
  dateQuery,
  id,
  localTime,
  money,
  name,
  pageQuery,
  paramId,
  quantity,
  reasons,
  send,
  text,
} from '../../utils/http.js';
import { account } from '../auth/auth.js';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import {
  paymentStatuses,
  pricing,
  validatePricing,
} from '../billing/validation.js';
import { settingsSql, type Settings } from '../settings/settings.js';

const status = z.enum([
  'pending',
  'confirmed',
  'in_progress',
  'completed',
  'cancelled',
]);
type Status = z.infer<typeof status>;
const resourceFields = {
  resource_id: id,
  start: localTime,
  end: localTime,
  quantity: quantity.optional(),
  unit_price: money.optional(),
};
const resource = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('lodging'), ...resourceFields }),
    z.object({ kind: z.literal('venue'), ...resourceFields }),
  ])
  .refine(({ start, end }) => end > start, 'End time must be after start time');
const service = z
  .object({
    kind: z.literal('service'),
    service_id: id.optional(),
    description: name.optional(),
    quantity: quantity.default('1'),
    unit_price: money.optional(),
    unit: name.default('item'),
  })
  .refine(
    (line) => Boolean(line.service_id || (line.description && line.unit_price)),
    'Choose a service or enter its name and price',
  );
const bookingSchema = z
  .object({
    customer_id: id,
    status: z.enum(['pending', 'confirmed']).default('confirmed'),
    guests: z.coerce.number().int().min(1).max(100000),
    lodging_guests: z.coerce.number().int().min(1).max(100000).optional(),
    event_name: text,
    event_type: text,
    notes: text,
    ...pricing,
    items: z
      .array(z.union([resource, service]))
      .min(1)
      .max(50),
  })
  .refine(
    (booking) => booking.items.some((item) => item.kind !== 'service'),
    'Select at least one room or venue',
  );

type BookingInput = z.output<typeof bookingSchema>;
type Summary = {
  subtotal: string;
  status: Status;
  priced_subtotal: string;
  total: string;
  paid: string;
  currency: string;
};

export async function bookingDetail(runner: Db, bookingId: string) {
  const [booking] = await bookingDetails(runner, [bookingId]);
  if (!booking) throw new ApiError(404, 'NOT_FOUND', 'Record not found');
  return booking;
}

/** Several bookings at once, with a fixed number of queries. */
export async function bookingDetails(runner: Db, ids: string[]) {
  const { rows } = await runner.query<
    {
      id: string;
      invoice_status: string | null;
      invoice_total: string | null;
      total: string;
      created_at: Date;
      starts_local: string;
      cancellation_policy: string | null;
    } & Record<string, unknown>
  >(
    `SELECT b.*,
    to_char(b.starts_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS starts_local,
    to_char(b.ends_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS ends_local,
    head.lodging_guests, policy.policy AS cancellation_policy, cancellation.details AS cancellation, i.total AS invoice_total, i.id AS invoice_id, i.status AS invoice_status, i.balance AS invoice_balance
    FROM booking_summary b JOIN bookings head ON head.id=b.id CROSS JOIN business_settings s
    LEFT JOIN booking_policies policy ON policy.booking_id=b.id
    LEFT JOIN booking_cancellations cancellation ON cancellation.booking_id=b.id
    LEFT JOIN invoice_summary i ON i.booking_id=b.id AND i.status <> 'cancelled' WHERE b.id=ANY($1::uuid[]) AND s.id`,
    [ids],
  );
  const items = await runner.query<
    { booking_id: string } & Parameters<
      typeof cancellationPreview
    >[0]['items'][number]
  >(
    `SELECT i.*, round(i.quantity*i.unit_price,2) AS amount,
      to_char(i.starts_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS start,
      to_char(i.ends_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS "end"
      FROM booking_items i CROSS JOIN business_settings s WHERE booking_id=ANY($1::uuid[]) AND s.id ORDER BY position`,
    [ids],
  );
  const payments = await runner.query<{ booking_id: string }>(
    `SELECT p.id,p.booking_id,p.receipt_number,p.kind,p.method,p.amount,p.net,p.refunded,p.reference,p.notes,p.received_at,p.currency,refundable_payment(p.id) AS refundable_amount,
      (SELECT request_id FROM payments WHERE id=p.id) AS request_id
      FROM payment_balances p WHERE p.booking_id=ANY($1::uuid[]) ORDER BY p.received_at DESC`,
    [ids],
  );
  const gst = await gstBreakdowns(runner, ids, 'booking');
  const itemsOf = groupBy(items.rows, (row) => row.booking_id);
  const paymentsOf = groupBy(payments.rows, (row) => row.booking_id);
  return rows.map((booking) => ({
    ...booking,
    gst_breakdown: booking.cancellation ? undefined : gst.get(booking.id),
    items: itemsOf.get(booking.id) ?? [],
    payments: paymentsOf.get(booking.id) ?? [],
  }));
}

async function saveItems(
  runner: Db,
  bookingId: string,
  input: BookingInput,
  settings: Settings,
) {
  let lodgingCapacity = 0;
  const roomIds = new Set<string>();
  const ordered = input.items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const key = (entry: typeof left) =>
        entry.item.kind === 'service'
          ? 'service'
          : `${entry.item.kind}-${entry.item.resource_id}`;
      return key(left).localeCompare(key(right));
    });
  for (const { item, index } of ordered) {
    if (item.kind === 'service') {
      const serviceRecord = item.service_id
        ? await one<{ name: string; default_price: string; active: boolean }>(
            runner,
            'SELECT name,default_price,active FROM services WHERE id=$1',
            [item.service_id],
          )
        : null;
      if (serviceRecord && !serviceRecord.active)
        throw new ApiError(
          422,
          'INACTIVE_SERVICE',
          'Choose an active service.',
        );
      await runner.query(
        `INSERT INTO booking_items(booking_id,kind,service_id,description,quantity,unit,unit_price,position)
        VALUES($1,'service',$2,$3,$4,$5,$6,$7)`,
        [
          bookingId,
          item.service_id ?? null,
          item.description ?? serviceRecord?.name,
          item.quantity,
          item.unit,
          item.unit_price ?? serviceRecord?.default_price,
          index,
        ],
      );
      continue;
    }

    type Inventory = {
      label: string;
      default_price: string;
      capacity: number;
      pricing_type: string;
      active: boolean;
    };
    const inventory =
      item.kind === 'lodging'
        ? await one<Inventory>(
            runner,
            `SELECT ('Room ' || r.number) AS label,r.default_price,r.capacity,
          'night' AS pricing_type,(r.status IN ('ready','cleaning') AND c.active) AS active
        FROM rooms r JOIN room_categories c ON c.id=r.category_id WHERE r.id=$1 FOR SHARE OF r,c`,
            [item.resource_id],
          )
        : await one<Inventory>(
            runner,
            `SELECT name AS label, default_price, capacity, pricing_type, active
        FROM event_halls WHERE id=$1 FOR SHARE`,
            [item.resource_id],
          );
    if (!inventory.active)
      throw new ApiError(
        422,
        'RESOURCE_UNAVAILABLE',
        `${inventory.label} is unavailable for bookings.`,
      );
    if (item.kind === 'lodging' && !roomIds.has(item.resource_id)) {
      lodgingCapacity += inventory.capacity;
      roomIds.add(item.resource_id);
    }
    if (item.kind === 'venue' && input.guests > inventory.capacity) {
      throw new ApiError(
        422,
        'VENUE_CAPACITY',
        `${inventory.label} has capacity for ${inventory.capacity} guests.`,
      );
    }
    const sql = `WITH times AS (
      SELECT ($5::timestamp AT TIME ZONE $7) AS starts_at,($6::timestamp AT TIME ZONE $7) AS ends_at
    ), charge AS (
      SELECT starts_at,ends_at,CASE
        WHEN $8='night' THEN greatest(1,$6::date-$5::date)
        WHEN $8='hourly' THEN greatest(0.001,round((extract(epoch from ends_at-starts_at)/3600)::numeric,3))
        WHEN $8='full_day' THEN greatest(1,ceiling(extract(epoch from ends_at-starts_at)/86400))
        ELSE 1 END AS quantity FROM times
    )
    INSERT INTO booking_items(booking_id,kind,${item.kind === 'lodging' ? 'room_id' : 'hall_id'},description,quantity,unit,unit_price,starts_at,ends_at,position)
    SELECT $1,$2,$3,$4,coalesce($9::numeric,quantity),
      CASE $8 WHEN 'night' THEN 'night' WHEN 'hourly' THEN 'hour' WHEN 'full_day' THEN 'day' WHEN 'session' THEN 'session' ELSE 'booking' END,
      $10,starts_at,ends_at,$11 FROM charge`;
    await runner.query(sql, [
      bookingId,
      item.kind,
      item.resource_id,
      inventory.label,
      item.start,
      item.end,
      settings.timezone,
      inventory.pricing_type,
      item.quantity ?? null,
      item.unit_price ?? inventory.default_price,
      index,
    ]);
  }
  const lodgingGuests = input.items.some((item) => item.kind === 'venue')
    ? input.lodging_guests
    : input.guests;
  if (
    roomIds.size &&
    lodgingGuests !== undefined &&
    lodgingGuests > lodgingCapacity
  ) {
    throw new ApiError(
      422,
      'ROOM_CAPACITY',
      `Selected rooms can accommodate ${lodgingCapacity} guests.`,
    );
  }
}

export const bookingRouter = Router();
bookingRouter.get('/', async (req, res) => {
  const filters = pageQuery
    .extend({
      ...dateQuery.shape,
      kind: z.enum(['combined', 'lodging', 'venue']).optional(),
      status: status.optional(),
      customer_id: id.optional(),
      flow: z.enum(['arrivals', 'departures']).optional(),
      balance_due: z.literal('true').optional(),
      payment_status: paymentStatuses.optional(),
    })
    .parse(req.query);
  send(
    res,
    await paginate(
      `SELECT b.id,b.reference,b.customer_id,b.customer_name,b.status,b.kind,b.event_name,b.guests,b.starts_at,b.ends_at,
    to_char(b.starts_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS starts_local,
    to_char(b.ends_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS ends_local,
    b.total,b.paid,coalesce(i.balance,b.balance) AS balance,coalesce(i.payment_status,b.payment_status) AS payment_status,b.currency,b.created_at
    FROM booking_summary b CROSS JOIN business_settings s
    LEFT JOIN invoice_summary i ON i.booking_id=b.id AND i.status='issued' WHERE s.id
      AND (b.reference || ' ' || b.customer_name || ' ' || b.event_name) ILIKE '%' || $1 || '%'
      AND ($2::text IS NULL OR b.kind=$2) AND ($3::text IS NULL OR b.status=$3)
      AND ($4::uuid IS NULL OR b.customer_id=$4) AND ($5::text IS NULL OR coalesce(i.payment_status,b.payment_status)=$5)
      AND (NOT $9::boolean OR (b.status <> 'cancelled' AND coalesce(i.balance,b.balance)>0))
      AND (($6::date IS NULL AND $7::date IS NULL AND $8::text IS NULL) OR EXISTS(
        SELECT 1 FROM booking_items line WHERE line.booking_id=b.id AND (
          ($8::text IS NULL
            AND ($6::date IS NULL OR line.ends_at > ($6::date::timestamp AT TIME ZONE s.timezone))
            AND ($7::date IS NULL OR line.starts_at < (($7::date+1)::timestamp AT TIME ZONE s.timezone)))
          OR ($8::text IS NOT NULL AND line.kind='lodging' AND line.reserved
            AND ($6::date IS NULL OR ((CASE WHEN $8='arrivals' THEN line.starts_at ELSE line.ends_at END) AT TIME ZONE s.timezone)::date >= $6)
            AND ($7::date IS NULL OR ((CASE WHEN $8='arrivals' THEN line.starts_at ELSE line.ends_at END) AT TIME ZONE s.timezone)::date <= $7))
        )
      ))`,
      [
        filters.q,
        filters.kind ?? null,
        filters.status ?? null,
        filters.customer_id ?? null,
        filters.payment_status ?? null,
        filters.from ?? null,
        filters.to ?? null,
        filters.flow ?? null,
        filters.balance_due === 'true',
      ],
      filters.page,
      filters.limit,
      'starts_at DESC NULLS LAST,id',
    ),
  );
});

bookingRouter.get('/calendar', async (req, res) => {
  const filters = dateQuery
    .extend({
      kind: z.enum(['lodging', 'venue', 'combined']).optional(),
      status: status.optional(),
      q: pageQuery.shape.q,
      payment_status: paymentStatuses.optional(),
    })
    .parse(req.query);
  if (
    !filters.from ||
    !filters.to ||
    Date.parse(filters.to) - Date.parse(filters.from) > 42 * 86400000 ||
    filters.from > filters.to
  ) {
    throw new ApiError(
      422,
      'CALENDAR_RANGE',
      'Choose a calendar range of up to 43 days.',
    );
  }
  const result = await db().query(
    `
    SELECT i.id AS item_id,i.booking_id,b.reference,b.customer_name,b.event_name,b.status,i.kind,i.description,
      to_char(i.starts_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS starts_local,
      to_char(i.ends_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS ends_local
    FROM booking_items i JOIN booking_summary b ON b.id=i.booking_id CROSS JOIN business_settings s
    WHERE s.id AND i.starts_at<(($2::date+1)::timestamp AT TIME ZONE s.timezone)
      AND i.ends_at>($1::date::timestamp AT TIME ZONE s.timezone)
      AND ($3::text IS NULL OR CASE WHEN $3='combined' THEN b.kind='combined' ELSE i.kind=$3 END)
      AND ($4::text IS NULL OR b.status=$4)
      AND ($5::text IS NULL OR b.payment_status=$5)
      AND (b.reference || ' ' || b.customer_name || ' ' || b.event_name || ' ' || i.description) ILIKE '%' || $6 || '%'
    ORDER BY i.starts_at,i.position,i.id`,
    [
      filters.from,
      filters.to,
      filters.kind ?? null,
      filters.status ?? null,
      filters.payment_status ?? null,
      filters.q,
    ],
  );
  send(res, result.rows);
});

bookingRouter.get('/:id', async (req, res) =>
  send(res, await bookingDetail(db(), paramId(req))),
);

for (const method of ['post', 'put'] as const) {
  const updating = method === 'put';
  bookingRouter[method](updating ? '/:id' : '/', async (req, res) => {
    const input = bookingSchema.parse(req.body);
    const recordId = updating ? paramId(req) : null;
    // Sync details: a device-chosen ID for new bookings, and the version edited.
    const sync = deviceDetails(req.body);
    const result = await onceTransaction(
      req,
      account(res).id,
      async (client) => {
        const settings = await one<Settings>(client, settingsSql);
        const values = [
          input.customer_id,
          input.status,
          input.guests,
          input.event_name,
          input.event_type,
          input.notes,
          input.package_price,
          input.discount_type,
          input.discount_value,
          input.tax_rate ?? settings.tax_rate,
          input.items.some((item) => item.kind === 'lodging') &&
          input.items.some((item) => item.kind === 'venue')
            ? (input.lodging_guests ?? null)
            : null,
        ];
        if (recordId) {
          const prior = await one<{
            status: Status;
            customer_id: string;
            unchanged: boolean;
          }>(
            client,
            `SELECT status,customer_id,
          ($2::timestamptz IS NULL OR date_trunc('milliseconds',updated_at)=$2) AS unchanged
          FROM bookings WHERE id=$1 FOR UPDATE`,
            [recordId, sync.base_updated_at ?? null],
          );
          if (!prior.unchanged)
            throw new ApiError(
              409,
              'BOOKING_CHANGED',
              'Someone else changed this booking. Open the latest version and make your change again.',
            );
          const dependency = await one<{ invoiced: boolean; paid: boolean }>(
            client,
            `SELECT
          EXISTS(SELECT 1 FROM invoices WHERE booking_id=$1 AND status <> 'cancelled') AS invoiced,
          EXISTS(SELECT 1 FROM payments WHERE booking_id=$1) AS paid`,
            [recordId],
          );
          if (
            !['pending', 'confirmed'].includes(prior.status) ||
            dependency.invoiced
          ) {
            throw new ApiError(
              409,
              'BOOKING_LOCKED',
              'Only pending or confirmed bookings without an invoice can be edited.',
            );
          }
          if (dependency.paid && prior.customer_id !== input.customer_id)
            throw new ApiError(
              409,
              'BOOKING_LOCKED',
              'The customer cannot change once payments have been recorded.',
            );
          if (prior.status === 'confirmed' && input.status !== 'confirmed')
            throw new ApiError(
              409,
              'STATUS_CHANGE',
              'A confirmed reservation cannot return to pending.',
            );
          await client.query(
            `UPDATE bookings SET customer_id=$1,status=$2,guests=$3,event_name=$4,event_type=$5,notes=$6,
          package_price=$7,discount_type=$8,discount_value=$9,tax_rate=$10,lodging_guests=$11,updated_at=now() WHERE id=$12`,
            [...values, recordId],
          );
          await client.query('DELETE FROM booking_items WHERE booking_id=$1', [
            recordId,
          ]);
        }
        const itemId =
          recordId ??
          (
            await one<{ id: string }>(
              client,
              `INSERT INTO bookings
        (customer_id,status,guests,event_name,event_type,notes,package_price,discount_type,discount_value,tax_rate,lodging_guests,reference,currency,id,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 || '-' || nextval('booking_number'),$13,coalesce($14::uuid,gen_random_uuid()),$15) RETURNING id`,
              [
                ...values,
                settings.booking_prefix,
                settings.currency,
                sync.id ?? null,
                // The free cancellation time runs from when it was booked.
                sync.made_at,
              ],
            )
          ).id;
        await saveItems(client, itemId, input, settings);
        validatePricing(
          input,
          await one<Summary>(
            client,
            'SELECT subtotal,priced_subtotal,total,paid FROM booking_summary WHERE id=$1',
            [itemId],
          ),
        );
        await audit(
          client,
          account(res).id,
          updating ? 'updated' : 'created',
          'booking',
          itemId,
        );
        return bookingDetail(client, itemId);
      },
    );
    send(res, result, updating ? 200 : 201);
  });
}

const transitions: Record<Status, Status[]> = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};
bookingRouter.post('/:id/status', async (req, res) => {
  const bookingId = paramId(req);
  const input = z
    .object({
      status,
      reason: reasons.shape.reason.optional(),
      cause: z.enum(['guest', 'property', 'no-show']).default('guest'),
      expected_total: z.coerce.number().nonnegative().optional(),
    })
    .parse(req.body);
  if (input.status === 'cancelled' && !input.reason)
    throw new ApiError(
      422,
      'REASON_REQUIRED',
      'Enter a reason for cancellation.',
    );
  // The fee depends on when the guest cancelled, not on when it synced.
  const { made_at, base_updated_at } = deviceDetails(req.body);
  const data = await onceTransaction(req, account(res).id, async (client) => {
    const booking = await one<{ status: Status; updated_at: Date }>(
      client,
      'SELECT status,updated_at FROM bookings WHERE id=$1 FOR UPDATE',
      [bookingId],
    );
    if (!transitions[booking.status].includes(input.status))
      throw new ApiError(
        409,
        'STATUS_CHANGE',
        'This status change is unavailable.',
      );
    if (input.status === 'cancelled') {
      await checkVersion(client, 'bookings', bookingId, base_updated_at);
      const current = await bookingDetail(client, bookingId);
      const settings = await one<Settings>(client, settingsSql);
      const cancellation = cancellationPreview(
        {
          status: booking.status,
          total:
            current.invoice_status === 'issued'
              ? String(current.invoice_total)
              : String(current.total),
          created_at: new Date(current.created_at).toISOString(),
          starts_local: current.starts_local,
          items: current.items,
        },
        cancellationPolicy(
          current.cancellation_policy ?? settings.cancellation_policy,
        ),
        input.cause,
        cancellationLocalTime(settings.timezone, made_at),
        made_at.getTime(),
      );
      if (
        input.expected_total !== undefined &&
        input.expected_total !== cancellation.total
      )
        throw new ApiError(
          409,
          'CANCELLATION_CHANGED',
          'The cancellation amount changed. Reopen the review.',
        );
      await client.query(
        'INSERT INTO booking_cancellations(booking_id,details) VALUES($1,$2)',
        [bookingId, cancellation],
      );
      await client.query(
        'UPDATE booking_items SET reserved=false WHERE booking_id=$1',
        [bookingId],
      );
      const drafts = await client.query<{ id: string }>(
        "SELECT id FROM invoices WHERE booking_id=$1 AND status='draft' FOR UPDATE",
        [bookingId],
      );
      for (const draft of drafts.rows) {
        if (cancellation.total === 0) {
          await client.query(
            "UPDATE invoices SET status='cancelled',cancelled_reason=$2 WHERE id=$1",
            [draft.id, input.reason],
          );
        } else {
          await client.query('DELETE FROM invoice_items WHERE invoice_id=$1', [
            draft.id,
          ]);
          for (const [position, line] of [
            {
              description: 'Used stay and services',
              amount: cancellation.used,
            },
            { description: 'Cancellation fee', amount: cancellation.fee },
          ].entries()) {
            if (line.amount > 0)
              await client.query(
                "INSERT INTO invoice_items(invoice_id,kind,description,quantity,unit,unit_price,position) VALUES($1,'service',$2,1,'item',$3,$4)",
                [draft.id, line.description, line.amount, position],
              );
          }
          await client.query(
            'UPDATE invoices SET package_price=NULL,discount_value=0,tax_rate=0 WHERE id=$1',
            [draft.id],
          );
          // Cancellation charges come from a GST-inclusive total: add no GST again.
          await client.query('DELETE FROM gst_profiles WHERE record_id=$1', [
            draft.id,
          ]);
        }
      }
    }
    await client.query(
      'UPDATE bookings SET status=$2,cancelled_reason=$3,updated_at=now() WHERE id=$1',
      [bookingId, input.status, input.reason ?? ''],
    );
    await audit(
      client,
      account(res).id,
      'status_changed',
      'booking',
      bookingId,
      { ...input, made_at },
    );
    return {
      ...(await bookingDetail(client, bookingId)),
      // Lets a device tell whether its later edits still build on this version.
      replaced_version: booking.updated_at,
    };
  });
  send(res, data);
});
