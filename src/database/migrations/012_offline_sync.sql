-- One row per change sent with an Idempotency-Key, so a retry is applied once.
CREATE TABLE sync_operations (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_hash text NOT NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
