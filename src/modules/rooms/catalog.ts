import { Router } from 'express';
import { z } from 'zod';
import type { QueryResultRow } from 'pg';
import { audit, db, one, paginate } from '../../database/query.js';
import {
  ApiError,
  date,
  id,
  localTime,
  money,
  name,
  optionalEmail,
  pageQuery,
  paramId,
  paymentMethod,
  positiveMoney,
  send,
  text,
} from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';

const capacity = z.coerce.number().int().min(1).max(100000);
const price = { default_price: money };
const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d])?$/,
    'Enter a 15-character GSTIN, or leave it empty',
  )
  .default('');
const customerKind = z.enum(['customer', 'tenant']);
const base = {
  name,
  description: text,
  ...price,
  active: z.boolean().default(true),
};
const definitions = {
  customers: {
    table: 'customers',
    label: 'name',
    search: "c.name || ' ' || c.mobile || ' ' || c.email",
    select: 'c.*',
    join: '',
    schema: z.object({
      name,
      mobile: z.string().trim().max(35).default(''),
      email: optionalEmail,
      address: text,
      identity_reference: z.string().trim().max(80).default(''),
      gstin,
      // Left as it is when an older version of the website does not send it.
      kind: customerKind.optional(),
      notes: text,
    }),
    restricted: false,
  },
  'room-categories': {
    table: 'room_categories',
    label: 'name',
    search: 'c.name',
    select: 'c.*',
    join: '',
    schema: z.object({ ...base, capacity }),
    restricted: true,
  },
  rooms: {
    table: 'rooms',
    label: 'number',
    search: "c.number || ' ' || category.name",
    select:
      'c.*, category.name AS category_name, category.active AS category_active, state.availability',
    join: 'JOIN room_categories category ON category.id=c.category_id JOIN room_state state ON state.id=c.id',
    schema: z.object({
      number: name,
      category_id: id.optional(),
      category_name: name.optional(),
      ...price,
      capacity,
      floor: text,
      notes: text,
      status: z
        .enum(['ready', 'cleaning', 'maintenance', 'inactive'])
        .default('ready'),
    }),
    restricted: true,
  },
  'event-halls': {
    table: 'event_halls',
    label: 'name',
    search: 'c.name',
    select: 'c.*',
    join: '',
    schema: z.object({
      ...base,
      capacity,
      pricing_type: z.enum(['hourly', 'session', 'full_day', 'custom']),
    }),
    restricted: true,
  },
  shops: {
    table: 'shops',
    label: 'number',
    search: "c.number || ' ' || c.business_type",
    select: 'c.*',
    join: '',
    schema: z.object({
      number: name,
      business_type: z.string().trim().max(160).default(''),
      area: z.string().trim().max(160).default(''),
      ...price,
      notes: text,
      active: base.active,
    }),
    restricted: true,
  },
  services: {
    table: 'services',
    label: 'name',
    search: 'c.name',
    select: 'c.*',
    join: '',
    schema: z.object(base),
    restricted: true,
  },
  expenses: {
    table: 'expenses',
    label: 'expense_date',
    search: "c.description || ' ' || c.category || ' ' || c.reference",
    select: 'c.*, c.expense_date::text AS expense_day',
    join: '',
    schema: z.object({
      category: name,
      description: name,
      amount: positiveMoney,
      expense_date: date,
      method: paymentMethod,
      reference: text,
      notes: text,
    }),
    restricted: false,
  },
} as const;

export const catalogRouter = Router();
const availability = z
  .object({ start: localTime, end: localTime })
  .refine(({ start, end }) => end > start, 'End time must be after start time');
catalogRouter.get('/availability', async (req, res) => {
  const { start, end } = availability.parse(req.query);
  const result = await one(
    db(),
    `WITH times AS (
    SELECT ($1::timestamp AT TIME ZONE timezone) AS starts, ($2::timestamp AT TIME ZONE timezone) AS ends FROM business_settings WHERE id
  ),
  inventory AS (
    SELECT 'lodging' AS kind,r.id,r.number AS label,r.default_price,r.capacity,'night' AS pricing_type
      FROM rooms r JOIN room_categories c ON c.id=r.category_id WHERE c.active AND r.status IN ('ready','cleaning')
    UNION ALL SELECT 'venue',id,name,default_price,capacity,pricing_type FROM event_halls WHERE active
  )
  SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY kind,label),'[]') AS items FROM (
    SELECT kind,id,label,default_price::text,capacity,pricing_type, NOT EXISTS(
      SELECT 1 FROM booking_items b, times t WHERE b.reserved AND (b.room_id=inventory.id OR b.hall_id=inventory.id)
        AND b.starts_at < t.ends AND b.ends_at > t.starts
    ) AS available FROM inventory
  ) r`,
    [start, end],
  );
  send(res, result.items);
});

catalogRouter.get('/rooms/:id', async (req, res) => {
  send(
    res,
    await one(
      db(),
      `SELECT c.*, category.name AS category_name FROM rooms c
    JOIN room_categories category ON category.id=c.category_id WHERE c.id=$1`,
      [paramId(req)],
    ),
  );
});

for (const [route, config] of Object.entries(definitions)) {
  const path = '/' + route;
  catalogRouter.get(path, async (req, res) => {
    const filter = pageQuery
      .extend({ from: date.optional(), to: date.optional() })
      .parse(req.query);
    const expenses = route === 'expenses';
    const kind =
      route === 'customers'
        ? customerKind.optional().parse(req.query.kind)
        : undefined;
    const bounds = expenses
      ? ' AND ($2::date IS NULL OR c.expense_date >= $2) AND ($3::date IS NULL OR c.expense_date <= $3)'
      : kind
        ? ' AND c.kind=$2'
        : '';
    const values = expenses
      ? [filter.q, filter.from ?? null, filter.to ?? null]
      : kind
        ? [filter.q, kind]
        : [filter.q];
    const result = await paginate(
      `SELECT ${config.select} FROM ${config.table} c ${config.join}
      WHERE (${config.search}) ILIKE '%' || $1 || '%' ${bounds}`,
      values,
      filter.page,
      filter.limit,
      `${config.label} ${expenses ? 'DESC' : 'ASC'}, id`,
    );
    send(res, result);
  });

  for (const method of ['post', 'put'] as const) {
    const updating = method === 'put';
    const middleware =
      config.restricted && !(route === 'rooms' && updating) ? [adminOnly] : [];
    catalogRouter[method](
      updating ? path + '/:id' : path,
      ...middleware,
      async (req, res) => {
        const recordId = updating ? paramId(req) : null;
        const actor = account(res);
        const statusOnly =
          route === 'rooms' && updating && actor.role !== 'admin';
        const device = deviceDetails(req.body);
        // The room status form accepts nothing but the status.
        const body = { ...req.body };
        delete body.base_updated_at;
        delete body.made_at;
        const payload = statusOnly
          ? definitions.rooms.schema
              .pick({ status: true })
              .required()
              .strict()
              .parse(body)
          : config.schema.parse(body);
        const result = await onceTransaction(req, actor.id, async (client) => {
          const currency =
            route === 'expenses' && !updating
              ? (
                  await one<{ currency: string }>(
                    client,
                    'SELECT currency FROM business_settings WHERE id',
                  )
                ).currency
              : null;
          const data = currency ? { ...payload, currency } : { ...payload };
          // A record added offline already has its ID on the device.
          if (!updating && device.id) Object.assign(data, { id: device.id });
          if (recordId)
            await checkVersion(
              client,
              config.table,
              recordId,
              device.base_updated_at,
            );
          if (
            route === 'customers' &&
            updating &&
            'kind' in payload &&
            payload.kind === 'customer'
          ) {
            const rented = await client.query(
              'SELECT 1 FROM shop_leases WHERE customer_id=$1 LIMIT 1',
              [recordId],
            );
            if (rented.rowCount)
              throw new ApiError(
                409,
                'TENANT_HAS_RENTAL',
                'This tenant has a shop rental, so they must stay a tenant.',
              );
          }
          if (route === 'rooms' && !statusOnly) {
            const room = definitions.rooms.schema.parse(payload);
            if (room.category_name) {
              const category = await one<{ id: string }>(
                client,
                `INSERT INTO room_categories (name, default_price, capacity)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name
                 RETURNING id`,
                [room.category_name, room.default_price, room.capacity],
              );
              Object.assign(data, { category_id: category.id });
              Reflect.deleteProperty(data, 'category_name');
            } else if (!room.category_id) {
              throw new ApiError(
                422,
                'ROOM_TYPE_REQUIRED',
                'Enter a room type.',
              );
            }
          }
          const keys = Object.keys(data);
          const values = Object.values(data);
          const record = updating
            ? await one<QueryResultRow>(
                client,
                `UPDATE ${config.table} SET ${keys.map((key, index) => `${key}=$${index + 2}`).join(',')},updated_at=now() WHERE id=$1 RETURNING *`,
                [recordId, ...values],
              )
            : await one<QueryResultRow>(
                client,
                `INSERT INTO ${config.table}(${keys.join(',')}) VALUES(${keys.map((_key, index) => `$${index + 1}`).join(',')}) RETURNING *`,
                values,
              );
          if (route === 'rooms' && record.category_id) {
            const category = await one<{ active: boolean }>(
              client,
              'SELECT active FROM room_categories WHERE id=$1',
              [record.category_id],
            );
            if (
              !category.active &&
              ['ready', 'cleaning'].includes(record.status)
            ) {
              throw new ApiError(
                422,
                'INACTIVE_CATEGORY',
                'Activate this room category or use the Inactive status.',
              );
            }
          }
          await audit(
            client,
            actor.id,
            updating ? 'updated' : 'created',
            config.table,
            record.id,
          );
          return record;
        });
        send(res, result, updating ? 200 : 201);
      },
    );
  }
}
