import type { PoolClient, QueryResultRow } from 'pg';
import { getDatabasePool } from './pool.js';
import { ApiError } from '../utils/http.js';

export type Db = Pick<PoolClient, 'query'>;
export const db = getDatabasePool;

export async function one<T extends QueryResultRow = QueryResultRow>(
  runner: Db,
  sql: string,
  values: unknown[] = [],
): Promise<T> {
  const result = await runner.query<T>(sql, values);
  const row = result.rows[0];
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Record not found');
  return row;
}

export function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

export async function transaction<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getDatabasePool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function audit(
  runner: Db,
  user: string | null,
  action: string,
  entity: string,
  entityId: string | null,
  details: object = {},
) {
  await runner.query(
    'INSERT INTO audit_logs (actor_id, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5)',
    [user, action, entity, entityId, details],
  );
}

export async function paginate<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  values: unknown[],
  page: number,
  limit: number,
  order: string,
) {
  const index = values.length + 1;
  const result = await db().query<{ items: T[]; total: number }>(
    `WITH filtered AS MATERIALIZED (${sql}),
      entries AS (SELECT * FROM filtered ORDER BY ${order} LIMIT $${index} OFFSET $${index + 1})
      SELECT coalesce((SELECT jsonb_agg(to_jsonb(entries) ORDER BY ${order}) FROM entries),'[]') AS items,
             (SELECT count(*)::int FROM filtered) AS total`,
    [...values, limit, (page - 1) * limit],
  );
  return { ...result.rows[0], page, limit };
}
