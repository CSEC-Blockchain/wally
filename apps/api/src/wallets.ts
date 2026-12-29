import { createHash } from "node:crypto";
import { getNetwork, predictRoles, predictSafe, readUsdcBalance, safeSaltNonce } from "@wally/shared";
import { type PublicClient, formatUnits } from "viem";
import type { Agent, User } from "./auth";
import { fromChain } from "./chain";
import { type Db, type Queryable, address, audit, bytes, enqueue, hex, newId, transaction } from "./db";
import { conflict, notFound, unprocessable } from "./errors";

export const MAX_WALLETS_PER_PROJECT = 10;

export type WalletRow = Record<string, any>;
export type Caller = User | Agent;

const DELEGATION_JSON = `(SELECT json_build_object('id', d.id, 'agentId', d.agent_id, 'kind', d.kind, 'status', d.status, 'expiresAt', d.expires_at)
  FROM delegations d WHERE d.wallet_id = w.id AND d.status IN ('active', 'disabled', 'submitted', 'awaiting_signature')
  ORDER BY d.status = 'active' DESC, d.status = 'disabled', d.created_at DESC LIMIT 1) AS delegation`;
const DEPLOY_TX = `(SELECT s.tx_hash FROM chain_submissions s WHERE s.subject_id = w.id AND s.purpose = 'deploy_safe' AND s.status <> 'dropped'
  ORDER BY s.created_at DESC LIMIT 1) AS deploy_tx`;
const SELECT = `SELECT w.*, ${DELEGATION_JSON}, ${DEPLOY_TX} FROM wallets w`;

export const walletView = (row: WalletRow) => ({
  id: row.id as string, name: row.name as string, chainId: row.chain_id as number, network: getNetwork(row.chain_id).name,
  ownerAddress: address(row.owner_address), address: address(row.address), rolesAddress: address(row.roles_address),
  /** `undeployed` means the address is reserved for this owner but holds no code yet. */
  status: row.status as "undeployed" | "deploying" | "deployed" | "deploy_failed",
  failureCode: row.failure_code as string | null, deployTxHash: row.deploy_tx ? hex(row.deploy_tx) : null,
  /** Set when the last chain read found something other than "owned only by this person". */
  onChainProblem: row.onchain_problem as string | null, onChainCheckedAt: row.onchain_checked_at as Date | null,
  delegation: row.delegation as { id: string; agentId: string; kind: "link" | "policy"; status: string; expiresAt: string } | null,
  createdAt: row.created_at as Date,
});

/** An agent sees only the wallet it is linked to. Anything else looks like it does not exist. */
export async function findWallet(q: Queryable, caller: Caller, id: string, lock = ""): Promise<WalletRow> {
  const { rows: [row] } = caller.kind === "user"
    ? await q.query(`${SELECT} WHERE w.id = $1 AND w.project_id = $2 AND w.owner_user_id = $3 ${lock}`, [id, caller.projectId, caller.userId])
    : await q.query(`${SELECT} WHERE w.id = $1 AND w.project_id = $2 AND EXISTS (SELECT FROM delegations d WHERE d.wallet_id = w.id AND d.agent_id = $3 AND d.status IN ('active', 'disabled')) ${lock}`, [id, caller.projectId, caller.agentId]);
  if (!row) throw notFound("Wallet");
  return row;
}

export async function listWallets(db: Db, user: User, limit: number, cursor?: string) {
  const { rows } = await db.query(
    `${SELECT} WHERE w.project_id = $1 AND w.owner_user_id = $2
     AND ($3::text IS NULL OR (w.created_at, w.id) < (SELECT c.created_at, c.id FROM wallets c WHERE c.id = $3 AND c.project_id = $1))
     ORDER BY w.created_at DESC, w.id DESC LIMIT $4`, [user.projectId, user.userId, cursor ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  return { data: page.map(walletView), nextCursor: rows.length > limit ? (page.at(-1)!.id as string) : null };
}

/** A plain account has no code. One with an EIP-7702 delegation has 23 bytes starting 0xef0100 and still signs with its key. */
const isPlainAccount = (code: string | undefined) => !code || code === "0x" || /^0xef0100[0-9a-f]{40}$/i.test(code);

/** Reserves an address. Nothing is sent to the chain until the owner asks to deploy. */
export async function createWallet(db: Db, chain: PublicClient, chainId: number, user: User, idempotencyKey: string, input: { name: string; chainId?: number }) {
  if (input.chainId !== undefined && input.chainId !== chainId) throw unprocessable("unsupported_chain", `Only ${getNetwork(chainId).name} is supported.`);
  const requestHash = createHash("sha256").update(JSON.stringify([input.name])).digest();
  if (!isPlainAccount(await fromChain(() => chain.getCode({ address: user.address })))) {
    throw unprocessable("invalid_owner", "Your account is a smart contract. Only plain accounts can own a wallet for now.");
  }
  return transaction(db, async (tx) => {
    // Serialises creation within a project, so parallel requests see each other.
    await tx.query("SELECT FROM projects WHERE id = $1 FOR UPDATE", [user.projectId]);
    const { rows: [existing] } = await tx.query(`${SELECT} WHERE w.project_id = $1 AND w.idempotency_key = $2`, [user.projectId, idempotencyKey]);
    if (existing) {
      if (!requestHash.equals(existing.request_hash)) throw conflict("idempotency_conflict", "That key was used with a different request.");
      return { wallet: walletView(existing), created: false };
    }
    const { rows: [{ count }] } = await tx.query("SELECT count(*)::int AS count FROM wallets WHERE project_id = $1", [user.projectId]);
    if (count >= MAX_WALLETS_PER_PROJECT) throw conflict("wallet_limit_reached", `A project can have ${MAX_WALLETS_PER_PROJECT} wallets.`);

    const id = newId("wal");
    const salt = safeSaltNonce(id);
    const safe = predictSafe(chainId, user.address, salt);
    await tx.query(
      `INSERT INTO wallets (id, project_id, owner_user_id, name, chain_id, owner_address, address, roles_address, salt_nonce, idempotency_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, user.projectId, user.userId, input.name, chainId, bytes(user.address), bytes(safe), bytes(predictRoles(chainId, safe)), salt.toString(), idempotencyKey, requestHash]);
    await audit(tx, { projectId: user.projectId, walletId: id, type: "wallet.created", actor: { type: "user", id: user.userId }, data: { address: safe } });
    return { wallet: walletView(await findWallet(tx, user, id)), created: true };
  });
}

/** Safe to call twice: a wallet that is deploying or deployed is returned as it is. */
export async function requestDeployment(db: Db, user: User, id: string) {
  return transaction(db, async (tx) => {
    await findWallet(tx, user, id);
    const { rowCount } = await tx.query(
      "UPDATE wallets SET status = 'deploying', failure_code = NULL, updated_at = now() WHERE id = $1 AND status IN ('undeployed', 'deploy_failed')", [id]);
    if (rowCount) {
      await enqueue(tx, "deploy_safe", id);
      await audit(tx, { projectId: user.projectId, walletId: id, type: "wallet.deployment_requested", actor: { type: "user", id: user.userId } });
    }
    return walletView(await findWallet(tx, user, id));
  });
}

export async function getBalance(db: Db, chain: PublicClient, caller: Caller, id: string) {
  const wallet = await findWallet(db, caller, id);
  return fromChain(async () => {
    const block = await chain.getBlock();
    const balance = await readUsdcBalance(chain, wallet.chain_id, address(wallet.address), { blockNumber: block.number });
    return { usdc: formatUnits(balance, 6), blockNumber: block.number.toString(), asOf: new Date(Number(block.timestamp) * 1000) };
  });
}

export async function listEvents(db: Db, user: User, walletId: string, limit: number, cursor?: string) {
  await findWallet(db, user, walletId);
  // Events of one change share a time, so the ID decides between them.
  const { rows } = await db.query(
    `SELECT e.id, e.type, e.actor_type, e.data, e.created_at FROM audit_events e LEFT JOIN audit_events c ON c.id = $2 AND c.wallet_id = $1
     WHERE e.wallet_id = $1 AND ($2::text IS NULL OR e.created_at < c.created_at OR (e.created_at = c.created_at AND e.id > c.id))
     ORDER BY e.created_at DESC, e.id LIMIT $3`, [walletId, cursor ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  return { data: page.map((r) => ({ id: r.id as string, type: r.type, actor: r.actor_type, data: r.data, createdAt: r.created_at })), nextCursor: rows.length > limit ? page.at(-1)!.id as string : null };
}
