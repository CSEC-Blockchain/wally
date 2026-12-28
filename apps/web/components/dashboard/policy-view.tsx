"use client";

import { type Budget, type CompiledPolicy, type PolicyRules, type Window, compilePolicy, getNetwork, windowNames } from "@wally/shared";
import { formatUnits, isAddressEqual, toFunctionSelector } from "viem";
import type { LivePolicy, Policy, Transaction } from "@/lib/api";
import { AddressLine, ExplorerLink, Pill, short, when } from "./parts";
import styles from "./dashboard.module.css";

export const periods: Record<Budget, string> = { daily: "today", weekly: "this week", monthly: "this month", alone: "today without asking you" };
const per: Record<Window, string> = { daily: "a day", weekly: "a week", monthly: "a month" };

/**
 * A policy in plain words. The amounts, addresses and methods come from `policy`, which for a review is read from the
 * transaction itself. `rules` only adds names, and a full address is always shown beside a name.
 */
export function Rules({ policy, rules, chainId }: { policy: CompiledPolicy; rules: PolicyRules; chainId: number }) {
  const { tokens } = getNetwork(chainId);
  const methods = new Map(rules.contracts.flatMap((c) => c.methods.map((m) => [toFunctionSelector(m), m] as const)));
  const nameOf = (list: { address: `0x${string}`; label: string }[], address: `0x${string}`) => list.find((r) => isAddressEqual(r.address, address))?.label;
  return (
    <dl className={styles.facts}>
      {policy.tokens.map((t) => {
        const show = (units: bigint) => `${formatUnits(units, tokens[t.token].decimals)} ${t.token}`;
        return (
          <div key={t.token}><dt>{t.token}</dt><dd className="num">
            Up to {show(t.perPayment)} a payment, {windowNames.flatMap((w) => (t.limits[w] === null ? [] : [`${show(t.limits[w])} ${per[w]}`])).join(", ")}
            {t.alone && <span>{t.alone.daily === 0n ? "Every payment needs your approval" : `Without asking you: up to ${show(t.alone.perPayment)} a payment and ${show(t.alone.daily)} a day. Above that, you approve each payment`}</span>}
          </dd></div>
        );
      })}
      <div><dt>Can pay</dt><dd><ul className={styles.parties}>
        {policy.recipients.map((r) => <li key={r}>{nameOf(rules.recipients, r) && <strong>{nameOf(rules.recipients, r)}</strong>}<AddressLine address={r} label="recipient" /></li>)}
      </ul></dd></div>
      <div><dt>Can call</dt><dd>{policy.contracts.length === 0 ? "No contracts" : (
        <ul className={styles.parties}>
          {policy.contracts.map((c) => (
            <li key={c.address}>
              {nameOf(rules.contracts, c.address) && <strong>{nameOf(rules.contracts, c.address)}</strong>}<AddressLine address={c.address} label="contract" />{c.needsApproval && <Pill tone="amber">Asks you every time</Pill>}
              {c.selectors.map((s) => <code key={s} className={styles.wrapCode}>{methods.get(s) ?? s}</code>)}
            </li>
          ))}
        </ul>
      )}</dd></div>
      <div><dt>Ends</dt><dd>{when(new Date(policy.expiresAt * 1000).toISOString())}</dd></div>
    </dl>
  );
}

/** What is left in each period. The text says everything the bar shows. */
export function Budgets({ policy }: { policy: LivePolicy }) {
  const share = (part: string, whole: string) => `${Math.min(100, (Number(part) / Number(whole)) * 100)}%`; // only the width of a bar
  return (
    <ul className={styles.budgets}>
      {policy.budgets.flatMap((b) => [...b.windows, ...(b.withoutApproval ? [b.withoutApproval] : [])].map((w) => (
        <li key={b.token + w.window}>
          <p className="num"><strong>{w.available} {b.token}</strong> of {w.limit} left {periods[w.window]}</p>
          <div className={styles.bar2} aria-hidden="true"><i style={{ width: share(w.spent, w.limit) }} /><i className={styles.held} style={{ width: share(w.reserved, w.limit) }} /></div>
          <p className={styles.muted}>{w.spent === "0" ? "Nothing spent yet" : `${w.spent} spent, resets ${when(w.resetsAt)}`}{w.reserved !== "0" && `, ${w.reserved} on its way`}</p>
        </li>
      )))}
    </ul>
  );
}

const versionStatus: Record<Policy["status"], [string, string]> = {
  awaiting_signature: ["Waiting for you", "amber"], submitted: ["Publishing", "blue"], active: ["In force", "green"], disabled: ["Switched off", "amber"],
  superseded: ["Replaced", "plain"], revoked: ["Ended", "plain"], failed: ["Failed", "red"], cancelled: ["Cancelled", "plain"],
};

export function Versions({ policies, chainId }: { policies: Policy[]; chainId: number }) {
  return (
    <details className={styles.more}>
      <summary>Version history ({policies.length})</summary>
      <ol className={styles.versions}>
        {policies.map((p) => (
          <li key={p.id}>
            <details>
              <summary><span>Version {p.version}, {p.agentName}</span><Pill tone={versionStatus[p.status][1]}>{versionStatus[p.status][0]}</Pill><time dateTime={p.createdAt}>{when(p.createdAt)}</time></summary>
              <Rules policy={compilePolicy(chainId, p.rules)} rules={p.rules} chainId={chainId} />
            </details>
          </li>
        ))}
      </ol>
    </details>
  );
}

const paymentStatus: Record<Transaction["status"], [string, string]> = {
  rejected: ["Rejected", "red"], awaiting_signature: ["Waiting for the agent", "blue"], queued: ["Sending", "blue"], submitted: ["Sending", "blue"],
  confirmed: ["Paid", "green"], failed: ["Failed", "red"], expired: ["Not signed in time", "plain"],
  awaiting_approval: ["Waiting for you", "amber"], cancelled: ["Cancelled", "plain"],
};
export const whyFailed: Record<string, string> = {
  over_payment_limit: "It was over the limit per payment.", over_daily_limit: "The daily limit was already used up.", over_weekly_limit: "The weekly limit was already used up.",
  over_monthly_limit: "The monthly limit was already used up.", policy_expired: "The policy ended first.", agent_disabled: "The agent was disabled first.",
  access_ending: "You asked to remove the agent's access first.", no_access: "The wallet no longer accepted this agent.",
  relay_unavailable: "Wally could not reach the network or ran out of test ETH for gas.",
};

export function Payments({ transactions, names }: { transactions: Transaction[]; names: { address: string; label: string }[] }) {
  if (!transactions.length) return <p className={styles.muted}>Nothing yet. Payments the agent makes or tries to make appear here, with the reason if one is refused.</p>;
  return (
    <ol className={styles.payments}>
      {transactions.map((t) => {
        const [text, tone] = t.approvalId && t.status === "expired" ? ["Not approved in time", "plain"] : t.approvalId && t.status === "rejected" ? ["Rejected by you", "plain"] : paymentStatus[t.status];
        const name = names.find((n) => n.address.toLowerCase() === t.to?.toLowerCase())?.label;
        const what = t.type === "transfer" ? `${t.amount ?? "?"} ${t.token ?? "?"}` : t.type === "call" ? "Contract call" : t.type;
        return (
          <li key={t.id}>
            <div className={styles.head}>
              <p><strong className="num">{what}</strong>{t.to && <> to {name || <code title={t.to}>{t.to.length === 42 ? short(t.to) : t.to}</code>}</>}</p>
              <Pill tone={tone}>{t.type === "call" && t.status === "confirmed" ? "Done" : text}</Pill>
            </div>
            {t.decision?.reasons.map((r) => <p key={r.code}>{r.message}</p>)}
            {t.status === "failed" && <p>{whyFailed[t.failureCode ?? ""] ?? "The network rejected it."} No money moved.{t.signatureLive && !t.approvalId && " It was already signed, so it could still go through while these rules are in force, within their limits."}</p>}
            {t.source === "direct" && <p>{t.agentId ? "The agent did this without asking Wally first. The same limits applied." : "This was signed with your own key, outside Wally."}</p>}
            <p className={styles.muted}><time dateTime={t.createdAt}>{when(t.createdAt)}</time>{t.txHash && <ExplorerLink path={`tx/${t.txHash}`}>View transaction</ExplorerLink>}</p>
          </li>
        );
      })}
    </ol>
  );
}
