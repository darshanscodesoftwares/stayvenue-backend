import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { ApiError, id } from '../utils/http.js';
import { one, transaction } from './query.js';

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
    const hash = createHash('sha256')
      .update(JSON.stringify([req.method, req.originalUrl, req.body]))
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
