import { readFile } from 'node:fs/promises';
import { env } from '../../config/env.js';
import { closeDatabasePool } from '../pool.js';
import { transaction } from '../query.js';

if (env.NODE_ENV === 'production')
  throw new Error('Demo seed is disabled in production.');
try {
  const sql = await readFile(
    new URL('../seeds/demo.sql', import.meta.url),
    'utf8',
  );
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(629273506)');
    await client.query(sql);
  });
  console.info('Demo inventory and reservations are ready.');
} finally {
  await closeDatabasePool();
}
