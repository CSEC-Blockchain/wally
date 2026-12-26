import { type AllowanceState, type PolicyRules, WINDOWS, type Window, accrue, budgetKeys, compilePolicy, getNetwork, parsePolicy, readAllowances, readTokenBalance } from "@wally/shared";
import { type PublicClient, formatUnits } from "viem";
import type { User } from "./auth";
import { fromChain } from "./chain";
import { type Db, type Queryable, address } from "./db";
import { requestAccess, requestRemoval } from "./delegations";
import { ApiError, notFound } from "./errors";
import { type Caller, type WalletRow, findWallet } from "./wallets";

const POLICY = `SELECT p.*, d.agent_id, d.status, d.failure_code, d.activated_at, d.ended_at, d.rules_changed_at, a.name AS agent_name, a.signer_address
  FROM policies p JOIN delegations d ON d.id = p.delegation_id JOIN agents a ON a.id = d.agent_id`;

const policyView = (row: any) => ({
  id: row.id as string, walletId: row.wallet_id as string, version: row.version as number, rules: row.rules as PolicyRules,
  agentId: row.agent_id as string, agentName: row.agent_name as string, agentAddress: address(row.signer_address),
  status: (row.status === "revoked" && row.failure_code === "replaced" ? "superseded" : row.status) as string, failureCode: row.failure_code as string | null,
  /** The chain's rules no longer come from here, so what this page says about them may be wrong. */
  changedOutsideWally: row.rules_changed_at !== null,
  createdBy: row.created_by as string, createdAt: row.created_at as Date, activatedAt: row.activated_at as Date | null, endedAt: row.ended_at as Date | null,
});

/** Records a new version. It has no effect until the owner signs and the chain confirms it. */
export async function createPolicy(db: Db, chain: PublicClient, user: User, walletId: string, input: { agentId: string; policy: unknown }) {
  const wallet = await findWallet(db, user, walletId);
  const invalid = (fields: { path: string; message: string }[]) => new ApiError(422, "invalid_policy", "Some rules are not valid.", { fields });
  const parsed = parsePolicy(input.policy, { chainId: wallet.chain_id, safe: address(wallet.address), now: Math.floor(Date.now() / 1000) });
  if (!parsed.ok) throw invalid(parsed.problems);
  const codes = await fromChain(() => Promise.all(parsed.rules.contracts.map((c) => chain.getCode({ address: c.address }))));
  // An address without code accepts any call and does nothing. Code could also appear there later.
  const empty = codes.flatMap((code, i) => (code ? [] : [{ path: `contracts.${i}.address`, message: `has no contract on ${getNetwork(wallet.chain_id).name}` }]));
  if (empty.length) throw invalid(empty);
  const { policyId, ownerAction } = await requestAccess(db, chain, user, walletId, { agentId: input.agentId, expiresAt: new Date(parsed.rules.expiresAt), rules: parsed.rules });
  return { policy: await onePolicy(db, walletId, "p.id = $2", policyId), ownerAction };
}

async function onePolicy(q: Queryable, walletId: string, where: string, value: unknown) {
  const { rows: [row] } = await q.query(`${POLICY} WHERE p.wallet_id = $1 AND ${where}`, [walletId, value]);
  if (!row) throw notFound("Policy");
  return policyView(row);
}

export async function listPolicies(db: Db, user: User, walletId: string) {
  await findWallet(db, user, walletId);
  const { rows } = await db.query(`${POLICY} WHERE p.wallet_id = $1 ORDER BY p.version DESC LIMIT 100`, [walletId]);
  return { data: rows.map(policyView) };
}
export async function getPolicyVersion(db: Db, user: User, walletId: string, version: number) {
  await findWallet(db, user, walletId);
  return onePolicy(db, walletId, "p.version = $2", version);
}

/** Amounts already promised to payments that have not finished. */
export async function readReservations(q: Queryable, walletId: string): Promise<Record<string, bigint>> {
  const { rows } = await q.query(
    `SELECT token, sum(amount)::text AS total FROM transactions WHERE wallet_id = $1 AND token IS NOT NULL
     AND (status IN ('queued', 'submitted') OR (status = 'awaiting_signature' AND sign_by > now())) GROUP BY token`, [walletId]);
  return Object.fromEntries(rows.map((r) => [r.token, BigInt(r.total)]));
}

export type Budgets = Awaited<ReturnType<typeof readBudgets>>;
/**
 * What is left, from the Roles contract itself at one block.
 * Reservations must be read before this. A payment that finishes in between is then counted twice, never missed.
 */
export async function readBudgets(chain: PublicClient, wallet: WalletRow, rules: PolicyRules, reserved: Record<string, bigint>) {
  const policy = compilePolicy(wallet.chain_id, rules);
  const block = await chain.getBlock();
  const at = { blockNumber: block.number };
  const now = Number(block.timestamp);
  const safe = address(wallet.address);
  const [allowances, balances] = await Promise.all([
    readAllowances(chain, wallet.chain_id, safe, at),
    Promise.all(policy.tokens.map((t) => readTokenBalance(chain, wallet.chain_id, t.token, safe, at))),
  ]);
  return {
    at, now, allowances, policy,
    tokens: policy.tokens.map((t, i) => {
      const hold = reserved[t.token] ?? 0n;
      const windows = budgetKeys(policy).filter((b) => b.token === t.token).map((b) => {
        const a: AllowanceState = allowances[b.key] ?? { refill: 0n, maxRefill: 0n, period: 0, balance: 0n, timestamp: 0 };
        const { balance, timestamp } = accrue(a, now);
        return { window: b.window as Window, limit: b.limit, spent: b.limit > balance ? b.limit - balance : 0n, reserved: hold, available: balance > hold ? balance - hold : 0n, resetsAt: timestamp + WINDOWS[b.window] };
      });
      return { token: t.token, balance: balances[i]!, unreserved: balances[i]! > hold ? balances[i]! - hold : 0n, windows };
    }),
  };
}

/** The policy an agent is under now, or the one the owner switched off. */
export async function currentPolicy(q: Queryable, walletId: string) {
  const { rows: [row] } = await q.query(`${POLICY} WHERE p.wallet_id = $1 AND d.status IN ('active', 'disabled') ORDER BY d.status = 'active' DESC, p.version DESC LIMIT 1`, [walletId]);
  return row ?? null;
}

export async function getPolicy(db: Db, chain: PublicClient, caller: Caller, walletId: string) {
  const wallet = await findWallet(db, caller, walletId);
  const row = await currentPolicy(db, walletId);
  if (!row || (caller.kind === "agent" && row.agent_id !== caller.agentId)) throw notFound("Policy");
  const reserved = await readReservations(db, walletId);
  const { at, now, tokens } = await fromChain(() => readBudgets(chain, wallet, row.rules, reserved));
  const known = getNetwork(wallet.chain_id).tokens;
  return {
    ...policyView(row), blockNumber: at.blockNumber.toString(), asOf: new Date(now * 1000),
    budgets: tokens.map((t) => {
      const text = (units: bigint) => formatUnits(units, known[t.token].decimals);
      return { token: t.token, balance: text(t.balance), windows: t.windows.map((w) => ({ window: w.window, limit: text(w.limit), spent: text(w.spent), reserved: text(w.reserved), available: text(w.available), resetsAt: new Date(w.resetsAt * 1000) })) };
    }),
  };
}

/** The agent keeps its link and its history, but its role is removed on-chain once the owner signs. */
export const disablePolicy = (db: Db, user: User, walletId: string) => requestRemoval(db, user, walletId, "disable_policy");

