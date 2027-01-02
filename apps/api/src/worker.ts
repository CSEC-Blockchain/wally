import { setTimeout as sleep } from "node:timers/promises";
import {
  type Call, type PolicyRules, type RoleKind, type SafeTx, approvalCheckAbi, attachAgentSignature, buildDelegationCheck, compilePolicy, encodeApproval, encodeInstallPolicy, encodeSafeDeployment,
  encodeSafeExecution, erc20Abi, explainRevert, getNetwork, holdsApprovalRole, limitsMatch, linkMatchesLogs, policyMatchesLogs, probeApproval, probeDelegation, readAllowances, readRoles, readSafe,
  readTransfer, revertData, rolesAbi, safeAbi, safeProblems,
} from "@wally/shared";
import {
  type Hex, type LocalAccount, type PublicClient, type TransactionReceipt, TransactionReceiptNotFoundError, isAddressEqual, keccak256, parseEventLogs,
} from "viem";
import { cancelApprovals, expireApprovals, lockWallet } from "./approval-state";
import { approvalHash, termsOf } from "./approvals";
import { safeMessage } from "./chain";
import { type Actor, type Db, type JobKind, type Queryable, address, audit, bytes, hex, newId, transaction } from "./db";
import { type ActionKind, OPEN_REMOVAL, forProbe, installs, parseSafeTx } from "./delegations";
import { recordGas, recordHeartbeat } from "./monitoring";
import { createScanner } from "./scanner";
import { payloadFor } from "./transactions";
import { createSender, removeOldDeliveries } from "./webhooks";

/** The most each kind may use. A failing Safe deployment can burn everything it is given, so that one is never estimated. */
const GAS = { deploy_safe: 500_000n, owner_action: 8_000_000n, delegation_check: 400_000n, transaction: 1_000_000n } as const;
const ESTIMATED: RelayKind[] = ["owner_action", "transaction"];
type RelayKind = keyof typeof GAS;
const MAX_ATTEMPTS = 8;
const SYSTEM: Actor = { type: "system" };
/** Reasons that end a signed approval which was never sent, without anything having failed. */
const VOID = ["nonce_used", "agent_disabled", "access_ending"];

type Deps = { db: Db; chain: PublicClient; chainId: number; relayer: LocalAccount; leaseSeconds?: number; confirmations?: number; webhooks?: Omit<Parameters<typeof createSender>[0], "db"> };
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
  /** Runs with the stored submission, before anything is sent. If it throws, nothing is stored or sent. */
  onSubmitted?: (q: Queryable, hash: Hex) => Promise<unknown>;
  /** Turns the chain's refusal into the code recorded for a failure. */
  explain?: (data: Hex) => string | Promise<string>;
};

export function createWorker({ db, chain, chainId, relayer, leaseSeconds = 60, confirmations = 3, webhooks }: Deps) {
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
    let gas: bigint = GAS[kind];
    try {
      await chain.call({ account: relayer.address, ...call, gas });
      if (ESTIMATED.includes(kind)) {
        // Room for state that changes before it lands, such as a budget window that starts anew.
        const estimate = (await chain.estimateGas({ account: relayer.address, ...call }) * 13n) / 10n + 50_000n;
        if (estimate < gas) gas = estimate;
      }
    } catch (error) {
      const data = revertData(error);
      if (data === undefined) throw error; // no answer from the chain, so try again later
      const { rows: [job] } = await db.query("SELECT attempts FROM jobs WHERE kind = $1 AND subject_id = $2", [kind, subjectId]);
      if (job.attempts >= 2) throw new Permanent(await r.explain?.(data) ?? "simulation_reverted");
      throw new Error("Simulation reverted. The RPC node may be behind, so this is tried three times.");
    }

    const fees = await chain.estimateFeesPerGas();
    const maxFeePerGas = fees.maxFeePerGas * 3n; // room for the price to rise, because there is no fee replacement
    if (await chain.getBalance({ address: relayer.address }) < gas * maxFeePerGas) throw new Error("The relayer needs more test ETH.");
    const chainNonce = await chain.getTransactionCount({ address: relayer.address, blockTag: "pending" });

    const submission = await transaction(db, async (tx) => {
      const { rows: [row] } = await tx.query("SELECT next_nonce FROM relayers WHERE address = $1 FOR UPDATE", [me]);
      const nonce = Math.max(Number(row.next_nonce), chainNonce);
      const raw = await relayer.signTransaction({ chainId, type: "eip1559", ...call, nonce, gas, maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      const { rows: [saved] } = await tx.query(
        `INSERT INTO chain_submissions (id, subject_id, purpose, wallet_id, relayer_address, relayer_nonce, tx_hash, raw_tx)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`, [newId("sub"), subjectId, kind, r.walletId, me, nonce, bytes(keccak256(raw)), bytes(raw)]);
      await tx.query("UPDATE relayers SET next_nonce = $2, updated_at = now() WHERE address = $1", [me, nonce + 1]);
      await r.onSubmitted?.(tx, keccak256(raw));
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
      `SELECT o.*, d.role_number, d.expires_at, d.kind AS role_kind, g.signer_address, p.rules FROM owner_actions o
       JOIN delegations d ON d.id = o.delegation_id JOIN agents g ON g.id = d.agent_id LEFT JOIN policies p ON p.delegation_id = d.id WHERE o.id = $1`, [id]);
    if (!["queued", "submitted"].includes(a.status)) return;
    if (a.kind === "approve_transaction") return approvedCall(id);
    const w = await walletRow(a.wallet_id);
    const safe = address(w.address), owner = address(w.owner_address);
    const kind = a.kind as ActionKind;
    const target = forProbe(w, { ...a, kind: a.role_kind });
    const rules = a.rules as PolicyRules | null;
    /** Everything that may still hold a role on-chain. The owner signed for removing these. */
    const { rows: earlier } = await db.query(
      `SELECT d.id, d.status, d.kind, d.role_number, g.signer_address, p.rules FROM delegations d JOIN agents g ON g.id = d.agent_id LEFT JOIN policies p ON p.delegation_id = d.id
       WHERE d.wallet_id = $1 AND d.id <> $2 AND (d.status = 'active' OR d.failure_code = 'verification_failed') ORDER BY d.status = 'active' DESC, d.created_at DESC`, [w.id, a.delegation_id]);
    const removes = earlier.map((d) => ({ kind: d.kind as RoleKind, agent: address(d.signer_address), roleNumber: d.role_number as number }));
    const word = a.role_kind === "policy" ? "policy" : "delegation";

    const finish = (ok: boolean, code: string | null, data: object = {}) => transaction(db, async (tx) => {
      await lockWallet(tx, w.id);
      const { rowCount } = await tx.query("UPDATE owner_actions SET status = $2, failure_code = $3, updated_at = now() WHERE id = $1 AND status IN ('queued', 'submitted')", [id, ok ? "confirmed" : "failed", code]);
      if (!rowCount) return;
      if (ok && installs(kind)) {
        await tx.query(
          `UPDATE delegations SET status = CASE WHEN status = 'failed' THEN status ELSE 'revoked' END, failure_code = 'replaced', ended_at = coalesce(ended_at, now()), updated_at = now()
           WHERE wallet_id = $1 AND id <> $2 AND (status IN ('active', 'disabled') OR failure_code = 'verification_failed')`, [w.id, a.delegation_id]);
        await tx.query("UPDATE delegations SET status = 'active', activated_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id]);
      } else if (ok) {
        await tx.query("UPDATE delegations SET status = $2, failure_code = NULL, ended_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id, kind === "disable_policy" ? "disabled" : "revoked"]);
      } else if (installs(kind)) {
        await tx.query("UPDATE delegations SET status = 'failed', failure_code = $2, ended_at = now(), updated_at = now() WHERE id = $1", [a.delegation_id, code]);
      }
      // The wallet's nonce has moved, so no approval signed before this can run. The agent has to ask again under the new rules.
      if (ok) await cancelApprovals(tx, { walletId: w.id }, "policy_changed", SYSTEM);
      const event = installs(kind) ? (ok ? `${word}.active` : `${word}.failed`) : kind === "disable_policy" ? (ok ? "policy.disabled" : "policy.disable_failed") : ok ? "delegation.revoked" : "delegation.revocation_failed";
      await audit(tx, { projectId: w.project_id, walletId: w.id, type: event, actor: SYSTEM, data: { ownerActionId: id, delegationId: a.delegation_id, code, ...(word === "policy" ? { version: a.role_number } : {}), ...data } });
    });

    /**
     * The agent paid between the owner's signature and now, so the budget to carry over is out of date and the
     * contract refused the change. Nothing happened on-chain: put it back in front of the owner with fresh numbers.
     */
    const askAgain = async (data: object = {}): Promise<boolean> => {
      if (!rules) return false;
      const signed = parseSafeTx(a.safe_tx) as SafeTx;
      const [state, roles, allowances] = await Promise.all([readSafe(chain, safe), readRoles(chain, w.chain_id, safe), readAllowances(chain, w.chain_id, safe)]);
      if (!state.deployed || state.nonce !== signed.nonce) return false;
      const now = encodeInstallPolicy({
        chainId: w.chain_id, safe, agent: target.agent, version: a.role_number, policy: compilePolicy(w.chain_id, rules), allowances, removes, rolesDeployed: roles.deployed, moduleEnabled: state.modules.length > 0,
      }, state.nonce);
      if (now.data === signed.data) return false; // the budgets are not what stopped it
      await transaction(db, async (tx) => {
        const { rowCount } = await tx.query(
          `UPDATE owner_actions SET status = 'awaiting_signature', failure_code = 'budget_changed', safe_tx = NULL, safe_tx_hash = NULL, safe_nonce = NULL, signature = NULL, updated_at = now()
           WHERE id = $1 AND status IN ('queued', 'submitted')`, [id]);
        if (!rowCount) return;
        await tx.query("UPDATE delegations SET status = 'awaiting_signature', updated_at = now() WHERE id = $1 AND status = 'submitted'", [a.delegation_id]);
        await audit(tx, { projectId: w.project_id, walletId: w.id, type: "policy.budget_changed", actor: SYSTEM, data: { ownerActionId: id, version: a.role_number, ...data } });
      });
      return true;
    };

    /** A successful receipt is not proof. Read back every property the owner was promised. */
    const settle = async (receipt: TransactionReceipt) => {
      const at = { blockNumber: receipt.blockNumber };
      const data = { txHash: receipt.transactionHash };
      const now = await probeDelegation(chain, target, at);
      if (!installs(kind)) {
        const gone = !now.authorized && ["no_membership", "module_disabled"].includes(now.reason) && !(await holdsApprovalRole(chain, target, at));
        return finish(gone, gone ? null : receipt.status === "reverted" ? "transaction_reverted" : "verification_failed", data);
      }
      if (receipt.status === "reverted") {
        if (!now.authorized && await askAgain(data)) return;
        return finish(false, now.authorized ? "verification_failed" : "transaction_reverted", data);
      }
      const [state, roles, allowances, old] = await Promise.all([
        readSafe(chain, safe, at), readRoles(chain, w.chain_id, safe, at), readAllowances(chain, w.chain_id, safe, at),
        Promise.all(earlier.map(async (d) => (await probeDelegation(chain, forProbe(w, d), at)).authorized || holdsApprovalRole(chain, forProbe(w, d), at))),
      ]);
      const policy = rules && compilePolicy(w.chain_id, rules);
      const ok = now.authorized && !old.some(Boolean) && roles.controlledBySafe && state.deployed && state.modules.length === 1
        && safeProblems(w.chain_id, safe, owner, state).length === 0
        && (policy ? limitsMatch(policy, allowances) && policyMatchesLogs(receipt.logs, { ...target, version: a.role_number, policy, removes })
          : linkMatchesLogs(receipt.logs, { ...target, expiresAt: Math.floor(a.expires_at.getTime() / 1000) }));
      return finish(ok, ok ? null : "verification_failed", data);
    };

    return relay("owner_action", id, {
      walletId: w.id, projectId: w.project_id, settle,
      call: () => encodeSafeExecution(safe, parseSafeTx(a.safe_tx) as SafeTx, hex(a.signature)),
      onSubmitted: (tx) => tx.query("UPDATE owner_actions SET status = 'submitted', updated_at = now() WHERE id = $1 AND status = 'queued'", [id]),
      fail: async (code) => {
        // The owner may have submitted the same transaction themselves, so look before calling it a failure.
        const now = await probeDelegation(chain, target);
        if (!installs(kind)) {
          const gone = !now.authorized && now.reason === "no_membership" && !(await holdsApprovalRole(chain, target));
          return finish(gone, gone ? null : code);
        }
        if (!now.authorized && await askAgain()) return;
        return finish(false, now.authorized ? "verification_failed" : code);
      },
    });
  }

  /**
   * Sends one call that the owner signed. The signature is what the chain checks. This code decides only whether to
   * send it, and never treats what the database says as permission.
   */
  async function approvedCall(actionId: string): Promise<Again> {
    const { rows: [a] } = await db.query(
      `SELECT ap.*, o.safe_nonce, o.signature, t.token, t.amount, d.role_number AS version, d.status AS delegation_status, g.signer_address, g.status AS agent_status,
         EXISTS (SELECT FROM owner_actions r WHERE r.delegation_id = d.id AND ${OPEN_REMOVAL.replaceAll("o.", "r.")}) AS ending
       FROM owner_actions o JOIN approvals ap ON ap.id = o.approval_id JOIN transactions t ON t.id = ap.transaction_id
       JOIN delegations d ON d.id = ap.delegation_id JOIN agents g ON g.id = ap.agent_id WHERE o.id = $1`, [actionId]);
    const w = await walletRow(a.wallet_id);
    const safe = address(w.address), nonce = BigInt(a.safe_nonce);
    const terms = termsOf(w, a, a.signed_until);
    const hash = approvalHash(terms, nonce);

    /** `code` is null once the chain shows that the call ran. */
    const finish = (code: string | null, txHash?: Hex) => transaction(db, async (tx) => {
      await lockWallet(tx, w.id);
      const { rows: [now] } = await tx.query("SELECT status, tx_hash FROM approvals WHERE id = $1 FOR UPDATE", [a.id]);
      if (!["APPROVED", "EXECUTING"].includes(now.status)) return;
      // The scanner may have seen it run, sent by someone else.
      const ran = code === null || (now.tx_hash !== null && code !== "verification_failed");
      const status = ran ? "EXECUTED" : now.status === "EXECUTING" ? "FAILED" : code === "approval_expired" ? "EXPIRED" : VOID.includes(code!) ? "CANCELLED" : "FAILED";
      const failure = ran ? null : code;
      await tx.query("UPDATE approvals SET status = $2, failure_code = $3, tx_hash = coalesce(tx_hash, $4), settled_at = now(), updated_at = now() WHERE id = $1", [a.id, status, failure, ran && txHash ? bytes(txHash) : null]);
      await tx.query("UPDATE owner_actions SET status = $2, failure_code = $3, signature = NULL, updated_at = now() WHERE id = $1 AND status IN ('queued', 'submitted')", [actionId, ran ? "confirmed" : "failed", failure]);
      await audit(tx, { projectId: w.project_id, walletId: w.id, type: `approval.${status.toLowerCase()}`, actor: SYSTEM, data: { approvalId: a.id, transactionId: a.transaction_id, code: failure, txHash } });
    });
    /** The Safe hides why a call inside it failed, so ask each part on its own. */
    const why = async (at: { blockNumber?: bigint } = {}) => {
      const [state, block] = await Promise.all([readSafe(chain, safe, at), chain.getBlock(at)]);
      if (!state.deployed || state.nonce !== nonce) return "nonce_used";
      if (Number(block.timestamp) >= terms.deadline) return "approval_expired";
      const answer = await probeApproval(chain, terms, at);
      return answer === "allowed" || answer === "unknown_revert" ? "transaction_reverted" : answer;
    };

    return relay("owner_action", actionId, {
      walletId: w.id, projectId: w.project_id, fail: finish, explain: () => why(),
      call: async () => {
        if (a.agent_status !== "active") throw new Permanent("agent_disabled");
        if (a.delegation_status !== "active" || a.ending) throw new Permanent("access_ending");
        // The stored request must still be the one the owner signed.
        if (hash !== hex(a.safe_tx_hash)) throw new Permanent("approval_mismatch");
        const problem = await why();
        if (problem === "nonce_used" || problem === "approval_expired") throw new Permanent(problem);
        return encodeSafeExecution(safe, encodeApproval(terms, nonce), hex(a.signature));
      },
      onSubmitted: async (tx, txHash) => {
        const moved = await tx.query("UPDATE approvals SET status = 'EXECUTING', updated_at = now() WHERE id = $1 AND status IN ('APPROVED', 'EXECUTING')", [a.id]);
        const action = await tx.query("UPDATE owner_actions SET status = 'submitted', updated_at = now() WHERE id = $1 AND status IN ('queued', 'submitted')", [actionId]);
        if (!moved.rowCount || !action.rowCount) throw new Error("The approval was cancelled before it was sent.");
        await audit(tx, { projectId: w.project_id, walletId: w.id, type: "approval.execution_attempted", actor: SYSTEM, data: { approvalId: a.id, transactionId: a.transaction_id, safeTxHash: hash, txHash } });
      },
      settle: async (receipt) => {
        const at = { blockNumber: receipt.blockNumber };
        if (receipt.status === "reverted") return finish(await why(at), receipt.transactionHash);
        const from = (where: Hex) => receipt.logs.filter((l) => isAddressEqual(l.address, where));
        const { contracts, tokens } = getNetwork(w.chain_id);
        const executed = parseEventLogs({ abi: safeAbi, eventName: "ExecutionSuccess", logs: from(safe) }).some((e) => e.args.txHash === hash);
        const used = parseEventLogs({ abi: approvalCheckAbi, eventName: "ApprovalUsed", logs: from(contracts.approvalCheck.address) }).some((e) => isAddressEqual(e.args.wallet, safe) && e.args.request === terms.request);
        const transfer = readTransfer(w.chain_id, terms.call);
        const paid = !transfer || parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: from(tokens[transfer.token].address) })
          .some((e) => isAddressEqual(e.args.from, safe) && isAddressEqual(e.args.to, transfer.to) && e.args.value === transfer.amount);
        return finish(executed && used && paid ? null : "verification_failed", receipt.transactionHash);
      },
    });
  }

  /** Relays a payment or contract call the agent signed. The Roles contract applies the policy when it runs. */
  async function agentTransaction(id: string): Promise<Again> {
    const { rows: [t] } = await db.query(
      `SELECT t.*, d.role_number, g.signer_address, g.status AS agent_status, d.status AS delegation_status,
         EXISTS (SELECT FROM owner_actions o WHERE o.delegation_id = d.id AND ${OPEN_REMOVAL}) AS ending
       FROM transactions t JOIN delegations d ON d.id = t.delegation_id JOIN agents g ON g.id = d.agent_id WHERE t.id = $1`, [id]);
    if (!["queued", "submitted"].includes(t.status)) return;
    const w = await walletRow(t.wallet_id);
    const safe = address(w.address), signer = address(t.signer_address);
    const payload = payloadFor(w.chain_id, safe, t.role_number, id, t.request);

    const finish = (code: string | null, data: { txHash?: Hex; blockNumber?: bigint } = {}) => transaction(db, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE transactions SET status = $2, failure_code = $3, tx_hash = coalesce(tx_hash, $4), block_number = coalesce(block_number, $5), settled_at = now(), updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'submitted')`, [id, code ? "failed" : "confirmed", code, data.txHash ? bytes(data.txHash) : null, data.blockNumber?.toString() ?? null]);
      if (rowCount) await audit(tx, { projectId: w.project_id, walletId: w.id, type: code ? "transaction.failed" : "transaction.confirmed", actor: SYSTEM, data: { transactionId: id, code, txHash: data.txHash } });
    });
    /** Roles remembers each payload it has run, and only if it succeeded. */
    const ran = (at: { blockNumber?: bigint } = {}) => chain.readContract({ address: payload.roles, abi: rolesAbi, functionName: "consumed", args: [signer, payload.hash], ...at });
    const call = () => attachAgentSignature(payload.roles, payload.data, payload.salt, hex(t.signature));

    return relay("transaction", id, {
      walletId: w.id, projectId: w.project_id, explain: explainRevert,
      // The agent may have submitted the same signature itself.
      alreadyDone: async () => { if (!(await ran())) return false; await finish(null); return true; },
      call: () => {
        if (t.agent_status !== "active") throw new Permanent("agent_disabled");
        if (t.delegation_status !== "active" || t.ending) throw new Permanent("access_ending");
        return call();
      },
      onSubmitted: async (tx, txHash) => {
        const { rowCount } = await tx.query("UPDATE transactions SET status = 'submitted', updated_at = now() WHERE id = $1 AND status = 'queued'", [id]);
        if (rowCount) await audit(tx, { projectId: w.project_id, walletId: w.id, type: "transaction.submitted", actor: SYSTEM, data: { transactionId: id, txHash } });
      },
      settle: async (receipt) => {
        const at = { txHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
        if (receipt.status === "success") {
          const hashes = parseEventLogs({ abi: rolesAbi, eventName: "HashExecuted", logs: receipt.logs.filter((l) => isAddressEqual(l.address, payload.roles)) });
          const paid = t.token === null || parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter((l) => isAddressEqual(l.address, getNetwork(w.chain_id).tokens[t.token as "USDC"].address)) })
            .some((e) => isAddressEqual(e.args.from, safe) && e.args.to.toLowerCase() === t.request.to.toLowerCase() && e.args.value === BigInt(t.amount));
          return finish(hashes.some((e) => e.args.hash === payload.hash) && paid ? null : "verification_failed", at);
        }
        if (await ran({ blockNumber: receipt.blockNumber })) return finish(null);
        // A receipt does not say why. Asking the same question at that block does.
        const why = await chain.call({ account: relayer.address, ...call(), blockNumber: receipt.blockNumber }).then(() => "transaction_reverted", (e) => { const data = revertData(e); return data ? explainRevert(data) : "transaction_reverted"; });
        return finish(why === "unknown_revert" ? "transaction_reverted" : why, at);
      },
      fail: async (code) => finish(await ran() ? null : code),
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
      `SELECT d.id, d.kind, d.status, d.role_number, d.failure_code, g.signer_address, p.rules FROM delegations d JOIN agents g ON g.id = d.agent_id LEFT JOIN policies p ON p.delegation_id = d.id
       WHERE d.wallet_id = $1 AND (d.status = 'active' OR (d.status = 'failed' AND d.created_at = (SELECT max(created_at) FROM delegations WHERE wallet_id = $1)))
       AND NOT EXISTS (SELECT FROM owner_actions o WHERE o.wallet_id = $1 AND o.kind <> 'approve_transaction' AND o.status IN ('queued', 'submitted'))`, [id]);
    const probes = await Promise.all(rows.map((d) => probeDelegation(chain, forProbe(w, d), at)));
    await transaction(db, async (tx) => {
      const changed = await tx.query("UPDATE wallets SET onchain_problem = $2, onchain_checked_at = now() WHERE id = $1 AND onchain_problem IS DISTINCT FROM $2", [id, problem]);
      if (changed.rowCount) await audit(tx, { projectId: w.project_id, walletId: id, type: problem ? "wallet.onchain_problem" : "wallet.onchain_problem_cleared", actor: SYSTEM, data: { problem } });
      else await tx.query("UPDATE wallets SET onchain_checked_at = now() WHERE id = $1", [id]);
      for (const [i, d] of rows.entries()) {
        const p = probes[i]!;
        const removed = d.status === "active" && !p.authorized && p.reason === "no_membership";
        const appeared = d.status === "failed" && p.authorized && d.failure_code !== "verification_failed";
        if (removed) await tx.query("UPDATE delegations SET status = 'revoked', failure_code = 'revoked_outside_wally', ended_at = now(), onchain_checked_at = now(), updated_at = now() WHERE id = $1 AND status = 'active'", [d.id]);
        if (removed) await cancelApprovals(tx, { walletId: id }, "access_ending", SYSTEM);
        else if (appeared) await tx.query("UPDATE delegations SET failure_code = 'verification_failed', updated_at = now() WHERE id = $1 AND status = 'failed'", [d.id]);
        else await tx.query("UPDATE delegations SET onchain_checked_at = now() WHERE id = $1", [d.id]);
        if (removed || appeared) await audit(tx, { projectId: w.project_id, walletId: id, type: removed ? "delegation.revoked" : "delegation.unexpected_access", actor: SYSTEM, data: { delegationId: d.id, code: removed ? "revoked_outside_wally" : "verification_failed" } });
      }
    });
  }

  const handlers: Record<JobKind, (id: string) => Promise<Again>> = { deploy_safe: deploySafe, owner_action: ownerAction, delegation_check: delegationCheck, refresh_wallet: refreshWallet, transaction: agentTransaction };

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

  const scan = createScanner({ db, chain, chainId, confirmations });
  const expireUnsigned = () => transaction(db, async (tx) => {
    const { rows } = await tx.query(
      `UPDATE transactions t SET status = 'expired', settled_at = now(), updated_at = now() FROM wallets w WHERE w.id = t.wallet_id AND t.status = 'awaiting_signature' AND t.sign_by <= now() RETURNING t.id, t.wallet_id, w.project_id`);
    for (const r of rows) await audit(tx, { projectId: r.project_id, walletId: r.wallet_id, type: "transaction.expired", actor: SYSTEM, data: { transactionId: r.id } });
  });
  const expireOverdue = () => transaction(db, (tx) => expireApprovals(tx));
  const scheduleRefreshes = () => db.query(
    `INSERT INTO jobs (kind, subject_id) SELECT 'refresh_wallet', id FROM wallets
     WHERE status = 'deployed' AND (onchain_checked_at IS NULL OR onchain_checked_at < now() - interval '5 minutes') ON CONFLICT DO NOTHING`);

  const deliverOne = webhooks && createSender({ db, ...webhooks });
  const heartbeat = () => recordHeartbeat(db, chainId);
  const checkGas = async () => recordGas(db, chainId, await chain.getBalance({ address: relayer.address }));

  let stopping = false;
  const stopped = new AbortController();
  let running: Promise<unknown> = Promise.resolve();
  return {
    runOne, scan, expireOverdue, expireUnsigned, heartbeat, checkGas, deliverOne,
    async start(concurrency = 3) {
      await db.query("INSERT INTO relayers (address) VALUES ($1) ON CONFLICT DO NOTHING", [me]);
      await heartbeat();
      const idle = (ms: number) => sleep(ms, undefined, { signal: stopped.signal }).catch(() => {}); // stopping must not wait for the longest pause
      const loop = async (step: () => Promise<unknown>, pause: number) => {
        while (!stopping) {
          const busy = await step().catch((e) => { console.error("worker:", safeMessage(e)); return false; });
          if (busy !== true && !stopping) await idle(pause);
        }
      };
      running = Promise.all([...Array.from({ length: concurrency }, () => loop(runOne, 300)), loop(async () => { await scheduleRefreshes(); await expireUnsigned(); await expireOverdue(); }, 5_000), loop(scan, 4_000),
        loop(heartbeat, 10_000), loop(checkGas, 60_000), ...(deliverOne ? [...Array.from({ length: 3 }, () => loop(deliverOne, 1_000)), loop(() => removeOldDeliveries(db), 3_600_000)] : [])]);
    },
    async stop() { stopping = true; stopped.abort(); await running; },
  };
}
export type Worker = ReturnType<typeof createWorker>;
