import {
  type SafeTx, buildDelegationCheck, encodeLinkAgent, encodeRevokeAgent, probeDelegation, readRoles, readSafe, recoverAgentSigner,
  recoverSafeSigner, safeProblems, safeTypedData, normalizeSignature,
} from "@wally/shared";
import { type Hex, type PublicClient, hashTypedData, isAddressEqual } from "viem";
import type { Agent, User } from "./auth";
import { fromChain } from "./chain";
import { type Db, type Queryable, address, audit, bytes, enqueue, hex, newId, transaction, violated } from "./db";
import { conflict, notFound, unprocessable } from "./errors";
import { type Caller, type WalletRow, findWallet } from "./wallets";

const DAY = 86_400_000;
export const MAX_DELEGATION_DAYS = 90;
const CHECK_MINUTES = 15;

const unix = (date: Date) => Math.floor(date.getTime() / 1000);

const actionView = (row: any) => ({
  id: row.id as string, walletId: row.wallet_id as string, delegationId: row.delegation_id as string,
  kind: row.kind as "link_agent" | "revoke_agent",
  status: row.status as "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "cancelled",
  failureCode: row.failure_code as string | null, txHash: row.tx_hash ? hex(row.tx_hash) : null, createdAt: row.created_at as Date,
});
const lastTx = (id: string) => `(SELECT s.tx_hash FROM chain_submissions s WHERE s.subject_id = ${id} AND s.status <> 'dropped' ORDER BY s.created_at DESC LIMIT 1) AS tx_hash`;

const delegationView = (row: any) => ({
  id: row.id as string, walletId: row.wallet_id as string, agentId: row.agent_id as string, agentName: row.agent_name as string,
  agentAddress: address(row.signer_address), roleNumber: row.role_number as number, status: row.status as string,
  failureCode: row.failure_code as string | null, expiresAt: row.expires_at as Date, activatedAt: row.activated_at as Date | null, endedAt: row.ended_at as Date | null,
});
const DELEGATION = "SELECT d.*, a.name AS agent_name, a.signer_address FROM delegations d JOIN agents a ON a.id = d.agent_id";

/** A failed link whose access turned out to exist on-chain must still be revocable. */
const REVOCABLE = "(d.status = 'active' OR d.failure_code = 'verification_failed')";

const forProbe = (wallet: WalletRow, d: any) => ({
  chainId: wallet.chain_id as number, safe: address(wallet.address), owner: address(wallet.owner_address), agent: address(d.signer_address), roleNumber: d.role_number as number,
});

export async function requestDelegation(db: Db, chain: PublicClient, user: User, walletId: string, input: { agentId: string; expiresAt: Date }) {
  const lifetime = input.expiresAt.getTime() - Date.now();
  if (lifetime < 5 * 60_000 || lifetime > MAX_DELEGATION_DAYS * DAY) {
    throw unprocessable("invalid_expiry", `Access must last between 5 minutes and ${MAX_DELEGATION_DAYS} days.`);
  }
  const expiresAt = new Date(unix(input.expiresAt) * 1000); // the chain counts whole seconds
  await findWallet(db, user, walletId);
  const { rows: [agent] } = await db.query("SELECT * FROM agents WHERE id = $1 AND project_id = $2", [input.agentId, user.projectId]);
  if (!agent) throw notFound("Agent");
  if (await fromChain(() => chain.getCode({ address: address(agent.signer_address) }))) throw unprocessable("signer_is_contract", "The agent's address now holds contract code.");

  try {
    return await transaction(db, async (tx) => {
      const wallet = await findWallet(tx, user, walletId, "FOR UPDATE OF w");
      if (wallet.status !== "deployed") throw conflict("wallet_not_deployed", "Deploy the wallet before linking an agent.");
      const { rows: [current] } = await tx.query("SELECT status FROM agents WHERE id = $1 FOR UPDATE", [agent.id]);
      if (current.status !== "active") throw conflict("agent_disabled", "That agent is disabled.");
      const elsewhere = await tx.query("SELECT FROM delegations WHERE agent_id = $1 AND wallet_id <> $2 AND status IN ('active', 'submitted', 'awaiting_signature')", [agent.id, walletId]);
      if (elsewhere.rowCount) throw conflict("agent_has_wallet", "That agent is already linked to another wallet.");
      const id = newId("dlg");
      await tx.query(
        `INSERT INTO delegations (id, wallet_id, agent_id, role_number, expires_at)
         SELECT $1, $2, $3, coalesce(max(role_number), 0) + 1, $4 FROM delegations WHERE wallet_id = $2`, [id, walletId, agent.id, expiresAt]);
      const actionId = newId("act");
      await tx.query("INSERT INTO owner_actions (id, wallet_id, delegation_id, kind) VALUES ($1, $2, $3, 'link_agent')", [actionId, walletId, id]);
      await audit(tx, { projectId: user.projectId, walletId, type: "delegation.requested", actor: { type: "user", id: user.userId }, data: { delegationId: id, agentId: agent.id, expiresAt } });
      return { delegation: delegationView((await tx.query(`${DELEGATION} WHERE d.id = $1`, [id])).rows[0]), ownerAction: await getOwnerAction(tx, user, actionId) };
    });
  } catch (error) {
    if (violated(error)) throw conflict("delegation_in_progress", "Finish or cancel the link that is already in progress.");
    throw error;
  }
}

/** The stored record plus what the chain says at this moment. */
export async function getDelegation(db: Db, chain: PublicClient, caller: Caller, walletId: string) {
  const wallet = await findWallet(db, caller, walletId);
  const { rows } = await db.query(`${DELEGATION} WHERE d.wallet_id = $1 ORDER BY d.role_number DESC LIMIT 20`, [walletId]);
  const current = rows.find((d) => d.status === "active") ?? rows.find((d) => d.failure_code === "verification_failed");
  const pending = rows.find((d) => ["awaiting_signature", "submitted"].includes(d.status));
  const { rows: actions } = await db.query(
    `SELECT o.*, ${lastTx("o.id")} FROM owner_actions o WHERE o.wallet_id = $1 AND o.status IN ('awaiting_signature', 'queued', 'submitted') ORDER BY o.created_at DESC`, [walletId]);
  const onChain = current ? await fromChain(async () => {
    const block = await chain.getBlock();
    const probe = await probeDelegation(chain, forProbe(wallet, current), { blockNumber: block.number });
    return { ...probe, blockNumber: block.number.toString(), asOf: new Date(Number(block.timestamp) * 1000) };
  }) : null;
  return {
    current: current ? { ...delegationView(current), onChain } : null,
    pending: pending && caller.kind === "user" ? delegationView(pending) : null,
    ownerActions: caller.kind === "user" ? actions.map(actionView) : [],
    history: caller.kind === "user" ? rows.filter((d) => d !== current && d !== pending).map(delegationView) : [],
  };
}

export async function requestRevocation(db: Db, user: User, walletId: string) {
  return transaction(db, async (tx) => {
    await findWallet(tx, user, walletId, "FOR UPDATE OF w");
    const { rows: [d] } = await tx.query(`SELECT d.* FROM delegations d WHERE d.wallet_id = $1 AND ${REVOCABLE} ORDER BY d.status = 'active' DESC, d.role_number DESC LIMIT 1`, [walletId]);
    if (!d) throw conflict("nothing_to_revoke", "No agent has access to this wallet.");
    const { rows: [open] } = await tx.query("SELECT id FROM owner_actions WHERE delegation_id = $1 AND kind = 'revoke_agent' AND status IN ('awaiting_signature', 'queued', 'submitted')", [d.id]);
    if (open) return getOwnerAction(tx, user, open.id);
    const id = newId("act");
    await tx.query("INSERT INTO owner_actions (id, wallet_id, delegation_id, kind) VALUES ($1, $2, $3, 'revoke_agent')", [id, walletId, d.id]);
    await audit(tx, { projectId: user.projectId, walletId, type: "delegation.revocation_requested", actor: { type: "user", id: user.userId }, data: { delegationId: d.id } });
    return getOwnerAction(tx, user, id);
  });
}

async function actionRow(q: Queryable, user: User, id: string, lock = "") {
  const { rows: [row] } = await q.query(
    `SELECT o.*, ${lastTx("o.id")} FROM owner_actions o JOIN wallets w ON w.id = o.wallet_id
     WHERE o.id = $1 AND w.project_id = $2 AND w.owner_user_id = $3 ${lock}`, [id, user.projectId, user.userId]);
  if (!row) throw notFound("Owner action");
  return row;
}
export const getOwnerAction = async (q: Queryable, user: User, id: string) => actionView(await actionRow(q, user, id));

const wrongStatus = () => conflict("owner_action_wrong_status", "This action was already signed, finished or cancelled.");
export const serializeSafeTx = (tx: SafeTx) => Object.fromEntries(Object.entries(tx).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
export const parseSafeTx = (json: any): SafeTx => ({ ...json, ...Object.fromEntries(["value", "safeTxGas", "baseGas", "gasPrice", "nonce"].map((k) => [k, BigInt(json[k])])) });

/** Builds the exact transaction to sign, using the Safe's state right now. */
export async function prepareOwnerAction(db: Db, chain: PublicClient, user: User, id: string) {
  const action = await actionRow(db, user, id);
  if (action.status !== "awaiting_signature") throw wrongStatus();
  const wallet = await findWallet(db, user, action.wallet_id);
  const { rows: [d] } = await db.query(`${DELEGATION} WHERE d.id = $1`, [action.delegation_id]);
  const { rows: [active] } = await db.query(`${DELEGATION} WHERE d.wallet_id = $1 AND ${REVOCABLE} AND d.id <> $2 ORDER BY d.status = 'active' DESC, d.role_number DESC LIMIT 1`, [wallet.id, d.id]);
  if (action.kind === "link_agent" && d.expires_at.getTime() < Date.now()) throw conflict("delegation_expired", "The chosen end time has passed. Cancel this and start again.");
  const base = forProbe(wallet, d);
  const [safe, roles] = await fromChain(() => Promise.all([readSafe(chain, base.safe), readRoles(chain, base.chainId, base.safe)]));
  const problems = safeProblems(base.chainId, base.safe, base.owner, safe);
  if (!safe.deployed || problems.length || (roles.deployed && !roles.controlledBySafe)) {
    throw conflict("wallet_unexpected_state", `The wallet on-chain is not in the expected state (${problems.join(", ") || "roles_not_controlled_by_safe"}).`);
  }
  const tx = action.kind === "revoke_agent" ? encodeRevokeAgent(base, safe.nonce) : encodeLinkAgent({
    ...base, expiresAt: unix(d.expires_at), rolesDeployed: roles.deployed, moduleEnabled: safe.modules.length > 0,
    ...(active ? { replaces: { agent: address(active.signer_address), roleNumber: active.role_number } } : {}),
  }, safe.nonce);
  const safeTxHash = hashTypedData(safeTypedData(base.chainId, base.safe, tx));
  const saved = await db.query("UPDATE owner_actions SET safe_nonce = $2, safe_tx = $3, safe_tx_hash = $4, updated_at = now() WHERE id = $1 AND status = 'awaiting_signature'",
    [id, safe.nonce.toString(), serializeSafeTx(tx), bytes(safeTxHash)]);
  if (!saved.rowCount) throw wrongStatus();
  return { safeTx: serializeSafeTx(tx), safeTxHash, chainId: base.chainId, safeAddress: base.safe };
}

export async function signOwnerAction(db: Db, chain: PublicClient, user: User, id: string, input: { safeTxHash: Hex; signature: Hex }) {
  const seen = await actionRow(db, user, id);
  const wallet = await findWallet(db, user, seen.wallet_id);
  if (seen.status !== "awaiting_signature") throw wrongStatus();
  if (!seen.safe_tx || hex(seen.safe_tx_hash) !== input.safeTxHash.toLowerCase()) throw conflict("safe_nonce_stale", "The transaction changed. Review and sign it again.");
  const tx = parseSafeTx(seen.safe_tx);
  const [chainId, safe, owner] = [wallet.chain_id, address(wallet.address), address(wallet.owner_address)];
  const signer = await recoverSafeSigner(chainId, safe, tx, input.signature).catch(() => null);
  if (!signer || !isAddressEqual(signer, owner)) throw unprocessable("invalid_signature", "That signature is not from the wallet's owner.");
  // The owner recorded here is not enough. The chain decides who owns the wallet.
  const state = await fromChain(() => readSafe(chain, safe));
  if (safeProblems(chainId, safe, signer, state).length || !state.deployed) throw conflict("wallet_unexpected_state", "The wallet on-chain is not in the expected state.");
  if (state.nonce !== tx.nonce) throw conflict("safe_nonce_stale", "The wallet made another transaction since. Review and sign it again.");

  try {
    return await transaction(db, async (q) => {
      const { rowCount } = await q.query(
        "UPDATE owner_actions SET status = 'queued', signature = $3, updated_at = now() WHERE id = $1 AND status = 'awaiting_signature' AND safe_tx_hash = $2",
        [id, seen.safe_tx_hash, bytes(normalizeSignature(input.signature))]);
      if (!rowCount) throw conflict("safe_nonce_stale", "The transaction changed. Review and sign it again.");
      if (seen.kind === "link_agent") await q.query("UPDATE delegations SET status = 'submitted', updated_at = now() WHERE id = $1 AND status = 'awaiting_signature'", [seen.delegation_id]);
      await enqueue(q, "owner_action", id);
      await audit(q, { projectId: user.projectId, walletId: wallet.id, type: "owner_action.signed", actor: { type: "user", id: user.userId }, data: { ownerActionId: id, kind: seen.kind, safeTxHash: input.safeTxHash } });
      return getOwnerAction(q, user, id);
    });
  } catch (error) {
    if (violated(error) === "one_owner_action_in_flight") throw conflict("owner_action_in_progress", "Another signed action for this wallet is still in progress.");
    throw error;
  }
}

export async function cancelOwnerAction(db: Db, user: User, id: string) {
  return transaction(db, async (tx) => {
    const action = await actionRow(tx, user, id, "FOR UPDATE OF o");
    if (action.status !== "awaiting_signature") throw wrongStatus();
    await tx.query("UPDATE owner_actions SET status = 'cancelled', updated_at = now() WHERE id = $1", [id]);
    if (action.kind === "link_agent") await tx.query("UPDATE delegations SET status = 'cancelled', ended_at = now(), updated_at = now() WHERE id = $1", [action.delegation_id]);
    await audit(tx, { projectId: user.projectId, walletId: action.wallet_id, type: "owner_action.cancelled", actor: { type: "user", id: user.userId }, data: { ownerActionId: id, kind: action.kind } });
    return getOwnerAction(tx, user, id);
  });
}

/* The agent proves it holds the delegated key by signing the one call its role permits. */

const checkView = (row: any) => ({
  id: row.id as string, delegationId: row.delegation_id as string, status: row.status as string, failureCode: row.failure_code as string | null,
  txHash: row.tx_hash ? hex(row.tx_hash) : null, expiresAt: row.expires_at as Date,
});

async function activeDelegation(q: Queryable, agent: Agent, walletId: string) {
  const { rows: [d] } = await q.query(`${DELEGATION} WHERE d.wallet_id = $1 AND d.agent_id = $2 AND d.status = 'active'`, [walletId, agent.agentId]);
  if (!d) throw notFound("Delegation");
  return d;
}

/** Asks the chain, not the database, whether the agent is authorised. */
async function requireOnChainAuthority(chain: PublicClient, wallet: WalletRow, d: any) {
  const probe = await fromChain(() => probeDelegation(chain, forProbe(wallet, d)));
  if (!probe.authorized) throw conflict(probe.reason === "expired" ? "delegation_expired" : "not_authorized_on_chain", `The wallet does not currently authorise this agent (${probe.reason}).`);
}

export async function createCheck(db: Db, chain: PublicClient, agent: Agent, walletId: string) {
  const wallet = await findWallet(db, agent, walletId);
  const d = await activeDelegation(db, agent, walletId);
  await requireOnChainAuthority(chain, wallet, d);
  const id = newId("chk");
  const check = buildDelegationCheck({ ...forProbe(wallet, d), checkId: id });
  const { rows: [row] } = await db.query(
    `INSERT INTO delegation_checks (id, delegation_id, payload_hash, expires_at) VALUES ($1, $2, $3, now() + interval '${CHECK_MINUTES} minutes') RETURNING *`, [id, d.id, bytes(check.hash)]);
  return { ...checkView(row), typedData: check.typedData };
}

async function checkRow(q: Queryable, agent: Agent, id: string) {
  const { rows: [row] } = await q.query(
    `SELECT c.*, d.wallet_id, d.role_number, a.signer_address, ${lastTx("c.id")} FROM delegation_checks c
     JOIN delegations d ON d.id = c.delegation_id JOIN agents a ON a.id = d.agent_id WHERE c.id = $1 AND d.agent_id = $2`, [id, agent.agentId]);
  if (!row) throw notFound("Check");
  return row;
}
export const getCheck = async (db: Db, agent: Agent, id: string) => checkView(await checkRow(db, agent, id));

export async function signCheck(db: Db, chain: PublicClient, agent: Agent, id: string, signature: Hex) {
  const row = await checkRow(db, agent, id);
  const wallet = await findWallet(db, agent, row.wallet_id);
  if (row.status !== "awaiting_signature") throw conflict("check_wrong_status", "This check was already signed.");
  if (row.expires_at < new Date()) throw conflict("check_expired", "This check expired. Start a new one.");
  const d = await activeDelegation(db, agent, row.wallet_id);
  if (d.id !== row.delegation_id) throw conflict("check_expired", "The agent's access changed. Start a new check.");
  // Rebuilt from our own records, so the agent cannot choose what it signs for.
  const check = buildDelegationCheck({ ...forProbe(wallet, d), checkId: id });
  const signer = await recoverAgentSigner(check.typedData, signature).catch(() => null);
  if (!signer || !isAddressEqual(signer, address(d.signer_address))) throw unprocessable("invalid_signature", "That signature is not from this agent's key.");
  await requireOnChainAuthority(chain, wallet, d);
  return transaction(db, async (tx) => {
    const { rowCount } = await tx.query("UPDATE delegation_checks SET status = 'queued', signature = $2, updated_at = now() WHERE id = $1 AND status = 'awaiting_signature'", [id, bytes(normalizeSignature(signature))]);
    if (!rowCount) throw conflict("check_wrong_status", "This check was already signed.");
    await enqueue(tx, "delegation_check", id);
    await audit(tx, { projectId: agent.projectId, walletId: wallet.id, type: "delegation.check_signed", actor: { type: "agent", id: agent.agentId }, data: { checkId: id, delegationId: d.id } });
    return checkView(await checkRow(tx, agent, id));
  });
}
