import type { Request, Response } from 'express';
import { z } from 'zod';
import { successResponse } from './apiResponse.js';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function send<T>(res: Response, data: T, status = 200) {
  return res.status(status).json(successResponse(data));
}

export const id = z.uuid();
export const date = z.iso.date();
export const localTime = z.iso
  .datetime({ local: true })
  .refine((value) => !value.endsWith('Z'), 'Use local business time');
export const money = z
  .string()
  .trim()
  .regex(
    /^\d{1,10}(\.\d{1,2})?$/,
    'Enter an amount with up to two decimal places',
  );
export const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,6}(\.\d{1,3})?$/)
  .refine((value) => Number(value) > 0, 'Quantity must be positive');
export const percent = money.refine(
  (value) => Number(value) <= 100,
  'Rate cannot exceed 100%',
);
export const positiveMoney = money.refine(
  (value) => Number(value) > 0,
  'Amount must be positive',
);
export const paymentMethod = z.enum(['cash', 'upi', 'card', 'bank_transfer']);
export const text = z.string().trim().max(2000).default('');
export const name = z.string().trim().min(1).max(160);
export const email = z.email().trim().toLowerCase().max(254);
export const optionalEmail = z.union([email, z.literal('')]).default('');

export const pageQuery = z.object({
  q: z.string().trim().max(160).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const dateQuery = z.object({
  from: date.optional(),
  to: date.optional(),
});
export const reasons = z.object({ reason: name });
export function paramId(req: Request, key = 'id') {
  return id.parse(req.params[key]);
}
