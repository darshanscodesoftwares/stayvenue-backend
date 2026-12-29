import { Router } from 'express';
import { z } from 'zod';
import { db, one } from '../../database/query.js';
import {
  ApiError,
  dateQuery,
  pageQuery,
  paramId,
  send,
} from '../../utils/http.js';
import { settingsSql, type Settings } from '../settings/settings.js';

const totalsSql = `WITH period AS (
  SELECT $1::date AS begins,$2::date AS ends,$3::text AS currency,$4::text AS timezone
),
days AS (
  SELECT generated.day::date AS day FROM period p,generate_series(p.begins,p.ends,'1 day') generated(day)
),
issued AS (
  SELECT i.* FROM invoice_summary i,period p
    WHERE i.status='issued' AND i.currency=p.currency AND i.invoice_date BETWEEN p.begins AND p.ends
),
shares AS (
  SELECT i.id,i.invoice_date,i.total,items.kind,items.amount,
    sum(items.amount) OVER(PARTITION BY i.id ORDER BY items.kind) AS running_amount,
    sum(items.amount) OVER(PARTITION BY i.id) AS raw_amount,
    row_number() OVER(PARTITION BY i.id ORDER BY items.kind) AS position
  FROM issued i JOIN LATERAL (
    SELECT kind,sum(round(quantity*unit_price,2)) AS amount FROM invoice_items WHERE invoice_id=i.id GROUP BY kind
  ) items ON true
),
revenue AS (
  SELECT invoice_date,sum(amount) AS invoiced,sum(amount) FILTER(WHERE kind='lodging') AS lodging,
    sum(amount) FILTER(WHERE kind='venue') AS venue,sum(amount) FILTER(WHERE kind='service') AS services,
    sum(amount) FILTER(WHERE kind='rent') AS rent
  FROM (
    SELECT invoice_date,kind,CASE WHEN raw_amount=0 THEN CASE WHEN position=1 THEN total ELSE 0 END
      ELSE round(total*running_amount/raw_amount,2)-round(total*(running_amount-amount)/raw_amount,2) END AS amount
    FROM shares
  ) allocated GROUP BY invoice_date
),
ledger AS (
  SELECT (m.received_at AT TIME ZONE p.timezone)::date AS day,m.amount AS collected,0::numeric AS refunded
    FROM payments m,period p WHERE m.kind='payment' AND m.currency=p.currency
  UNION ALL
  SELECT (r.refunded_at AT TIME ZONE p.timezone)::date,0,r.amount
    FROM refunds r JOIN payments m ON m.id=r.payment_id CROSS JOIN period p WHERE m.kind='payment' AND m.currency=p.currency
),
cash AS (SELECT day,sum(collected) AS collected,sum(refunded) AS refunded FROM ledger GROUP BY day),
spending AS (
  SELECT e.expense_date,sum(e.amount) AS expenses FROM expenses e,period p WHERE e.currency=p.currency GROUP BY e.expense_date
),
daily AS (
  SELECT d.day::text AS day,coalesce(r.invoiced,0) AS invoiced,coalesce(r.lodging,0) AS lodging,
    coalesce(r.venue,0) AS venue,coalesce(r.services,0) AS services,coalesce(r.rent,0) AS rent,coalesce(c.collected,0) AS collected,
    coalesce(c.refunded,0) AS refunded,coalesce(e.expenses,0) AS expenses,
    coalesce(c.collected,0)-coalesce(c.refunded,0)-coalesce(e.expenses,0) AS cash_net
  FROM days d LEFT JOIN revenue r ON r.invoice_date=d.day LEFT JOIN cash c ON c.day=d.day
    LEFT JOIN spending e ON e.expense_date=d.day
)
SELECT coalesce(jsonb_agg(to_jsonb(daily) ORDER BY day),'[]') AS daily,
  jsonb_build_object('invoiced',sum(invoiced),'lodging',sum(lodging),'venue',sum(venue),'services',sum(services),'rent',sum(rent),
    'collected',sum(collected),'refunded',sum(refunded),'expenses',sum(expenses),'cash_net',sum(cash_net)) AS totals
FROM daily`;

const capacitySql = `SELECT count(*) FILTER (WHERE availability='available')::int AS available,
  count(*) FILTER (WHERE availability='occupied')::int AS occupied FROM room_state`;

const outstandingSql = `SELECT coalesce(sum(balance),0) AS amount,count(*)::int AS count FROM (
  SELECT balance FROM invoice_summary WHERE currency=$1 AND status='issued' AND balance>0
  UNION ALL SELECT b.balance FROM booking_summary b WHERE b.currency=$1 AND status<>'cancelled' AND balance>0
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.booking_id=b.id AND i.status='issued')
) due`;

const frontDeskCountsSql = `WITH daily AS (
      SELECT ($1::date::timestamp AT TIME ZONE $2) AS starts,(($1::date+1)::timestamp AT TIME ZONE $2) AS ends
    )
    SELECT count(DISTINCT booking_id) FILTER(WHERE i.starts_at>=d.starts AND i.starts_at<d.ends)::int AS bookings,
      count(DISTINCT booking_id) FILTER(WHERE i.kind='lodging' AND i.starts_at>=d.starts AND i.starts_at<d.ends)::int AS check_ins,
      count(DISTINCT booking_id) FILTER(WHERE i.kind='lodging' AND i.ends_at>=d.starts AND i.ends_at<d.ends)::int AS check_outs,
      count(DISTINCT booking_id) FILTER(WHERE i.kind='venue' AND i.ends_at>now())::int AS upcoming_events
    FROM booking_items i CROSS JOIN daily d WHERE i.reserved`;

const upcomingEventsSql = `SELECT b.id,b.reference,b.customer_name,b.event_name,i.description,
      to_char(i.starts_at AT TIME ZONE $1,'YYYY-MM-DD"T"HH24:MI') AS starts_local
      FROM booking_items i JOIN booking_summary b ON b.id=i.booking_id
      WHERE i.kind='venue' AND i.reserved AND i.ends_at>now() ORDER BY i.starts_at LIMIT 5`;

export const analyticsRouter = Router();
analyticsRouter.get('/today', async (_req, res) => {
  const settings = await one<Settings>(db(), settingsSql);
  const [counts, upcoming] = await Promise.all([
    one(db(), frontDeskCountsSql, [settings.today, settings.timezone]),
    db().query(upcomingEventsSql, [settings.timezone]),
  ]);
  send(res, { today: settings.today, counts, upcoming: upcoming.rows });
});
analyticsRouter.get('/dashboard', async (_req, res) => {
  const settings = await one<Settings>(db(), settingsSql);
  const from = settings.today.slice(0, 7) + '-01';
  const values = [settings.today, settings.timezone];
  const [revenue, capacity, balances, counts, recent, upcoming] =
    await Promise.all([
      one(db(), totalsSql, [
        from,
        settings.today,
        settings.currency,
        settings.timezone,
      ]),
      one(db(), capacitySql),
      one(db(), outstandingSql, [settings.currency]),
      one(db(), frontDeskCountsSql, values),
      db().query(
        `SELECT id,reference,customer_name,kind,status,total,currency FROM booking_summary ORDER BY created_at DESC LIMIT 6`,
      ),
      db().query(upcomingEventsSql, [settings.timezone]),
    ]);
  send(res, {
    business: settings.name,
    currency: settings.currency,
    today: settings.today,
    capacity,
    balances,
    counts,
    daily: revenue.daily,
    totals: revenue.totals,
    recent: recent.rows,
    upcoming: upcoming.rows,
  });
});

const reportTypes = z.enum([
  'daily',
  'monthly',
  'collections',
  'pending',
  'occupancy',
  'bookings',
  'expenses',
  'income',
]);
analyticsRouter.get('/reports', async (req, res) => {
  const settings = await one<Settings>(db(), settingsSql);
  const filter = pageQuery
    .extend({
      ...dateQuery.shape,
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .optional(),
      report: reportTypes.default('daily'),
    })
    .parse(req.query);
  const from = filter.from ?? settings.today.slice(0, 7) + '-01';
  const to = filter.to ?? settings.today;
  if (from > to || Date.parse(to) - Date.parse(from) > 366 * 86400000) {
    throw new ApiError(
      422,
      'REPORT_RANGE',
      'Choose a date range of up to 367 days.',
    );
  }
  const currency = filter.currency ?? settings.currency;
  const values = [from, to, currency, settings.timezone];
  const aggregate = await one(db(), totalsSql, values);
  const currencies = await db().query<{
    currency: string;
  }>(`SELECT currency FROM invoices UNION SELECT currency FROM payments UNION
    SELECT currency FROM expenses UNION SELECT currency FROM bookings UNION SELECT currency FROM business_settings ORDER BY currency`);
  const detail: Partial<Record<z.infer<typeof reportTypes>, string>> = {
    collections: `SELECT p.receipt_number AS reference,c.name AS customer,p.method,(p.received_at AT TIME ZONE $4)::date::text AS day,p.amount,'Collection' AS entry
      FROM payments p LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN invoices i ON i.id=p.invoice_id JOIN customers c ON c.id=coalesce(b.customer_id,i.customer_id)
      WHERE p.kind='payment' AND p.currency=$3 AND (p.received_at AT TIME ZONE $4)::date BETWEEN $1 AND $2
      UNION ALL SELECT p.receipt_number,c.name,p.method,(r.refunded_at AT TIME ZONE $4)::date::text,r.amount,'Refund'
      FROM refunds r JOIN payments p ON p.id=r.payment_id LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN invoices i ON i.id=p.invoice_id
      JOIN customers c ON c.id=coalesce(b.customer_id,i.customer_id)
      WHERE p.kind='payment' AND p.currency=$3 AND (r.refunded_at AT TIME ZONE $4)::date BETWEEN $1 AND $2`,
    pending: `SELECT number AS reference,customer_name AS customer,invoice_date::text AS day,total,paid,balance
      FROM invoice_summary WHERE currency=$3 AND status='issued' AND invoice_date BETWEEN $1 AND $2 AND balance>0
      UNION ALL SELECT b.reference,b.customer_name,(b.created_at AT TIME ZONE $4)::date::text,b.total,b.paid,b.balance FROM booking_summary b
      WHERE b.currency=$3 AND (b.created_at AT TIME ZONE $4)::date BETWEEN $1 AND $2 AND b.status<>'cancelled' AND b.balance>0
      AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.booking_id=b.id AND i.status='issued')`,
    occupancy: `SELECT d.day::date::text AS day,
      (SELECT count(*)::int FROM rooms r JOIN room_categories c ON c.id=r.category_id WHERE c.active AND r.status NOT IN ('maintenance','inactive')) AS room_inventory,
      (SELECT count(DISTINCT room_id)::int FROM booking_items i WHERE i.room_id IS NOT NULL AND i.reserved
        AND i.starts_at<((d.day::date+1)::timestamp AT TIME ZONE $4) AND i.ends_at>(d.day::date::timestamp AT TIME ZONE $4)) AS reserved_rooms
      FROM generate_series($1::date,$2::date,'1 day') d(day) WHERE $3::text IS NOT NULL`,
    bookings: `SELECT b.reference,b.customer_name AS customer,b.kind,b.status,(b.starts_at AT TIME ZONE $4)::date::text AS day,b.total,b.paid,b.balance
      FROM booking_summary b WHERE b.currency=$3 AND EXISTS(
        SELECT 1 FROM booking_items i WHERE i.booking_id=b.id AND i.starts_at<(($2::date+1)::timestamp AT TIME ZONE $4)
        AND i.ends_at>($1::date::timestamp AT TIME ZONE $4))`,
    expenses: `SELECT category,description,expense_date::text AS day,method,amount,reference
      FROM expenses WHERE currency=$3 AND expense_date BETWEEN $1 AND $2 AND $4::text IS NOT NULL`,
  };
  const reportSql =
    detail[filter.report] ??
    (filter.report === 'monthly'
      ? `SELECT left(day,7) AS day,sum(invoiced) AS invoiced,sum(lodging) AS lodging,sum(venue) AS venue,
      sum(services) AS services,sum(rent) AS rent,sum(collected) AS collected,sum(refunded) AS refunded,sum(expenses) AS expenses,sum(cash_net) AS cash_net
      FROM jsonb_to_recordset($1::jsonb) AS r(day text,invoiced numeric,lodging numeric,venue numeric,services numeric,rent numeric,collected numeric,refunded numeric,expenses numeric,cash_net numeric)
      GROUP BY left(day,7)`
      : null);
  const reportValues = detail[filter.report]
    ? values
    : [JSON.stringify(aggregate.daily)];
  const rows = reportSql
    ? (
        await db().query(
          `SELECT * FROM (${reportSql}) records ORDER BY day DESC`,
          reportValues,
        )
      ).rows
    : (aggregate.daily as Record<string, unknown>[]);
  const search = filter.q.toLowerCase();
  const matching = rows.filter((row) =>
    Object.values(row).some((value) =>
      String(value).toLowerCase().includes(search),
    ),
  );
  if (req.query.export === 'csv') {
    // Quote all fields and neutralize spreadsheet formula prefixes in user-supplied text.
    const escape = (value: unknown) => {
      const raw = String(value ?? '');
      const safe =
        typeof value === 'string' &&
        /^[\s]*[=+@-]/.test(raw) &&
        !/^-\d+(\.\d+)?$/.test(raw)
          ? "'" + raw
          : raw;
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    const fields = Object.keys(rows[0] ?? {});
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.attachment(`stayvenue-${filter.report}-${from}.csv`);
    res.send(
      '\uFEFF' +
        [
          fields.map(escape).join(','),
          ...matching.map((row) =>
            fields.map((field) => escape(row[field])).join(','),
          ),
        ].join('\r\n'),
    );
    return;
  }
  send(res, {
    from,
    to,
    currency,
    currencies: currencies.rows.map((entry) => entry.currency),
    totals: aggregate.totals,
    columns: Object.keys(rows[0] ?? {}),
    items: matching.slice(
      (filter.page - 1) * filter.limit,
      filter.page * filter.limit,
    ),
    total: matching.length,
    page: filter.page,
    limit: filter.limit,
  });
});

analyticsRouter.get('/customers/:id/history', async (req, res) => {
  const customerId = paramId(req);
  const customer = await one(db(), 'SELECT * FROM customers WHERE id=$1', [
    customerId,
  ]);
  const [bookings, invoices, payments, balances] = await Promise.all([
    db().query(
      `SELECT id,reference,kind,status,total,balance,currency,created_at FROM booking_summary WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100`,
      [customerId],
    ),
    db().query(
      `SELECT id,number,status,total,balance,currency,invoice_date::text AS invoice_day FROM invoice_summary WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100`,
      [customerId],
    ),
    db().query(
      `SELECT p.id,p.receipt_number,p.kind,p.method,p.amount,p.net,p.refunded,p.currency,p.received_at
      FROM payment_balances p LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN invoices i ON i.id=p.invoice_id
      WHERE coalesce(b.customer_id,i.customer_id)=$1 ORDER BY p.received_at DESC LIMIT 100`,
      [customerId],
    ),
    db().query(
      `SELECT currency,sum(balance) AS total FROM (
      SELECT currency,balance FROM invoice_summary WHERE customer_id=$1 AND status='issued'
      UNION ALL SELECT b.currency,b.balance FROM booking_summary b WHERE b.customer_id=$1 AND b.status<>'cancelled'
       AND NOT EXISTS(SELECT 1 FROM invoices i WHERE i.booking_id=b.id AND i.status='issued')
    ) due GROUP BY currency`,
      [customerId],
    ),
  ]);
  send(res, {
    customer,
    bookings: bookings.rows,
    invoices: invoices.rows,
    payments: payments.rows,
    balances: balances.rows,
  });
});
