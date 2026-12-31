import { Router } from 'express';
import type { Db } from '../../database/query.js';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import { audit, one } from '../../database/query.js';
import { ApiError, paramId, send } from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';
import { checkRefunds } from '../payments/payments.js';

type Rule = {
  table: string;
  /** What the audit log keeps about the deleted record. */
  keep: string;
  /** Each query finds something that still needs the record. */
  blocked?: [sql: string, message: string][];
  /** Parts of the record itself, removed with it. */
  parts?: string[];
};

const inUse = (what: string) =>
  `This ${what} is used in bookings, so it cannot be deleted. Make it inactive instead.`;
const removeInvoices = (where: string) => [
  `DELETE FROM gst_profiles WHERE record_id IN (SELECT id FROM invoices WHERE ${where})`,
  `DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE ${where})`,
  `DELETE FROM invoices WHERE ${where}`,
];
const leaseBills =
  'id IN (SELECT invoice_id FROM rental_invoices WHERE lease_id=$1)';

const rules: Record<string, Rule> = {
  customers: {
    table: 'customers',
    keep: 'name,kind',
    blocked: [
      [
        'SELECT 1 FROM shop_leases WHERE customer_id=$1',
        'This tenant has a shop rental. Delete the rental first.',
      ],
      [
        'SELECT 1 FROM bookings WHERE customer_id=$1',
        'This person has bookings. Delete those bookings first.',
      ],
      [
        'SELECT 1 FROM invoices WHERE customer_id=$1',
        'This person has invoices, so they cannot be deleted.',
      ],
    ],
  },
  rooms: {
    table: 'rooms',
    keep: 'number',
    blocked: [['SELECT 1 FROM booking_items WHERE room_id=$1', inUse('room')]],
  },
  'event-halls': {
    table: 'event_halls',
    keep: 'name',
    blocked: [['SELECT 1 FROM booking_items WHERE hall_id=$1', inUse('venue')]],
  },
  services: {
    table: 'services',
    keep: 'name',
    blocked: [
      ['SELECT 1 FROM booking_items WHERE service_id=$1', inUse('service')],
    ],
  },
  shops: {
    table: 'shops',
    keep: 'number',
    blocked: [
      [
        'SELECT 1 FROM shop_leases WHERE shop_id=$1',
        'This shop has a rental, now or in the past. Delete the rental first, or make the shop inactive.',
      ],
    ],
  },
  expenses: {
    table: 'expenses',
    keep: 'description,amount,expense_date::text',
  },
  bookings: {
    table: 'bookings',
    keep: 'reference',
    blocked: [
      [
        'SELECT 1 FROM payments WHERE booking_id=$1',
        'This booking has payments recorded. Delete those payment records first.',
      ],
      [
        'SELECT 1 FROM invoices WHERE booking_id=$1 AND number IS NOT NULL',
        'This booking has an issued invoice, so it must be kept. Cancel the booking instead.',
      ],
    ],
    parts: [
      ...removeInvoices('booking_id=$1'),
      'DELETE FROM booking_cancellations WHERE booking_id=$1',
      'DELETE FROM booking_policies WHERE booking_id=$1',
      'DELETE FROM booking_items WHERE booking_id=$1',
      'DELETE FROM gst_profiles WHERE record_id=$1',
    ],
  },
  invoices: {
    table: 'invoices',
    keep: 'invoice_date::text',
    blocked: [
      [
        'SELECT 1 FROM invoices WHERE id=$1 AND number IS NOT NULL',
        'An issued invoice must be kept, because GST invoice numbers cannot have gaps. Cancel it instead.',
      ],
    ],
    parts: [
      'DELETE FROM gst_profiles WHERE record_id=$1',
      'DELETE FROM invoice_items WHERE invoice_id=$1',
    ],
  },
  payments: {
    table: 'payments',
    keep: 'receipt_number,kind,method,amount,reference,booking_id,invoice_id,received_at',
    parts: ['DELETE FROM refunds WHERE payment_id=$1'],
  },
  'rentals/leases': {
    table: 'shop_leases',
    keep: 'shop_id,customer_id,monthly_rent,starts_on::text,ends_on::text',
    blocked: [
      [
        `SELECT 1 FROM invoices WHERE ${leaseBills} AND number IS NOT NULL`,
        'This rental has issued bills, so it must be kept. Set an end date instead.',
      ],
    ],
    parts: [
      // The links go with the bills, so the bills are found before both.
      `WITH bills AS (SELECT invoice_id AS id FROM rental_invoices WHERE lease_id=$1),
        gst AS (DELETE FROM gst_profiles WHERE record_id IN (SELECT id FROM bills))
        DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM bills)`,
      `DELETE FROM invoices WHERE ${leaseBills}`,
    ],
  },
  staff: {
    table: 'users',
    keep: 'name,email,role',
    blocked: [
      [
        'SELECT 1 FROM payments WHERE created_by=$1 UNION ALL SELECT 1 FROM refunds WHERE created_by=$1',
        'This person has recorded payments, so the account must be kept. Turn off "Account active" instead.',
      ],
    ],
    parts: [
      // Their name stays on the history of what they did.
      `UPDATE audit_logs SET actor_id=NULL,
        details=details || jsonb_build_object('actor',(SELECT name FROM users WHERE id=$1))
        WHERE actor_id=$1`,
    ],
  },
};

/** Payments and invoices lock the booking first, as everywhere else. */
async function lockParents(client: Db, table: string, recordId: string) {
  if (table !== 'payments' && table !== 'invoices') return;
  const parent = await one<{ booking_id: string | null }>(
    client,
    `SELECT booking_id FROM ${table} WHERE id=$1`,
    [recordId],
  );
  if (parent.booking_id)
    await client.query('SELECT 1 FROM bookings WHERE id=$1 FOR UPDATE', [
      parent.booking_id,
    ]);
}

export const deletionRouter = Router();
for (const [route, rule] of Object.entries(rules))
  deletionRouter.delete(`/${route}/:id`, adminOnly, async (req, res) => {
    const recordId = paramId(req);
    const actor = account(res);
    if (route === 'staff' && recordId === actor.id)
      throw new ApiError(
        409,
        'SELF_DELETE',
        'You cannot delete your own account.',
      );
    const device = deviceDetails(req.body);
    await onceTransaction(req, actor.id, async (client) => {
      await lockParents(client, rule.table, recordId);
      const record = await one(
        client,
        `SELECT ${rule.keep} FROM ${rule.table} WHERE id=$1 FOR UPDATE`,
        [recordId],
      );
      if (route === 'payments')
        await checkRefunds(client, recordId, device.base_refunded);
      else
        await checkVersion(
          client,
          rule.table,
          recordId,
          device.base_updated_at,
        );
      for (const [sql, message] of rule.blocked ?? []) {
        const found = await client.query(`${sql} LIMIT 1`, [recordId]);
        if (found.rowCount) throw new ApiError(409, 'RECORD_IN_USE', message);
      }
      for (const sql of rule.parts ?? []) await client.query(sql, [recordId]);
      await client.query(`DELETE FROM ${rule.table} WHERE id=$1`, [recordId]);
      await audit(client, actor.id, 'deleted', rule.table, recordId, record);
      return { id: recordId };
    });
    send(res, { id: recordId });
  });
