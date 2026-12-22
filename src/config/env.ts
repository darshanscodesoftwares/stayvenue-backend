import { config } from 'dotenv';
import { z } from 'zod';

config({ quiet: true });

export const portNumber = z.coerce.number().int().min(1).max(65535);

const httpOrigin = z
  .url({ protocol: /^https?$/ })
  .transform((value) => new URL(value))
  .refine(
    (url) =>
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
    'Expected an HTTP origin without credentials, path, query, or fragment',
  )
  .transform((url) => url.origin);

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: portNumber.default(5011),
  APP_NAME: z.string().trim().min(1).default('SRI RANGA COMPLEX'),
  FRONTEND_URL: httpOrigin.default('http://localhost:5188'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const fields = parsed.error.issues
    .map((issue) => issue.path.join('.'))
    .join(', ');
  throw new Error(`Invalid server configuration for ${fields}`);
}

export const env = parsed.data;
