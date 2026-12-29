import { Pool } from 'pg';
import { z } from 'zod';
import { portNumber } from '../config/env.js';

const databaseEnv = z.object({
  DB_HOST: z.string().trim().min(1).default('localhost'),
  DB_PORT: portNumber.default(5432),
  DB_USER: z.string().trim().min(1),
  DB_PASSWORD: z.string().default(''),
  DB_NAME: z.string().trim().min(1).default('stayvenue'),
});

let pool: Pool | undefined;
let closePromise: Promise<void> | undefined;

export function getDatabasePool(): Pool {
  if (closePromise) {
    throw new Error('The database pool is shutting down');
  }

  if (pool) {
    return pool;
  }

  // Hosts such as Render provide one connection URL. Local setups use DB_*.
  const connectionString = process.env.DATABASE_URL?.trim();
  pool = new Pool({
    ...(connectionString ? { connectionString } : separateSettings()),
    max: 10,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
  });
  pool.on('error', (error) => {
    console.error('Idle PostgreSQL connection failed', error.message);
  });

  return pool;
}

function separateSettings() {
  const parsed = databaseEnv.safeParse(process.env);

  if (!parsed.success) {
    const fields = parsed.error.issues
      .map((issue) => issue.path.join('.'))
      .join(', ');
    throw new Error(`Invalid database configuration for ${fields}`);
  }

  const config = parsed.data;
  return {
    host: config.DB_HOST,
    port: config.DB_PORT,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    database: config.DB_NAME,
  };
}

export function closeDatabasePool(): Promise<void> {
  closePromise ??= pool?.end() ?? Promise.resolve();
  return closePromise;
}
