import bcrypt from 'bcrypt';
import { z } from 'zod';
import { closeDatabasePool } from '../pool.js';
import { one, transaction } from '../query.js';
import { password } from '../../modules/auth/auth.js';
import { email, name } from '../../utils/http.js';

const input = z.object({ name, email, password }).safeParse({
  name: process.env.ADMIN_NAME,
  email: process.env.ADMIN_EMAIL,
  password: process.env.ADMIN_PASSWORD,
});
if (!input.success)
  throw new Error(
    'Set ADMIN_NAME, ADMIN_EMAIL and ADMIN_PASSWORD (12–72 bytes).',
  );
const values = input.data;
try {
  const hash = await bcrypt.hash(values.password, 12);
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(629273505)');
    const existing = await one<{ present: boolean }>(
      client,
      "SELECT EXISTS(SELECT 1 FROM users WHERE role='admin') AS present",
    );
    if (existing.present)
      throw new Error(
        'An administrator already exists. Use Staff in the application to manage accounts.',
      );
    await client.query(
      "INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,'admin')",
      [values.name, values.email, hash],
    );
  });
  console.info('Initial administrator created.');
} finally {
  await closeDatabasePool();
}
