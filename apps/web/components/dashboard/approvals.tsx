"use client";

import {
  APPROVAL_SECONDS, type CompiledPolicy, type SafeTx, type SafeTxDescription, accrue, approvalKey, budgetKeys, compilePolicy, describeSafeTx, getNetwork, readAllowances, readSafe, readTransfer, safeTypedData,
} from "@wally/shared";
import { useEffect, useState } from "react";
import { type Hex, type PublicClient, decodeFunctionData, formatUnits, hashTypedData, isAddressEqual, parseAbi, toFunctionSelector } from "viem";
import { type Approval, type Policy, type Prepared, type User, type Wallet, api, parseSafeTx } from "@/lib/api";
import { type BrowserWallet, chain, clientFor, connect, explain } from "@/lib/browser-wallet";
import { AppPicker } from "./dashboard";
import { AddressLine, Button, ExplorerLink, Message, Pill, useAction, when } from "./parts";
import { periods, whyFailed } from "./policy-view";
import styles from "./dashboard.module.css";

type ApprovalDescription = Extract<SafeTxDescription, { kind: "approval" }>;
type Left = { period: string; token: string; now: string; after: string; limit: string }[];
type Review = { tx: SafeTx; hash: Hex; description: ApprovalDescription; left: Left };
type Shared = { wallet: Wallet; user: User; policies: Policy[]; app: BrowserWallet | null; apps: BrowserWallet[]; onChoose: (wallet: BrowserWallet) => void; onChanged: () => Promise<void> };

const seconds = (value: number) => when(new Date(value * 1000).toISOString());

/** What each limit has left now and would have afterwards, from this browser's own read of the chain. */
async function readLeft(wallet: Wallet, policy: CompiledPolicy, transfer: ApprovalDescription["transfer"]): Promise<Left> {
  if (!transfer) return [];
  const client = chain as PublicClient;
  const [allowances, block] = await Promise.all([readAllowances(client, wallet.chainId, wallet.address), client.getBlock()]);
  const show = (units: bigint) => formatUnits(units, getNetwork(wallet.chainId).tokens[transfer.token].decimals);
  // An approved payment does not use up what the agent may pay without asking.
  return budgetKeys(policy).filter((b) => b.token === transfer.token && b.window !== "alone").map((b) => {
    const a = allowances[b.key];
    const { balance } = a ? accrue(a, Number(block.timestamp)) : { balance: 0n };
    return { period: periods[b.window], token: b.token, now: show(balance), after: balance >= transfer.amount ? show(balance - transfer.amount) : "not enough", limit: show(b.limit) };
  });
}

/**
 * Gets the transaction and reads it from its own bytes. Throws if it is not exactly the request on screen, so that a
 * wrong answer from the API can never end in a signature.
 */
async function prepare(approval: Approval, policy: Policy, wallet: Wallet, owner: User["address"]): Promise<Review> {
  const tx = parseSafeTx((await api<Prepared>("POST", `/approvals/${approval.id}/prepare`)).safeTx);
  const client = chain as PublicClient;
  const [state, block] = await Promise.all([readSafe(client, wallet.address), client.getBlock()]);
  const d = describeSafeTx(tx, { chainId: wallet.chainId, safe: wallet.address, owner, allowances: {} });
  if (d.kind !== "approval" || d.request !== approvalKey(approval.id) || d.version !== approval.policyVersion || !isAddressEqual(d.agent, approval.agentAddress)
    || !isAddressEqual(d.call.to, approval.call.to) || d.call.data !== approval.call.data || d.deadline * 1000 > Date.parse(approval.expiresAt)
    || d.deadline > Number(block.timestamp) + APPROVAL_SECONDS + 60) {
    throw new Error("This transaction does not match the request you are looking at. Do not sign it.");
  }
  if (!state.deployed || state.nonce !== tx.nonce) throw new Error("The wallet changed while this was being prepared. Try again in a moment.");
  return { tx, hash: hashTypedData(safeTypedData(wallet.chainId, wallet.address, tx)), description: d, left: await readLeft(wallet, compilePolicy(wallet.chainId, policy.rules), d.transfer) };
}

/** The method and its values, if the policy names a method that fits the bytes. The raw bytes are always shown as well. */
function readCall(call: Approval["call"], policy: Policy | undefined) {
  const contract = policy?.rules.contracts.find((c) => isAddressEqual(c.address, call.to));
  const method = contract?.methods.find((m) => toFunctionSelector(m) === call.data.slice(0, 10).toLowerCase());
  if (!method) return { label: contract?.label, method: null, args: null };
  try {
    const { args } = decodeFunctionData({ abi: parseAbi([`function ${method}`] as unknown as readonly ["function a()"]), data: call.data });
    return { label: contract?.label, method, args: ((args ?? []) as readonly unknown[]).map((a) => JSON.stringify(a, (_, v) => (typeof v === "bigint" ? v.toString() : v))) };
  } catch { return { label: contract?.label, method, args: null }; }
}

/** Every detail of the request, in full. The amount and addresses come from the call itself, not from its description. */
function Details({ approval, wallet, policy }: { approval: Approval; wallet: Wallet; policy: Policy | undefined }) {
  const transfer = readTransfer(wallet.chainId, approval.call);
  const call = transfer ? null : readCall(approval.call, policy);
  const to = transfer && policy?.rules.recipients.find((r) => isAddressEqual(r.address, transfer.to))?.label;
  return (
    <>
      <p className={`${styles.figure} num`}>{transfer ? <>{formatUnits(transfer.amount, getNetwork(wallet.chainId).tokens[transfer.token].decimals)} {transfer.token}</> : "Contract call"}</p>
      <dl className={styles.facts}>
        {transfer ? (
          <>
            <div><dt>Pay to</dt><dd>{to ? <strong>{to}</strong> : <Pill tone="amber">Not named in your policy</Pill>}<AddressLine address={transfer.to} label="recipient" /></dd></div>
          </>
        ) : (
          <>
            <div><dt>Contract</dt><dd>{call!.label && <strong>{call!.label}</strong>}<AddressLine address={approval.call.to} label="contract" /></dd></div>
            <div><dt>Method</dt><dd><code className={styles.wrapCode}>{call!.method ?? approval.call.data.slice(0, 10)}</code></dd></div>
            <div><dt>Values</dt><dd>{call!.args === null ? "Could not be read. Check the data below." : call!.args.length === 0 ? "None" : (
              <ol className={styles.steps}>{call!.args.map((a, i) => <li key={i}><code className={styles.wrapCode}>{a}</code></li>)}</ol>
            )}</dd></div>
            <div><dt>ETH sent</dt><dd>None</dd></div>
          </>
        )}
        <div><dt>Asked by</dt><dd><strong>{approval.agentName}</strong><AddressLine address={approval.agentAddress} label="agent" /></dd></div>
        <div><dt>Why you decide</dt><dd><ul className={styles.plainList}>{approval.decision.reasons.map((r) => <li key={r.code}>{r.message}</li>)}</ul></dd></div>
        <div><dt>Policy</dt><dd>Version {approval.policyVersion}</dd></div>
        <div><dt>Asked</dt><dd>{when(approval.createdAt)}</dd></div>
        <div><dt>Waits until</dt><dd>{when(approval.expiresAt)}</dd></div>
      </dl>
      {approval.reason && (
        <figure className={styles.claim}>
          <figcaption>The agent&apos;s own words. Wally has not checked them.</figcaption>
          <blockquote>{approval.reason}</blockquote>
        </figure>
      )}
      <details className={styles.more}><summary>Raw data</summary><p><code className={styles.wrapCode}>{approval.call.data}</code></p></details>
    </>
  );
}

function ReviewApproval({ approval, policy, wallet, user, app, apps, onChoose, onChanged, onClose }: Omit<Shared, "policies"> & { approval: Approval; policy: Policy; onClose: () => void }) {
  const { run, busy, message } = useAction();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    prepare(approval, policy, wallet, user.address).then((r) => { if (!stale) { setReview(r); setError(""); } }, (e) => { if (!stale) setError(explain(e)); });
    return () => { stale = true; };
    // Prepared once per request and attempt. Polling must not swap the transaction under the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.id, attempt]);

  const sign = (wallets: BrowserWallet, { tx, hash }: Review) => run(async () => {
    const account = await connect(wallets);
    if (!isAddressEqual(account, user.address)) throw new Error("Your wallet app is using a different account. Switch to the one that owns this wallet.");
    const signature = await clientFor(wallets).signTypedData({ account, ...safeTypedData(wallet.chainId, wallet.address, tx) });
    try {
      await api("POST", `/approvals/${approval.id}/approve`, { safeTxHash: hash, signature });
    } catch (e) { setReview(null); setAttempt((n) => n + 1); throw e; }
    await onChanged();
  });

  return (
    <div className={styles.review}>
      <h3>Check before you sign</h3>
      {!review && !error && <p className={styles.muted} role="status">Preparing the transaction…</p>}
      {review && (
        <>
          {review.left.length > 0 && (
            <>
              <p className={styles.muted}>Your limits, read from Base Sepolia by your browser. Payments still on their way are not counted.</p>
              <dl className={styles.facts}>
                {review.left.map((l) => <div key={l.period}><dt>Left {l.period}</dt><dd className="num">{l.now} of {l.limit} {l.token} now, <strong>{l.after === "not enough" ? "which is not enough" : `${l.after} ${l.token} afterwards`}</strong></dd></div>)}
              </dl>
            </>
          )}
          <p className={styles.muted}>Your signature allows exactly this:</p>
          <ol className={styles.steps}>{review.description.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          <dl className={styles.facts}>
            <div><dt>Works until</dt><dd>{seconds(review.description.deadline)}, once</dd></div>
            <div><dt>Safe transaction hash</dt><dd><code className={styles.wrapCode}>{review.hash}</code></dd></div>
          </dl>
          <p className={styles.muted}>If your wallet app or hardware wallet shows a Safe transaction hash, it must be this one.</p>
          {app ? <Button disabled={busy} onClick={() => sign(app, review)}>{busy ? "Continue in your wallet app…" : `Approve and sign with ${app.info.name}`}</Button> : <AppPicker apps={apps} onPick={onChoose} />}
        </>
      )}
      {error && <Button onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Try again</Button>}
      <Button quiet disabled={busy} onClick={onClose}>Not now</Button>
      <Message text={message || error} />
    </div>
  );
}

function Pending({ approval, ...shared }: Shared & { approval: Approval }) {
  const { run, busy, message } = useAction();
  const [reviewing, setReviewing] = useState(false);
  const policy = shared.policies.find((p) => p.version === approval.policyVersion);
  return (
    <li>
      <Details approval={approval} wallet={shared.wallet} policy={policy} />
      {reviewing && policy ? <ReviewApproval {...shared} approval={approval} policy={policy} onClose={() => setReviewing(false)} /> : (
        <div className={styles.actions}>
          <Button disabled={busy || !policy} onClick={() => setReviewing(true)}>Review and approve</Button>
          <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/approvals/${approval.id}/reject`, {}); await shared.onChanged(); })}>Reject</Button>
        </div>
      )}
      <Message text={message} />
    </li>
  );
}

const states: Record<Approval["status"], [string, string]> = {
  PENDING: ["Waiting for you", "amber"], APPROVED: ["Approved, sending", "blue"], EXECUTING: ["Sending", "blue"], EXECUTED: ["Done", "green"],
  REJECTED: ["Rejected by you", "plain"], EXPIRED: ["Expired", "plain"], CANCELLED: ["Cancelled", "plain"], FAILED: ["Failed", "red"],
};
const ended: Record<string, string> = {
  not_decided_in_time: "Nobody decided in time.", approval_expired: "Your signature ran out before it could be sent.", nonce_used: "The wallet made another transaction first, which made your signature void.",
  policy_changed: "The policy changed first.", rules_changed: "The wallet's rules were changed outside Wally.", access_ending: "The agent's access was taken away first.", agent_disabled: "The agent was disabled first.",
  withdrawn_by_agent: "The agent withdrew it.", cancelled_by_owner: "You stopped it.", verification_failed: "The result on-chain was not what was expected. Check the transaction.",
  approval_mismatch: "The stored request no longer matched what you signed, so it was not sent.", insufficient_balance: "The wallet did not hold enough.",
};

function Decided({ approval, wallet, policies, onChanged }: Pick<Shared, "wallet" | "policies" | "onChanged"> & { approval: Approval }) {
  const { run, busy, message } = useAction();
  const transfer = readTransfer(wallet.chainId, approval.call);
  const [text, tone] = states[approval.status];
  // The API answers EXPIRED at once, and the worker records the reason a few seconds later.
  const code = approval.failureCode ?? (approval.status === "EXPIRED" ? "not_decided_in_time" : null);
  return (
    <li>
      <div className={styles.head}>
        <p><strong className="num">{transfer ? `${formatUnits(transfer.amount, getNetwork(wallet.chainId).tokens[transfer.token].decimals)} ${transfer.token}` : "Contract call"}</strong>, asked by {approval.agentName}</p>
        <Pill tone={tone}>{text}</Pill>
      </div>
      {code && <p>{ended[code] ?? whyFailed[code] ?? "The network rejected it."}</p>}
      {approval.signatureLive && approval.signedUntil && (
        <p className={styles.note}>Wally will not send this again, but anyone who already has your signature could still use it until {when(approval.signedUntil)}. To rule that out now, change the policy or remove the agent.</p>
      )}
      <p className={styles.muted}><time dateTime={approval.createdAt}>{when(approval.createdAt)}</time>{approval.txHash && <ExplorerLink path={`tx/${approval.txHash}`}>View transaction</ExplorerLink>}</p>
      <details className={styles.more}><summary>Details</summary><Details approval={approval} wallet={wallet} policy={policies.find((p) => p.version === approval.policyVersion)} /></details>
      {approval.status === "APPROVED" && <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/approvals/${approval.id}/cancel`); await onChanged(); })}>Stop it</Button>}
      <Message text={message} />
    </li>
  );
}

/** Requests are decided one at a time. There is no way to approve several at once. */
export function Approvals({ approvals, ...shared }: Shared & { approvals: Approval[] }) {
  const [shown, setShown] = useState(10);
  const pending = approvals.filter((a) => a.status === "PENDING"), rest = approvals.filter((a) => a.status !== "PENDING");
  return (
    <>
      {pending.length === 0 && <p className={styles.muted}>Nothing is waiting for you. When the agent wants to do something that needs your approval, it appears here.</p>}
      {pending.length > 0 && <ol className={styles.requests}>{pending.map((a) => <Pending key={a.id} approval={a} {...shared} />)}</ol>}
      {rest.length > 0 && <><h3>Earlier requests</h3><ol className={styles.requests}>{rest.slice(0, shown).map((a) => <Decided key={a.id} approval={a} {...shared} />)}</ol>{rest.length > shown && <Button quiet onClick={() => setShown((n) => n + 20)}>Show more<span className="sr-only"> earlier requests</span></Button>}</>}
    </>
  );
}
