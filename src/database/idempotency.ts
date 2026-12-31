import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ApiError, id } from '../utils/http.js';
import { one, transaction, type Db } from './query.js';

/** What a device adds, so that newer changes by others are noticed. */
const deviceFields = z.object({
  id: id.optional(),
  base_updated_at: z.iso.datetime({ offset: true }).optional(),
  made_at: z.iso.datetime({ offset: true }).optional(),
  base_refunded: z.coerce.number().optional(),
});
export function deviceDetails(body: unknown) {
  const input = deviceFields.parse(body ?? {});
  // A device clock that runs ahead must not put a change in the future.
  const made = input.made_at ? Date.parse(input.made_at) : Date.now();
  return { ...input, made_at: new Date(Math.min(made, Date.now())) };
}

/** Refuses a change of a record that someone else changed since it was read. */
export async function checkVersion(
  client: Db,
  table: string,
  recordId: string,
  base: string | undefined,
) {
  if (!base) return;
  const { unchanged } = await one<{ unchanged: boolean }>(
    client,
    `SELECT date_trunc('milliseconds',updated_at)=$2::timestamptz AS unchanged FROM ${table} WHERE id=$1 FOR UPDATE`,
    [recordId, base],
  );
  if (!unchanged)
    throw new ApiError(
      409,
      'RECORD_CHANGED',
      'Someone else changed this in the meantime. Check what is saved now before you go on.',
    );
}

/**
 * A transaction that runs once per Idempotency-Key. A repeat of the same
 * request returns the first answer. A failed attempt leaves nothing behind,
 * so it can be tried again.
 */
export function onceTransaction<T>(
  req: Request,
  actor: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const header = req.get('idempotency-key');
  return transaction(async (client) => {
    if (!header) return work(client);
    const key = id.parse(header);
    // Added when a change is kept for later, so a retry can differ in this.
    const body = { ...req.body, made_at: undefined };
    const hash = createHash('sha256')
      .update(JSON.stringify([req.method, req.originalUrl, body]))
      .digest('hex');
    // A concurrent copy waits here until the first one commits or rolls back.
    const claim = await client.query(
      'INSERT INTO sync_operations(operation_id,actor_id,request_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [key, actor, hash],
    );
    if (!claim.rowCount) {
      const first = await one<{
        actor_id: string;
        request_hash: string;
        response: T;
      }>(
        client,
        'SELECT actor_id,request_hash,response FROM sync_operations WHERE operation_id=$1',
        [key],
      );
      if (first.actor_id !== actor || first.request_hash !== hash)
        throw new ApiError(
          409,
          'KEY_REUSED',
          'This change was already sent with different details.',
        );
      return first.response;
    }
    const result = await work(client);
    await client.query(
      'UPDATE sync_operations SET response=$2 WHERE operation_id=$1',
      [key, JSON.stringify(result)],
    );
    return result;
  });
}
