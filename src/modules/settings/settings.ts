import { Router } from 'express';
import { z } from 'zod';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import { audit, db, one } from '../../database/query.js';
import {
  ApiError,
  name,
  optionalEmail,
  paymentMethod,
  percent,
  send,
  text,
} from '../../utils/http.js';
import { account, adminOnly } from '../auth/auth.js';

const prefix = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,12}$/, 'Use 1–12 letters or digits');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const schema = z.object({
  name,
  logo: z
    .string()
    .max(266_690)
    .refine(
      (value) =>
        !value ||
        /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value),
      'Use a PNG or JPEG logo up to 200 KB',
    )
    .default(''),
  address: text,
  phone: text,
  email: optionalEmail,
  gstin: text,
  bank_details: text,
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/),
  timezone: z.string().trim().min(1).max(100),
  invoice_prefix: prefix,
  // Left as it is when an older version of the website does not send it.
  rental_invoice_prefix: prefix.optional(),
  booking_prefix: prefix,
  tax_rate: percent,
  check_in: time,
  check_out: time,
  payment_methods: z
    .array(paymentMethod)
    .min(1)
    .max(4)
    .transform((values) => [...new Set(values)]),
  invoice_footer: text,
  cancellation_policy: text,
});

export type Settings = z.output<typeof schema> & {
  today: string;
  updated_at: Date;
};

export const settingsSql = `SELECT name,logo,address,phone,email,gstin,bank_details,currency,timezone,invoice_prefix,rental_invoice_prefix,
  booking_prefix,tax_rate,to_char(check_in,'HH24:MI') AS check_in,to_char(check_out,'HH24:MI') AS check_out,
  payment_methods,invoice_footer,cancellation_policy,updated_at,(now() AT TIME ZONE timezone)::date::text AS today
  FROM business_settings WHERE id`;

export const settingsRouter = Router();
settingsRouter.get('/', async (_req, res) =>
  send(res, await one<Settings>(db(), settingsSql)),
);
const cancellationValue = z.number().int().min(0).max(100);
const cancellationRules = z.object({
  graceHours: cancellationValue,
  graceFee: cancellationValue.default(0),
  beforeArrival: cancellationValue,
  lateHours: cancellationValue,
  lateFee: cancellationValue,
  afterArrival: cancellationValue,
  noShowHours: cancellationValue,
  noShowFee: cancellationValue,
  propertyFee: cancellationValue.default(0),
});

settingsRouter.patch('/cancellation-policy', adminOnly, async (req, res) => {
  const rules = cancellationRules.parse(req.body);
  const { base_updated_at } = deviceDetails(req.body);
  const result = await onceTransaction(req, account(res).id, async (client) => {
    await checkVersion(client, 'business_settings', 'true', base_updated_at);
    await client.query(
      'UPDATE business_settings SET cancellation_policy=$1,updated_at=now() WHERE id',
      [JSON.stringify(rules)],
    );
    await audit(client, account(res).id, 'updated', 'settings', null, {
      field: 'cancellation_policy',
    });
    return one<Settings>(client, settingsSql);
  });
  send(res, result);
});

settingsRouter.put('/', adminOnly, async (req, res) => {
  const input = schema.parse(req.body);
  const { base_updated_at } = deviceDetails(req.body);
  const result = await onceTransaction(req, account(res).id, async (client) => {
    await checkVersion(client, 'business_settings', 'true', base_updated_at);
    const valid = await one<{ valid: boolean }>(
      client,
      'SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=$1) AS valid',
      [input.timezone],
    );
    if (!valid.valid)
      throw new ApiError(
        422,
        'INVALID_TIMEZONE',
        'Enter a valid IANA timezone, such as Asia/Kolkata.',
      );
    const keys = (Object.keys(input) as Array<keyof typeof input>).filter(
      (key) =>
        key !== 'cancellation_policy' ||
        req.body.cancellation_policy !== undefined,
    );
    await client.query(
      `UPDATE business_settings SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(', ')},updated_at=now() WHERE id`,
      keys.map((key) => input[key]),
    );
    await audit(client, account(res).id, 'updated', 'settings', null);
    const saved = await one<Settings>(client, settingsSql);
    if (saved.invoice_prefix === saved.rental_invoice_prefix)
      throw new ApiError(
        422,
        'SAME_PREFIX',
        'Booking and rental invoices need different number prefixes.',
      );
    return saved;
  });
  send(res, result);
});
