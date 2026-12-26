-- Wally Phase 2. The limits themselves are enforced by each wallet's Zodiac Roles contract.
-- These tables explain them and coordinate payments. Losing or changing them cannot raise a limit.

ALTER TABLE delegations
  ADD COLUMN kind text NOT NULL DEFAULT 'link' CHECK (kind IN ('link', 'policy')),
  -- Set when the chain shows a rule change that did not come from here. Wally then stops relaying for this agent.
  ADD COLUMN rules_changed_at timestamptz,
  DROP CONSTRAINT delegations_wallet_id_role_number_key,
  ADD CONSTRAINT delegations_role_once UNIQUE (wallet_id, kind, role_number),
  DROP CONSTRAINT delegations_status_check,
  -- disabled: the role is gone on-chain, but the agent stays linked so that its policy can be published again
  ADD CONSTRAINT delegations_status_check CHECK (status IN ('awaiting_signature', 'submitted', 'active', 'disabled', 'revoked', 'failed', 'cancelled'));

ALTER TABLE owner_actions
  DROP CONSTRAINT owner_actions_kind_check,
  ADD CONSTRAINT owner_actions_kind_check CHECK (kind IN ('link_agent', 'revoke_agent', 'install_policy', 'disable_policy'));
DROP INDEX one_open_revocation;
CREATE UNIQUE INDEX one_open_removal ON owner_actions (delegation_id)
  WHERE kind IN ('revoke_agent', 'disable_policy') AND status IN ('awaiting_signature', 'queued', 'submitted');

-- One row per version, never changed. Its status is that of its delegation.
CREATE TABLE policies (
  id text PRIMARY KEY,
  wallet_id text NOT NULL REFERENCES wallets,
  delegation_id text NOT NULL UNIQUE REFERENCES delegations,
  version integer NOT NULL CHECK (version > 0),
  rules jsonb NOT NULL,
  created_by text NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (wallet_id, version)
);

CREATE TABLE transactions (
  id text PRIMARY KEY,
  wallet_id text NOT NULL REFERENCES wallets,
  delegation_id text REFERENCES delegations,
  agent_id text REFERENCES agents,
  -- direct: the agent used the contracts without asking Wally, and it was found on-chain
  source text NOT NULL CHECK (source IN ('api', 'direct')),
  idempotency_key text,
  request_hash hash32,
  request jsonb NOT NULL,
  -- Set for a transfer of a known token. While the row is open, this amount is reserved.
  token text CHECK (token IN ('USDC', 'EURC')),
  amount numeric(39, 0) CHECK (amount >= 0),
  outcome text CHECK (outcome IN ('ALLOWED', 'REJECTED', 'POLICY_EXPIRED', 'INSUFFICIENT_PERMISSION')),
  reasons jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL CHECK (status IN ('rejected', 'awaiting_signature', 'queued', 'submitted', 'confirmed', 'failed', 'expired')),
  failure_code text,
  payload_hash hash32 UNIQUE,
  sign_by timestamptz,
  signature bytea CHECK (octet_length(signature) = 65),
  tx_hash hash32,
  log_index integer,
  block_number bigint,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, idempotency_key),
  UNIQUE (tx_hash, log_index),
  CHECK ((source = 'api') = (idempotency_key IS NOT NULL AND request_hash IS NOT NULL AND agent_id IS NOT NULL AND outcome IS NOT NULL)),
  CHECK (outcome = 'ALLOWED' OR status = 'rejected' OR source = 'direct'),
  CHECK (status NOT IN ('queued', 'submitted') OR (signature IS NOT NULL AND payload_hash IS NOT NULL)),
  CHECK ((token IS NULL) = (amount IS NULL))
);
CREATE INDEX transactions_by_wallet ON transactions (wallet_id, created_at DESC, id);
CREATE INDEX open_transactions ON transactions (wallet_id) WHERE status IN ('awaiting_signature', 'queued', 'submitted');

ALTER TABLE chain_submissions
  DROP CONSTRAINT chain_submissions_purpose_check,
  ADD CONSTRAINT chain_submissions_purpose_check CHECK (purpose IN ('deploy_safe', 'owner_action', 'delegation_check', 'transaction'));
ALTER TABLE jobs
  DROP CONSTRAINT jobs_kind_check,
  ADD CONSTRAINT jobs_kind_check CHECK (kind IN ('deploy_safe', 'owner_action', 'delegation_check', 'refresh_wallet', 'transaction'));

-- How far the event scanner has read.
CREATE TABLE chain_cursors (
  chain_id integer PRIMARY KEY,
  next_block bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON policies TO wally_app;
GRANT SELECT, INSERT, UPDATE ON transactions, chain_cursors TO wally_app;
