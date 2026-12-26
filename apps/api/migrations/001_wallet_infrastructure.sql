-- Wally Phase 1. No column in this schema may ever hold a private key.

CREATE DOMAIN address AS bytea CHECK (octet_length(VALUE) = 20);
CREATE DOMAIN hash32 AS bytea CHECK (octet_length(VALUE) = 32);

CREATE TABLE users (
  id text PRIMARY KEY,
  address address NOT NULL UNIQUE,
  last_sign_in_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash hash32 PRIMARY KEY,
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_nonces (
  nonce text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_members (
  project_id text NOT NULL REFERENCES projects,
  user_id text NOT NULL REFERENCES users,
  role text NOT NULL CHECK (role = 'owner'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE agents (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9-]{3,40}$'),
  name text NOT NULL,
  signer_address address NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, slug)
);

CREATE TABLE api_keys (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects,
  agent_id text REFERENCES agents,
  kind text NOT NULL CHECK (kind IN ('agent')),
  name text NOT NULL,
  prefix text NOT NULL,
  secret_hash hash32 NOT NULL UNIQUE,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'agent') = (agent_id IS NOT NULL))
);

CREATE TABLE wallets (
  id text PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects,
  owner_user_id text NOT NULL REFERENCES users,
  name text NOT NULL,
  chain_id integer NOT NULL CHECK (chain_id = 84532),
  owner_address address NOT NULL,
  address address NOT NULL,
  roles_address address NOT NULL,
  salt_nonce numeric(78, 0) NOT NULL,
  -- undeployed: the address is known but holds no code
  status text NOT NULL DEFAULT 'undeployed' CHECK (status IN ('undeployed', 'deploying', 'deployed', 'deploy_failed')),
  failure_code text,
  idempotency_key text NOT NULL,
  request_hash hash32 NOT NULL,
  deployed_at timestamptz,
  onchain_problem text,
  onchain_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, address),
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE delegations (
  id text PRIMARY KEY,
  wallet_id text NOT NULL REFERENCES wallets,
  agent_id text NOT NULL REFERENCES agents,
  role_number integer NOT NULL CHECK (role_number > 0),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_signature'
    CHECK (status IN ('awaiting_signature', 'submitted', 'active', 'revoked', 'failed', 'cancelled')),
  failure_code text,
  activated_at timestamptz,
  ended_at timestamptz,
  onchain_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (wallet_id, role_number)
);
-- One active and one pending link per wallet, and the same per agent. The pending one replaces the active one.
CREATE UNIQUE INDEX one_active_delegation ON delegations (wallet_id) WHERE status = 'active';
CREATE UNIQUE INDEX one_pending_delegation ON delegations (wallet_id) WHERE status IN ('awaiting_signature', 'submitted');
CREATE UNIQUE INDEX agent_active_once ON delegations (agent_id) WHERE status = 'active';
CREATE UNIQUE INDEX agent_pending_once ON delegations (agent_id) WHERE status IN ('awaiting_signature', 'submitted');

CREATE TABLE owner_actions (
  id text PRIMARY KEY,
  wallet_id text NOT NULL REFERENCES wallets,
  delegation_id text NOT NULL REFERENCES delegations,
  kind text NOT NULL CHECK (kind IN ('link_agent', 'revoke_agent')),
  status text NOT NULL DEFAULT 'awaiting_signature'
    CHECK (status IN ('awaiting_signature', 'queued', 'submitted', 'confirmed', 'failed', 'cancelled')),
  safe_nonce numeric(78, 0),
  safe_tx jsonb,
  safe_tx_hash hash32 UNIQUE,
  signature bytea CHECK (octet_length(signature) = 65),
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Safe nonces are sequential, so only one signed action can be in progress.
CREATE UNIQUE INDEX one_owner_action_in_flight ON owner_actions (wallet_id) WHERE status IN ('queued', 'submitted');
CREATE UNIQUE INDEX one_open_revocation ON owner_actions (delegation_id)
  WHERE kind = 'revoke_agent' AND status IN ('awaiting_signature', 'queued', 'submitted');

CREATE TABLE delegation_checks (
  id text PRIMARY KEY,
  delegation_id text NOT NULL REFERENCES delegations,
  status text NOT NULL DEFAULT 'awaiting_signature'
    CHECK (status IN ('awaiting_signature', 'queued', 'submitted', 'confirmed', 'failed')),
  payload_hash hash32 NOT NULL UNIQUE,
  signature bytea CHECK (octet_length(signature) = 65),
  failure_code text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE relayers (
  address address PRIMARY KEY,
  next_nonce bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Written before broadcasting, so a crash resends the same bytes and can never send twice.
CREATE TABLE chain_submissions (
  id text PRIMARY KEY,
  subject_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('deploy_safe', 'owner_action', 'delegation_check')),
  wallet_id text NOT NULL REFERENCES wallets,
  relayer_address address NOT NULL REFERENCES relayers,
  relayer_nonce bigint NOT NULL,
  tx_hash hash32 NOT NULL UNIQUE,
  raw_tx bytea NOT NULL,
  status text NOT NULL DEFAULT 'signed' CHECK (status IN ('signed', 'broadcast', 'succeeded', 'reverted', 'dropped')),
  block_number bigint,
  gas_used bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_live_submission ON chain_submissions (subject_id) WHERE status IN ('signed', 'broadcast');
CREATE INDEX submissions_by_subject ON chain_submissions (subject_id, created_at DESC);

CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('deploy_safe', 'owner_action', 'delegation_check', 'refresh_wallet')),
  subject_id text NOT NULL,
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_id)
);
CREATE INDEX jobs_due ON jobs (run_at);

CREATE TABLE audit_events (
  id text PRIMARY KEY,
  project_id text REFERENCES projects,
  wallet_id text REFERENCES wallets,
  type text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id text,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_by_wallet ON audit_events (wallet_id, created_at DESC, id);
CREATE INDEX audit_by_project ON audit_events (project_id, created_at DESC, id);

-- The API and worker connect as a member of this role. It cannot change the audit log or delete records.
DO $$ BEGIN
  CREATE ROLE wally_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; -- roles are shared by every database on the server
END $$;
GRANT USAGE ON SCHEMA public TO wally_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO wally_app;
GRANT DELETE ON sessions, auth_nonces, jobs TO wally_app;
REVOKE UPDATE ON audit_events FROM wally_app;
REVOKE ALL ON schema_migrations FROM wally_app;
