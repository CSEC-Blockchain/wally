-- Wally Phase 3. An approval is the owner's signature on one exact Safe transaction, checked by the chain.
-- These tables coordinate it and record it. Writing APPROVED here authorises nothing.

ALTER TABLE transactions
  DROP CONSTRAINT transactions_outcome_check,
  ADD CONSTRAINT transactions_outcome_check CHECK (outcome IN ('ALLOWED', 'REQUIRES_APPROVAL', 'REJECTED', 'POLICY_EXPIRED', 'INSUFFICIENT_PERMISSION')),
  DROP CONSTRAINT transactions_status_check,
  -- needs_approval never changes. What happened next is in the approval.
  ADD CONSTRAINT transactions_status_check CHECK (status IN ('rejected', 'needs_approval', 'awaiting_signature', 'queued', 'submitted', 'confirmed', 'failed', 'expired')),
  DROP CONSTRAINT transactions_check1,
  ADD CONSTRAINT transactions_only_allowed_proceed CHECK (outcome = 'ALLOWED' OR status IN ('rejected', 'needs_approval') OR source = 'direct'),
  ADD CONSTRAINT transactions_approval_status CHECK ((outcome IS NOT DISTINCT FROM 'REQUIRES_APPROVAL') = (status = 'needs_approval'));

-- A request cannot be edited once it is stored, only its progress.
REVOKE UPDATE ON transactions FROM wally_app;
GRANT UPDATE (status, signature, tx_hash, log_index, block_number, failure_code, settled_at, updated_at) ON transactions TO wally_app;

CREATE TABLE approvals (
  id text PRIMARY KEY,
  transaction_id text NOT NULL UNIQUE REFERENCES transactions,
  wallet_id text NOT NULL REFERENCES wallets,
  delegation_id text NOT NULL REFERENCES delegations,
  agent_id text NOT NULL REFERENCES agents,
  -- The exact call. Its value is always 0, because policies do not allow ETH.
  call_to address NOT NULL,
  call_data bytea NOT NULL,
  call_hash hash32 NOT NULL,
  -- Written by the agent, and never checked.
  reason text CHECK (length(reason) BETWEEN 1 AND 500),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'EXECUTING', 'EXECUTED', 'FAILED', 'CANCELLED')),
  decided_by text REFERENCES users,
  decided_at timestamptz,
  decision_note text CHECK (length(decision_note) BETWEEN 1 AND 500),
  -- The deadline inside the signed transaction, and that transaction's hash.
  signed_until timestamptz,
  safe_tx_hash hash32 UNIQUE,
  failure_code text,
  -- Where the signed transaction ran. Set only when the chain shows that it did.
  tx_hash hash32,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((signed_until IS NULL) = (safe_tx_hash IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CHECK (status NOT IN ('APPROVED', 'EXECUTING', 'EXECUTED') OR (safe_tx_hash IS NOT NULL AND decided_by IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR (decided_by IS NOT NULL AND safe_tx_hash IS NULL)),
  CHECK (status <> 'EXECUTED' OR tx_hash IS NOT NULL),
  CHECK (tx_hash IS NULL OR safe_tx_hash IS NOT NULL)
);
CREATE INDEX approvals_by_wallet ON approvals (wallet_id, created_at DESC, id);
CREATE INDEX pending_approvals ON approvals (expires_at) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_open_identical_approval ON approvals (wallet_id, agent_id, call_hash) WHERE status IN ('PENDING', 'APPROVED', 'EXECUTING');

-- Refuses every step that is not in the lifecycle, whichever code asks for it.
CREATE FUNCTION guard_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR num_nonnulls(NEW.decided_by, NEW.decision_note, NEW.safe_tx_hash, NEW.tx_hash, NEW.settled_at) > 0 THEN
      RAISE EXCEPTION 'an approval starts as PENDING and undecided';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'PENDING' AND NEW.status IN ('APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED'))
    OR (OLD.status = 'APPROVED' AND NEW.status IN ('EXECUTING', 'EXPIRED', 'CANCELLED', 'FAILED'))
    OR (OLD.status = 'EXECUTING' AND NEW.status IN ('EXECUTED', 'FAILED'))
    -- A signature that left Wally can be used by anyone until its deadline. If the chain shows that it was, say so.
    OR (OLD.status IN ('APPROVED', 'FAILED', 'CANCELLED', 'EXPIRED') AND NEW.status = 'EXECUTED' AND OLD.safe_tx_hash IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'an approval cannot go from % to %', OLD.status, NEW.status;
  END IF;
  IF OLD.status <> 'PENDING' AND (NEW.decided_by, NEW.decided_at, NEW.decision_note, NEW.signed_until, NEW.safe_tx_hash)
    IS DISTINCT FROM (OLD.decided_by, OLD.decided_at, OLD.decision_note, OLD.signed_until, OLD.safe_tx_hash) THEN
    RAISE EXCEPTION 'a decision cannot be changed';
  END IF;
  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN RAISE EXCEPTION 'the evidence of an execution cannot be changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_approval BEFORE INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION guard_approval();

ALTER TABLE owner_actions
  DROP CONSTRAINT owner_actions_kind_check,
  ADD CONSTRAINT owner_actions_kind_check CHECK (kind IN ('link_agent', 'revoke_agent', 'install_policy', 'disable_policy', 'approve_transaction')),
  ADD COLUMN approval_id text REFERENCES approvals,
  ADD COLUMN valid_until timestamptz,
  ADD CONSTRAINT owner_actions_approval CHECK ((kind = 'approve_transaction') = (approval_id IS NOT NULL) AND (approval_id IS NULL) = (valid_until IS NULL));
CREATE UNIQUE INDEX one_open_action_per_approval ON owner_actions (approval_id) WHERE status IN ('awaiting_signature', 'queued', 'submitted');

GRANT SELECT, INSERT ON approvals TO wally_app;
GRANT UPDATE (status, decided_by, decided_at, decision_note, signed_until, safe_tx_hash, failure_code, tx_hash, settled_at, updated_at) ON approvals TO wally_app;
