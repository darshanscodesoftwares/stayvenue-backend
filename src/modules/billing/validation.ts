import { z } from 'zod';
import { ApiError, money, percent } from '../../utils/http.js';

export const pricing = {
  package_price: money.nullish().transform((value) => value ?? null),
  discount_type: z.enum(['fixed', 'percent']).default('fixed'),
  discount_value: money.default('0'),
  tax_rate: percent.optional(),
};

export function validatePricing(
  input: { discount_type: string; discount_value: string },
  totals: {
    subtotal: string;
    priced_subtotal: string;
    total: string;
    paid: string;
  },
) {
  // All stored amounts have at most two decimal places. Integer cents compare them exactly.
  const cents = (value: string) => {
    const [whole = '0', subunits = ''] = String(value).split('.');
    return BigInt(whole) * 100n + BigInt((subunits + '00').slice(0, 2));
  };
  const limit =
    input.discount_type === 'percent' ? '100' : totals.priced_subtotal;
  if (
    cents(totals.subtotal) > 99999999999999n ||
    cents(totals.total) > 99999999999999n
  ) {
    throw new ApiError(
      422,
      'AMOUNT_TOO_LARGE',
      'The charges exceed the supported amount.',
    );
  }
  if (cents(input.discount_value) > cents(limit)) {
    throw new ApiError(
      422,
      'INVALID_DISCOUNT',
      'The discount exceeds the amount it applies to.',
    );
  }
  if (cents(totals.total) < cents(totals.paid)) {
    throw new ApiError(
      409,
      'ALREADY_COLLECTED',
      'The revised total is lower than payments already collected. Record any applicable refunds first.',
    );
  }
}

export const paymentStatuses = z.enum([
  'unpaid',
  'partially_paid',
  'paid',
  'refunded',
]);
