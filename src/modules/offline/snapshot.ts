import { Router } from 'express';
import { z } from 'zod';
import { db, one } from '../../database/query.js';
import { id, send } from '../../utils/http.js';
import { account } from '../auth/auth.js';
import { bookingDetail, bookingDetails } from '../bookings/bookings.js';
import { invoiceDetails } from '../invoices/invoices.js';
import { settingsSql, type Settings } from '../settings/settings.js';

export const offlineRouter = Router();

/** How far back a device keeps settled records: enough for a yearly report. */
const days = 400;
const limit = 3000;

const recentBookings = `SELECT id FROM booking_summary
  WHERE created_at > now() - interval '${days} days' OR ends_at > now() - interval '${days} days'
    OR (status<>'cancelled' AND balance>0)
  ORDER BY created_at DESC LIMIT ${limit}`;
const recentInvoices = `SELECT id FROM invoice_summary
  WHERE invoice_date > now() - interval '${days} days' OR status='draft' OR (status='issued' AND balance>0)
  ORDER BY created_at DESC LIMIT ${limit}`;

/**
 * Everything written is in the audit log, so it tells which bookings and
 * invoices changed. The last minutes are always sent again, because an entry
 * can become visible after one with a higher number.
 */
const changed = `WITH entries AS (
    SELECT entity_id,action,details FROM audit_logs
      WHERE id>$1 OR created_at > now() - interval '3 minutes'
  ), touched AS (
    SELECT entity_id AS id FROM entries WHERE entity_id IS NOT NULL
    UNION SELECT (details->>'booking_id')::uuid FROM entries WHERE details->>'booking_id' IS NOT NULL
    UNION SELECT (details->>'invoice_id')::uuid FROM entries WHERE details->>'invoice_id' IS NOT NULL
  ), paid AS (
    SELECT booking_id,invoice_id FROM payments WHERE id IN (SELECT id FROM touched)
  ), changed_bookings AS (
    SELECT id FROM bookings WHERE id IN (SELECT id FROM touched) OR customer_id IN (SELECT id FROM touched)
      OR id IN (SELECT booking_id FROM paid)
      OR id IN (SELECT booking_id FROM invoices WHERE id IN (SELECT id FROM touched))
  ), changed_invoices AS (
    SELECT id FROM invoices WHERE id IN (SELECT id FROM touched) OR customer_id IN (SELECT id FROM touched)
      OR id IN (SELECT invoice_id FROM paid) OR booking_id IN (SELECT id FROM changed_bookings)
  )
  SELECT coalesce((SELECT array_agg(id::text) FROM changed_bookings),'{}') AS bookings,
    coalesce((SELECT array_agg(id::text) FROM changed_invoices),'{}') AS invoices,
    coalesce((SELECT array_agg(entity_id::text) FROM entries WHERE action='deleted'),'{}') AS removed`;

const rows = async (sql: string) => (await db().query(sql)).rows;

/** What a device needs to keep working without a connection. */
offlineRouter.get('/records', async (req, res) => {
  const { since } = z
    .object({ since: z.string().max(60).optional() })
    .parse(req.query);
  // Read first: anything written meanwhile is sent again next time.
  const log = await one<{ first: string; last: string }>(
    db(),
    `SELECT coalesce((SELECT extract(epoch FROM created_at)::text FROM audit_logs ORDER BY id LIMIT 1),'0') AS first,
      coalesce(max(id),0)::text AS last FROM audit_logs`,
  );
  const [first, last] = since?.split('_') ?? [];
  // Another first entry means the records were cleared or replaced.
  const partial = first === log.first && /^\d+$/.test(last ?? '');
  const ids = partial
    ? await one<{ bookings: string[]; invoices: string[]; removed: string[] }>(
        db(),
        changed,
        [last],
      )
    : {
        bookings: (await rows(recentBookings)).map((row) => String(row.id)),
        invoices: (await rows(recentInvoices)).map((row) => String(row.id)),
        removed: [],
      };
  const [bookings, invoices] = await Promise.all([
    bookingDetails(db(), ids.bookings),
    // The logo comes once, with the settings.
    invoiceDetails(db(), ids.invoices, { logo: false }),
  ]);
  send(res, {
    version: `${log.first}_${log.last}`,
    partial,
    removed: ids.removed,
    settings: await one<Settings>(db(), settingsSql),
    customers: await rows('SELECT * FROM customers ORDER BY name,id'),
    rooms: await rows(
      `SELECT r.*,c.name AS category_name,c.active AS category_active
        FROM rooms r JOIN room_categories c ON c.id=r.category_id ORDER BY r.number,r.id`,
    ),
    'event-halls': await rows('SELECT * FROM event_halls ORDER BY name,id'),
    services: await rows('SELECT * FROM services ORDER BY name,id'),
    shops: await rows('SELECT * FROM shops ORDER BY number,id'),
    leases: await rows(
      `SELECT id,shop_id,customer_id,monthly_rent,monthly_maintenance,security_deposit,
        starts_on::text,ends_on::text,updated_at FROM shop_leases ORDER BY starts_on,id`,
    ),
    expenses: await rows(
      `SELECT *,expense_date::text AS expense_day FROM expenses
        WHERE expense_date > now() - interval '${days} days' ORDER BY expense_date DESC,id`,
    ),
    refunds: await rows(
      `SELECT payment_id,amount,refunded_at FROM refunds
        WHERE refunded_at > now() - interval '${days} days'`,
    ),
    staff:
      account(res).role === 'admin'
        ? await rows(
            'SELECT id,name,email,role,active,updated_at FROM users ORDER BY name,id',
          )
        : [],
    bookings,
    invoices,
  });
});

/** Who last changed these records, and when. Setup counts as one record. */
offlineRouter.get('/changes', async (req, res) => {
  const { ids } = z
    .object({
      ids: z
        .string()
        .transform((value) => value.split(',').filter(Boolean))
        .pipe(z.array(z.union([id, z.literal('settings')])).max(200)),
    })
    .parse(req.query);
  const { rows: changes } = await db().query(
    `SELECT DISTINCT ON (log.entity_id) coalesce(log.entity_id::text,'settings') AS id,log.action,
      coalesce(person.name,log.details->>'actor') AS by,log.created_at AS at
     FROM audit_logs log LEFT JOIN users person ON person.id=log.actor_id
     WHERE log.entity_id=ANY($1::uuid[]) OR ($2 AND log.entity='settings')
     ORDER BY log.entity_id,log.id DESC`,
    [ids.filter((key) => key !== 'settings'), ids.includes('settings')],
  );
  send(res, changes);
});

/**
 * What devices ask for until they open the version that uses /records. It can
 * go once every device has been updated.
 */
offlineRouter.get('/snapshot', async (_req, res) => {
  const inventory = await db().query(
    `SELECT 'lodging' AS kind,r.id,r.number AS label,r.default_price::text,r.capacity,'night' AS pricing_type
      FROM rooms r JOIN room_categories c ON c.id=r.category_id WHERE c.active AND r.status IN ('ready','cleaning')
     UNION ALL
     SELECT 'venue',id,name,default_price::text,capacity,pricing_type FROM event_halls WHERE active
     ORDER BY kind,label`,
  );
  const reservations = await db().query(
    `SELECT i.booking_id, coalesce(i.room_id,i.hall_id) AS resource_id,
      to_char(i.starts_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS start,
      to_char(i.ends_at AT TIME ZONE s.timezone,'YYYY-MM-DD"T"HH24:MI') AS "end"
     FROM booking_items i CROSS JOIN business_settings s
     WHERE i.reserved AND i.kind <> 'service' AND i.ends_at > now() - interval '1 day'`,
  );
  const customers = await db().query(
    'SELECT id,name,mobile,email,address,notes,kind FROM customers ORDER BY updated_at DESC LIMIT 2000',
  );
  // Current guests and the nearest bookings, so they can be changed offline.
  const upcoming = await db().query<{ id: string }>(
    `SELECT id FROM booking_summary WHERE status='in_progress'
     OR (status IN ('pending','confirmed') AND ends_at > now() - interval '1 day')
     ORDER BY starts_at LIMIT 100`,
  );
  const bookings = [];
  for (const { id } of upcoming.rows)
    bookings.push(await bookingDetail(db(), id));
  send(res, {
    settings: await one<Settings>(db(), settingsSql),
    inventory: inventory.rows,
    reservations: reservations.rows,
    customers: customers.rows,
    bookings,
  });
});
