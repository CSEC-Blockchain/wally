import {
  type Call, type SafeTx, attachAgentSignature, buildDelegationCheck, encodeSafeDeployment, encodeSafeExecution, linkMatchesLogs,
  probeDelegation, readRoles, readSafe, revertData, safeProblems,
} from "@wally/shared";
import {
  type LocalAccount, type PublicClient, type TransactionReceipt, TransactionReceiptNotFoundError, keccak256,
} from "viem";
import { safeMessage } from "./chain";
import { type Actor, type Db, type JobKind, type Queryable, address, audit, bytes, hex, newId, transaction } from "./db";
import { parseSafeTx } from "./delegations";

/** Fixed limits. Estimating is unsafe here: a failing Safe deployment can burn everything it is given. */
const GAS = { deploy_safe: 500_000n, owner_action: 1_500_000n, delegation_check: 400_000n } as const;
type RelayKind = keyof typeof GAS;
const MAX_ATTEMPTS = 8;
const SYSTEM: Actor = { type: "system" };

type Deps = { db: Db; chain: PublicClient; chainId: number; relayer: LocalAccount; leaseSeconds?: number };
type Submission = { id: string; tx_hash: Buffer; raw_tx: Buffer; status: string; relayer_nonce: string; block_number: string | null };
/** Something this subject can never recover from. Its row is marked failed with this code. */
class Permanent extends Error { constructor(readonly code: string) { super(code); } }
type Again = { retryMs: number } | void;

/** What differs between a deployment, an owner action and a check. Everything about sending is shared. */
type Relay = {
  walletId: string; projectId: string;
  /** Returns true when the goal already holds on-chain and nothing needs sending. */
  alreadyDone?: () => Promise<boolean>;
  call: () => Call | Promise<Call>;
  settle: (receipt: TransactionReceipt) => Promise<void>;
  fail: (code: string) => Promise<void>;
  onSubmitted?: (q: Queryable) => Promise<unknown>;
};

export function createWorker({ db, chain, chainId, relayer, leaseSeconds = 60 }: Deps) {
  const me = bytes(relayer.address);

  /** Subjects being given up on. For these, `relay` records the failure instead of sending. */
  const failing = new Map<string, string>();

  async function relay(kind: RelayKind, subjectId: string, r: Relay): Promise<Again> {
    if (failing.has(subjectId)) return r.fail(failing.get(subjectId)!);
    const { rows: [live] } = await db.query("SELECT * FROM chain_submissions WHERE subject_id = $1 AND status IN ('signed', 'broadcast')", [subjectId]);
    if (live) return follow(r, live);
    // Settled on-chain but the last run stopped before recording the outcome: record it, never send again.
    const { rows: [mined] } = await db.query(
      "SELECT * FROM chain_submissions WHERE subject_id = $1 AND status IN ('succeeded', 'reverted') AND created_at > (SELECT created_at FROM jobs WHERE kind = $2 AND subject_id = $1) ORDER BY created_at DESC LIMIT 1", [subjectId, kind]);
    if (mined) return r.settle(await chain.getTransactionReceipt({ hash: hex(mined.tx_hash) }));
    if (await r.alreadyDone?.()) return;

    const call = await r.call();
    try {
      await chain.call({ account: relayer.address, ...call, gas: GAS[kind] });
    } catch (error) {
      if (revertData(error) === undefined) throw error; // no answer from the chain, so try again later
      const { rows: [job] } = await db.query("SELECT attempts FROM jobs WHERE kind = $1 AND subject_id = $2", [kind, subjectId]);
      if (job.attempts >= 2) throw new Permanent("simulation_reverted");
      throw new Error("Simulation reverted. The RPC node may be behind, so this is tried three times.");
    }

    const fees = await chain.estimateFeesPerGas();
    const maxFeePerGas = fees.maxFeePerGas * 3n; // room for the price to rise, because Phase 1 has no fee replacement
    if (await chain.getBalance({ address: relayer.address }) < GAS[kind] * maxFeePerGas) throw new Error("The relayer needs more test ETH.");
    const chainNonce = await chain.getTransactionCount({ address: relayer.address, blockTag: "pending" });

    const submission = await transaction(db, async (tx) => {
      const { rows: [row] } = await tx.query("SELECT next_nonce FROM relayers WHERE address = $1 FOR UPDATE", [me]);
      const nonce = Math.max(Number(row.next_nonce), chainNonce);
      const raw = await relayer.signTransaction({ chainId, type: "eip1559", ...call, nonce, gas: GAS[kind], maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      const { rows: [saved] } = await tx.query(
        `INSERT INTO chain_submissions (id, subject_id, purpose, wallet_id, relayer_address, relayer_nonce, tx_hash, raw_tx)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`, [newId("sub"), subjectId, kind, r.walletId, me, nonce, bytes(keccak256(raw)), bytes(raw)]);
      await tx.query("UPDATE relayers SET next_nonce = $2, updated_at = now() WHERE address = $1", [me, nonce + 1]);
      await r.onSubmitted?.(tx);
      return saved as Submission;
    });
    return follow(r, submission);
  }

  /** Looks for the result and, until there is one, sends the same bytes again. */
  async function follow(r: Relay, s: Submission): Promise<Again> {
    const hash = hex(s.tx_hash);
    const receipt = await chain.getTransactionReceipt({ hash }).catch((e) => { if (e instanceof TransactionReceiptNotFoundError) return null; throw e; });
    if (receipt) {
      await db.query("UPDATE chain_submissions SET status = $2, block_number = $3, gas_used = $4, updated_at = now() WHERE id = $1",
        [s.id, receipt.status === "success" ? "succeeded" : "reverted", receipt.blockNumber.toString(), receipt.gasUsed.toString()]);
      return r.settle(receipt);
    }
    const used = await chain.getTransactionCount({ address: relayer.address, blockTag: "finalized" }).catch(() => 0);
    if (used > Number(s.relayer_nonce)) {
      // A finalised transaction took this nonce and it was not ours, so ours can never run. Start over.
      await db.query("UPDATE chain_submissions SET status = 'dropped', updated_at = now() WHERE id = $1", [s.id]);
      return { retryMs: 0 };
    }
    // "Already known" and "nonce too low" both mean it was sent before. The receipt decides, not this answer.
    await chain.sendRawTransaction({ serializedTransaction: hex(s.raw_tx) }).catch((e) => console.warn("broadcast:", safeMessage(e)));
    if (s.status === "signed") await db.query("UPDATE chain_submissions SET status = 'broadcast', updated_at = now() WHERE id = $1 AND status = 'signed'", [s.id]);
    return { retryMs: 1_000 };
  }

  const walletRow = async (id: string) => (await db.query("SELECT * FROM wallets WHERE id = $1", [id])).rows[0];

  async function deploySafe(id: string): Promise<Again> {
    const w = await walletRow(id);
    if (w.status !== "deploying") return;
    const [safe, owner] = [address(w.address), address(w.owner_address)];
    const finish = async (status: "deployed" | "deploy_failed", code: string | null, data: object = {}) => transaction(db, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE wallets SET status = $2, failure_code = $3, updated_at = now(),
         deployed_at = CASE WHEN $2 = 'deployed' THEN now() END, onchain_checked_at = now() WHERE id = $1 AND status = 'deploying'`, [id, status, code]);
      if (rowCount) await audit(tx, { projectId: w.project_id, walletId: id, type: status === "deployed" ? "wallet.deployed" : "wallet.deploy_failed", actor: SYSTEM, data: { code, ...data } });
    });
    /** Deployed means the chain shows the right code with this person as the only owner, however it got there. */
    const verify = async (at: { blockNumber?: bigint }, data: object = {}) => {
      const problems = safeProblems(w.chain_id, safe, owner, await readSafe(chain, safe, at));
      if (problems.includes("not_deployed")) return false;
      await finish(problems.length ? "deploy_failed" : "deployed", problems[0] ?? null, data);
      return true;
    };
    return relay("deploy_safe", id, {
      walletId: id, projectId: w.project_id,
      alreadyDone: () => verify({}, { note: "already deployed" }),
      call: () => encodeSafeDeployment(w.chain_id, owner, BigInt(w.salt_nonce)),
      // A revert can mean someone else deployed this same Safe first, which is still a success for the owner.
      settle: async (receipt) => {
        if (!(await verify({ blockNumber: receipt.blockNumber }, { txHash: receipt.transactionHash }))) await finish("deploy_failed", "transaction_reverted", { txHash: receipt.transactionHash });
      },
      fail: (code) => finish("deploy_failed", code),
    });
  }

  async function ownerAction(id: string): Promise<Again> {
    const { rows: [a] } = await db.query(
      `SELECT o.*, d.role_number, d.expires_at, g.signer_address FROM owner_actions o
       JOIN delegations d ON d.id = o.delegation_id JOIN agents g ON g.id = d.agent_id WHERE o.id = $1`, [id]);
    if (!["queued", "submitted"].includes(a.status)) return;
    const w = await walletRow(a.wallet_id);
    const safe = address(w.address), owner = address(w.owner_address);
    const target = { chainId: w.chain_id as number, safe, owner, agent: address(a.signer_address), roleNumber: a.role_number as number };
    const { rows: [previous] } = await db.query(
      "SELECT d.id, d.role_number, g.signer_address FROM delegations d JOIN agents g ON g.id = d.agent_id WHERE d.wallet_id = $1 AND d.status = 'active' AND d.id <> $2", [w.id, a.delegation_id]);

    const finish = (ok: boolean, code: string | null, data: object = {}) => transaction(db, async (tx) => {
      const { rowCount } = await tx.query("UPDATE owner_actions SET status = $2, failure_code = $3, updated_at = now() WHERE id = $1 AND status IN ('queued', 'submitted')", [id, ok ? "confirmed" : "failed", code]);
      if (!rowCount) return;
      const link = a.kind === "link_agent";
      if (ok && link) {
        if (previous) await tx.query("UPDATE delegations SET status = 'revoked', failure_code = 'replaced', ended_at = now(), updated_at = now() WHERE id = $1 AND status = 'active'", [previous.id]);
        await tx.query("UPDATE delegations SET status = 'active', activated_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id]);
      } else if (ok) {
        await tx.query("UPDATE delegations SET status = 'revoked', failure_code = NULL, ended_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id]);
      } else if (link) {
        await tx.query("UPDATE delegations SET status = 'failed', failure_code = $2, ended_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id, code]);
      }
      const type = ok ? (link ? "delegation.active" : "delegation.revoked") : link ? "delegation.failed" : "delegation.revocation_failed";
      await audit(tx, { projectId: w.project_id, walletId: w.id, type, actor: SYSTEM, data: { ownerActionId: id, delegationId: a.delegation_id, code, ...data } });
    });

    /** A successful receipt is not proof. Read back every property the owner was promised. */
    const settle = async (receipt: TransactionReceipt) => {
      const at = { blockNumber: receipt.blockNumber };
      const data = { txHash: receipt.transactionHash };
      const now = await probeDelegation(chain, target, at);
      if (a.kind === "revoke_agent") {
        const gone = !now.authorized && ["no_membership", "module_disabled"].includes(now.reason);
        return finish(gone, gone ? null : receipt.status === "reverted" ? "transaction_reverted" : "verification_failed", data);
      }
      if (receipt.status === "reverted") return finish(false, now.authorized ? "verification_failed" : "transaction_reverted", data);
      const [state, roles, old] = await Promise.all([
        readSafe(chain, safe, at), readRoles(chain, w.chain_id, safe, at),
        previous ? probeDelegation(chain, { ...target, agent: address(previous.signer_address), roleNumber: previous.role_number }, at) : null,
      ]);
      const ok = now.authorized && !old?.authorized && roles.controlledBySafe && state.deployed && state.modules.length === 1
        && safeProblems(w.chain_id, safe, owner, state).length === 0
        && linkMatchesLogs(receipt.logs, { ...target, expiresAt: Math.floor(a.expires_at.getTime() / 1000) });
      return finish(ok, ok ? null : "verification_failed", data);
    };

    return relay("owner_action", id, {
      walletId: w.id, projectId: w.project_id, settle,
      call: () => encodeSafeExecution(safe, parseSafeTx(a.safe_tx) as SafeTx, hex(a.signature)),
      onSubmitted: (tx) => tx.query("UPDATE owner_actions SET status = 'submitted', updated_at = now() WHERE id = $1 AND status = 'queued'", [id]),
      fail: async (code) => {
        // The owner may have submitted the same transaction themselves, so look before calling it a failure.
        const now = await probeDelegation(chain, target);
        if (a.kind === "revoke_agent") return finish(!now.authorized && now.reason === "no_membership", now.authorized ? code : null);
        return finish(false, now.authorized ? "verification_failed" : code);
      },
    });
  }

  async function delegationCheck(id: string): Promise<Again> {
    const { rows: [k] } = await db.query(
      `SELECT c.*, d.role_number, d.wallet_id, d.agent_id FROM delegation_checks c JOIN delegations d ON d.id = c.delegation_id WHERE c.id = $1`, [id]);
    if (!["queued", "submitted"].includes(k.status)) return;
    const w = await walletRow(k.wallet_id);
    const check = buildDelegationCheck({ chainId: w.chain_id, safe: address(w.address), owner: address(w.owner_address), roleNumber: k.role_number, checkId: id });
    const finish = (code: string | null, data: object = {}) => transaction(db, async (tx) => {
      const { rowCount } = await tx.query("UPDATE delegation_checks SET status = $2, failure_code = $3, updated_at = now() WHERE id = $1 AND status IN ('queued', 'submitted')", [id, code ? "failed" : "confirmed", code]);
      if (rowCount) await audit(tx, { projectId: w.project_id, walletId: w.id, type: code ? "delegation.check_failed" : "delegation.check_confirmed", actor: SYSTEM, data: { checkId: id, code, ...data } });
    });
    return relay("delegation_check", id, {
      walletId: w.id, projectId: w.project_id,
      call: () => attachAgentSignature(check.roles, check.data, check.salt, hex(k.signature)),
      onSubmitted: (tx) => tx.query("UPDATE delegation_checks SET status = 'submitted', updated_at = now() WHERE id = $1 AND status = 'queued'", [id]),
      settle: (receipt) => {
        const ran = receipt.status === "success" && receipt.logs.some((l) => l.address.toLowerCase() === check.roles.toLowerCase());
        return finish(ran ? null : "transaction_reverted", { txHash: receipt.transactionHash });
      },
      fail: (code) => finish(code),
    });
  }

  /** Notices changes made outside Wally: a new owner, another module, or access removed or granted directly. */
  async function refreshWallet(id: string): Promise<Again> {
    const w = await walletRow(id);
    if (w.status !== "deployed") return;
    const [safe, owner] = [address(w.address), address(w.owner_address)];
    const { number } = await chain.getBlock();
    const at = { blockNumber: number };
    const problem = safeProblems(w.chain_id, safe, owner, await readSafe(chain, safe, at))[0] ?? null;
    const { rows } = await db.query(
      `SELECT d.id, d.status, d.role_number, d.failure_code, g.signer_address FROM delegations d JOIN agents g ON g.id = d.agent_id
       WHERE d.wallet_id = $1 AND (d.status = 'active' OR (d.status = 'failed' AND d.role_number = (SELECT max(role_number) FROM delegations WHERE wallet_id = $1)))
       AND NOT EXISTS (SELECT FROM owner_actions o WHERE o.wallet_id = $1 AND o.status IN ('queued', 'submitted'))`, [id]);
    const probes = await Promise.all(rows.map((d) => probeDelegation(chain, { chainId: w.chain_id, safe, owner, agent: address(d.signer_address), roleNumber: d.role_number }, at)));
    await transaction(db, async (tx) => {
      const changed = await tx.query("UPDATE wallets SET onchain_problem = $2, onchain_checked_at = now() WHERE id = $1 AND onchain_problem IS DISTINCT FROM $2", [id, problem]);
      if (changed.rowCount) await audit(tx, { projectId: w.project_id, walletId: id, type: problem ? "wallet.onchain_problem" : "wallet.onchain_problem_cleared", actor: SYSTEM, data: { problem } });
      else await tx.query("UPDATE wallets SET onchain_checked_at = now() WHERE id = $1", [id]);
      for (const [i, d] of rows.entries()) {
        const p = probes[i]!;
        const removed = d.status === "active" && !p.authorized && p.reason === "no_membership";
        const appeared = d.status === "failed" && p.authorized && d.failure_code !== "verification_failed";
        if (removed) await tx.query("UPDATE delegations SET status = 'revoked', failure_code = 'revoked_outside_wally', ended_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1 AND status = 'active'", [d.id]);
        else if (appeared) await tx.query("UPDATE delegations SET failure_code = 'verification_failed', updated_at = now() WHERE id = $1 AND status = 'failed'", [d.id]);
        else await tx.query("UPDATE delegations SET onchain_checked_at = now() WHERE id = $1", [d.id]);
        if (removed || appeared) await audit(tx, { projectId: w.project_id, walletId: id, type: removed ? "delegation.revoked" : "delegation.unexpected_access", actor: SYSTEM, data: { delegationId: d.id, code: removed ? "revoked_outside_wally" : "verification_failed" } });
      }
    });
  }

  const handlers: Record<JobKind, (id: string) => Promise<Again>> = { deploy_safe: deploySafe, owner_action: ownerAction, delegation_check: delegationCheck, refresh_wallet: refreshWallet };

  async function giveUp(kind: JobKind, id: string, code: string): Promise<boolean> {
    if (kind === "refresh_wallet") return true;
    // A transaction that may still land, or landed without its outcome being recorded, is followed for as long as it takes.
    const open = await db.query(
      `SELECT FROM chain_submissions WHERE subject_id = $1 AND (status IN ('signed', 'broadcast')
       OR (status <> 'dropped' AND created_at > (SELECT created_at FROM jobs WHERE kind = $2 AND subject_id = $1)))`, [id, kind]);
    if (open.rowCount) return false;
    failing.set(id, code);
    try { await handlers[kind](id); } finally { failing.delete(id); }
    return true;
  }

  /** Takes one due job. Returns false when there is nothing to do. */
  async function runOne(): Promise<boolean> {
    const { rows: [job] } = await db.query(
      `UPDATE jobs SET locked_until = now() + $1 * interval '1 second' WHERE id = (
         SELECT id FROM jobs WHERE run_at <= now() AND (locked_until IS NULL OR locked_until < now()) ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING *`, [leaseSeconds]);
    if (!job) return false;
    try {
      const again = await handlers[job.kind as JobKind](job.subject_id);
      if (again) await db.query("UPDATE jobs SET run_at = now() + $2 * interval '1 millisecond', locked_until = NULL WHERE id = $1", [job.id, again.retryMs]);
      else await db.query("DELETE FROM jobs WHERE id = $1", [job.id]);
    } catch (error) {
      const message = safeMessage(error);
      console.error(`${job.kind} ${job.subject_id}:`, message);
      const code = error instanceof Permanent ? error.code : job.attempts + 1 >= MAX_ATTEMPTS ? "relay_unavailable" : null;
      const done = code !== null && await giveUp(job.kind, job.subject_id, code).catch(() => false);
      if (done) await db.query("DELETE FROM jobs WHERE id = $1", [job.id]);
      else await db.query("UPDATE jobs SET attempts = attempts + 1, last_error = $2, locked_until = NULL, run_at = now() + $3 * interval '1 second' WHERE id = $1", [job.id, message, Math.min(2 ** job.attempts, 60)]);
    }
    return true;
  }

  const scheduleRefreshes = () => db.query(
    `INSERT INTO jobs (kind, subject_id) SELECT 'refresh_wallet', id FROM wallets
     WHERE status = 'deployed' AND (onchain_checked_at IS NULL OR onchain_checked_at < now() - interval '5 minutes') ON CONFLICT DO NOTHING`);

  let stopping = false;
  let running: Promise<unknown> = Promise.resolve();
  return {
    runOne,
    async start(concurrency = 3) {
      await db.query("INSERT INTO relayers (address) VALUES ($1) ON CONFLICT DO NOTHING", [me]);
      const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const loop = async (step: () => Promise<unknown>, pause: number) => {
        while (!stopping) {
          const busy = await step().catch((e) => { console.error("worker:", safeMessage(e)); return false; });
          if (busy !== true && !stopping) await idle(pause);
        }
      };
      running = Promise.all([...Array.from({ length: concurrency }, () => loop(runOne, 300)), loop(async () => { await scheduleRefreshes(); }, 5_000)]);
    },
    async stop() { stopping = true; await running; },
  };
}
export type Worker = ReturnType<typeof createWorker>;
