import { erc20Abi, findToken, getNetwork, permissionEvents, rolesAbi, safeAbi } from "@wally/shared";
import { type Hex, type Log, type PublicClient, decodeFunctionData, formatUnits, isAddressEqual, parseEventLogs, size } from "viem";
import { type Db, type Queryable, address, audit, bytes, enqueue, newId, transaction } from "./db";
import type { WalletRow } from "./wallets";

/** Public nodes answer for at most 200 blocks at a time. */
const RANGE = 200n;
/** Read again on every pass, because a node can answer before it has indexed its newest blocks. Recording is idempotent. */
const OVERLAP = 20n;

function readTransfer(data: Hex) {
  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    return functionName === "transfer" ? { to: args[0], amount: args[1] } : null;
  } catch { return null; }
}

/**
 * Finds what happened without Wally: payments an agent made by calling the contracts itself, and changes to a wallet's rules.
 * It keeps the history and the explanations right. The limits do not depend on it.
 */
export function createScanner({ db, chain, chainId, confirmations }: { db: Db; chain: PublicClient; chainId: number; confirmations: number }) {
  const { tokens } = getNetwork(chainId);

  /** Reads one range. Returns true when there is more to read. */
  return async function scan(): Promise<boolean> {
    const latest = await chain.getBlockNumber({ cacheTime: 0 }) - BigInt(confirmations);
    await db.query("INSERT INTO chain_cursors (chain_id, next_block) VALUES ($1, $2) ON CONFLICT DO NOTHING", [chainId, (latest + 1n).toString()]);
    return transaction(db, async (tx) => {
      // Holding the row makes any other worker skip this pass.
      const { rows: [cursor] } = await tx.query("SELECT next_block FROM chain_cursors WHERE chain_id = $1 FOR UPDATE SKIP LOCKED", [chainId]);
      if (!cursor || BigInt(cursor.next_block) > latest) return false;
      const from = BigInt(cursor.next_block) > OVERLAP ? BigInt(cursor.next_block) - OVERLAP : 0n;
      const to = from + RANGE - 1n < latest ? from + RANGE - 1n : latest;
      const { rows: wallets } = await tx.query("SELECT * FROM wallets WHERE chain_id = $1 AND status = 'deployed'", [chainId]);
      const logs = wallets.length === 0 ? [] : await chain.getLogs({ address: wallets.flatMap((w) => [address(w.address), address(w.roles_address)]), fromBlock: from, toBlock: to });

      const byTransaction = new Map<Hex, Log[]>();
      for (const log of logs) byTransaction.set(log.transactionHash!, [...(byTransaction.get(log.transactionHash!) ?? []), log]);
      for (const [hash, own] of byTransaction) for (const w of wallets) {
        const [safe, roles] = [address(w.address), address(w.roles_address)];
        const mine = own.filter((l) => isAddressEqual(l.address, safe) || isAddressEqual(l.address, roles));
        if (mine.length) { await recordCalls(tx, w, hash, mine); await recordRuleChanges(tx, w, hash, mine); }
      }
      await tx.query("UPDATE chain_cursors SET next_block = $2, updated_at = now() WHERE chain_id = $1", [chainId, (to + 1n).toString()]);
      return to < latest;
    });
  };

  async function recordCalls(tx: Queryable, w: WalletRow, hash: Hex, logs: Log[]) {
    const [safe, roles] = [address(w.address), address(w.roles_address)];
    const signed = parseEventLogs({ abi: rolesAbi, eventName: "HashExecuted", logs: logs.filter((l) => isAddressEqual(l.address, roles)) });
    let after = -1;
    for (const e of parseEventLogs({ abi: safeAbi, eventName: "SafeModuleTransaction", logs: logs.filter((l) => isAddressEqual(l.address, safe)) })) {
      // Roles announces a signed payload just before the Safe runs it. An agent calling directly announces none.
      const payload = signed.findLast((h) => h.logIndex < e.logIndex && h.logIndex > after)?.args.hash;
      after = e.logIndex;
      if (!isAddressEqual(e.args.module, roles)) continue;
      const where = [bytes(hash), e.logIndex, e.blockNumber.toString()];
      if (payload) {
        if ((await tx.query("SELECT FROM delegation_checks WHERE payload_hash = $1", [bytes(payload)])).rowCount) continue;
        const { rows: [known] } = await tx.query("SELECT id, status FROM transactions WHERE payload_hash = $1 FOR UPDATE", [bytes(payload)]);
        if (known) {
          await tx.query("UPDATE transactions SET tx_hash = $2, log_index = $3, block_number = $4 WHERE id = $1 AND log_index IS NULL", [known.id, ...where]);
          // While the worker still has it, the worker records the result. Otherwise it landed after we had stopped waiting.
          if (["awaiting_signature", "expired", "failed"].includes(known.status)) {
            await tx.query("UPDATE transactions SET status = 'confirmed', failure_code = NULL, settled_at = now(), updated_at = now() WHERE id = $1", [known.id]);
            await audit(tx, { projectId: w.project_id, walletId: w.id, type: "transaction.confirmed", actor: { type: "system" }, data: { transactionId: known.id, txHash: hash, note: "submitted outside Wally" } });
          }
          continue;
        }
      }
      await recordDirect(tx, w, hash, e.args, where);
    }
  }

  async function recordDirect(tx: Queryable, w: WalletRow, hash: Hex, call: { to: Hex; data: Hex }, where: unknown[]) {
    const symbol = findToken(chainId, call.to);
    const transfer = symbol && readTransfer(call.data);
    const request = transfer ? { type: "transfer", token: symbol, to: transfer.to, amount: formatUnits(transfer.amount, tokens[symbol].decimals) }
      : { type: "call", to: call.to, data: size(call.data) <= 4096 ? call.data : call.data.slice(0, 10) };
    const { rows: [d] } = await tx.query("SELECT id, agent_id FROM delegations WHERE wallet_id = $1 AND activated_at IS NOT NULL ORDER BY activated_at DESC LIMIT 1", [w.id]);
    const id = newId("txn");
    const { rowCount } = await tx.query(
      `INSERT INTO transactions (id, wallet_id, delegation_id, agent_id, source, request, token, amount, status, tx_hash, log_index, block_number, settled_at)
       VALUES ($1, $2, $3, $4, 'direct', $5, $6, $7, 'confirmed', $8, $9, $10, now()) ON CONFLICT (tx_hash, log_index) DO NOTHING`,
      [id, w.id, d?.id ?? null, d?.agent_id ?? null, request, transfer ? symbol : null, transfer ? transfer.amount.toString() : null, ...where]);
    if (rowCount) await audit(tx, { projectId: w.project_id, walletId: w.id, type: "transaction.direct", actor: { type: "system" }, data: { transactionId: id, txHash: hash } });
  }

  async function recordRuleChanges(tx: Queryable, w: WalletRow, hash: Hex, logs: Log[]) {
    const changes = permissionEvents(chainId, address(w.address), logs);
    if (!changes.length) return;
    // Ours if we sent it, or if the owner sent the exact transaction we prepared.
    const executed = parseEventLogs({ abi: safeAbi, eventName: "ExecutionSuccess", logs: logs.filter((l) => isAddressEqual(l.address, address(w.address))) }).map((e) => bytes(e.args.txHash));
    const ours = await tx.query("SELECT WHERE EXISTS (SELECT FROM chain_submissions WHERE tx_hash = $1) OR EXISTS (SELECT FROM owner_actions WHERE safe_tx_hash = ANY($2::bytea[]))", [bytes(hash), executed]);
    const seen = await tx.query("SELECT FROM audit_events WHERE wallet_id = $1 AND type = 'wallet.rules_changed_outside' AND data->>'txHash' = $2", [w.id, hash]);
    if (ours.rowCount || seen.rowCount) return;
    await tx.query("UPDATE delegations SET rules_changed_at = now(), updated_at = now() WHERE wallet_id = $1 AND status = 'active'", [w.id]);
    await audit(tx, { projectId: w.project_id, walletId: w.id, type: "wallet.rules_changed_outside", actor: { type: "system" }, data: { txHash: hash, changes: [...new Set(changes.map((e) => e.eventName))] } });
    await enqueue(tx, "refresh_wallet", w.id);
  }
}
