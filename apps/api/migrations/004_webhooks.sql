-- Wally Phase 5. A message is saved in the same transaction as the change it reports, and sent afterwards.
-- Losing these tables loses news about money, never money or limits.

CREATE TABLE webhooks (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects,
  url text NOT NULL CHECK (url LIKE 'https://%'),
  events text[] NOT NULL CHECK (cardinality(events) > 0),
  -- Needed again for every signature, so it is encrypted and not hashed. Erased when the webhook is deleted.
  secret_encrypted bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK ((secret_encrypted IS NULL) = (deleted_at IS NOT NULL))
);
CREATE INDEX live_webhooks ON webhooks (project_id) WHERE deleted_at IS NULL;

CREATE TABLE webhook_deliveries (
  id text PRIMARY KEY,
  webhook_id text NOT NULL REFERENCES webhooks,
  event_id text NOT NULL,
  type text NOT NULL,
  -- The exact text that is signed and sent, the same on every attempt.
  payload text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  last_response_code integer,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (webhook_id, event_id)
);
CREATE INDEX deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX deliveries_by_webhook ON webhook_deliveries (webhook_id, created_at DESC, id DESC);

-- What the owner should look at. Shown until they dismiss it.
CREATE TABLE alerts (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects,
  wallet_id text NOT NULL REFERENCES wallets,
  code text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  dismissed_at timestamptz
);
CREATE INDEX open_alerts ON alerts (project_id, created_at DESC, id DESC) WHERE dismissed_at IS NULL;

-- Written by the worker, because the API cannot see whether it runs.
CREATE TABLE service_status (
  chain_id integer PRIMARY KEY,
  worker_seen_at timestamptz NOT NULL,
  gas_balance numeric(78, 0),
  gas_low boolean NOT NULL DEFAULT false
);
ALTER TABLE chain_cursors ADD COLUMN latest_block bigint;

GRANT SELECT, INSERT ON webhooks, webhook_deliveries, alerts, service_status TO wally_app;
GRANT UPDATE (secret_encrypted, deleted_at) ON webhooks TO wally_app;
GRANT UPDATE (status, attempts, next_attempt_at, locked_until, last_response_code, last_error, delivered_at) ON webhook_deliveries TO wally_app;
GRANT DELETE ON webhook_deliveries TO wally_app; -- old ones are removed after 30 days
GRANT UPDATE (dismissed_at) ON alerts TO wally_app;
GRANT UPDATE (worker_seen_at, gas_balance, gas_low) ON service_status TO wally_app;
