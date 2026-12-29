import { Router } from 'express';
import { db, one } from '../../database/query.js';
import { send } from '../../utils/http.js';
import { bookingDetail } from '../bookings/bookings.js';
import { settingsSql, type Settings } from '../settings/settings.js';

export const offlineRouter = Router();

/** What a device needs to take bookings without a connection. */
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
