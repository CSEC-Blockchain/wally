"use client";

import { type FormEvent, useState } from "react";
import type { Transaction } from "@/lib/api";
import { Button, CopyButton, ExplorerLink, Field, Pill, SelectField, short, when } from "./parts";
import { whyFailed } from "./policy-view";
import styles from "./dashboard.module.css";

/** `search` holds what the API accepts: payment IDs, addresses and transaction hashes, separated by commas. */
export type PaymentQuery = { count: number; status: string; search: string };
export type PaymentList = { data: Transaction[]; more: boolean; query: PaymentQuery };
type Names = { address: string; label: string }[];

const paymentStatus: Record<Transaction["status"], [string, string]> = {
  rejected: ["Rejected", "red"], awaiting_signature: ["Waiting for the agent", "blue"], queued: ["Sending", "blue"], submitted: ["Sending", "blue"],
  confirmed: ["Paid", "green"], failed: ["Failed", "red"], expired: ["Not signed in time", "plain"],
  awaiting_approval: ["Waiting for you", "amber"], cancelled: ["Cancelled", "plain"],
};
const filters = [
  ["", "All payments"], ["confirmed", "Paid"], ["awaiting_approval", "Waiting for you"], ["awaiting_signature,queued,submitted", "In progress"],
  ["rejected", "Rejected"], ["failed", "Failed"], ["expired,cancelled", "Expired or cancelled"],
] as const;

/** Turns what a person types into what the API can look up. A name can stand for several addresses. Null: it can match nothing. */
export function searchTerms(text: string, names: Names): string | null {
  const typed = text.trim().toLowerCase();
  if (!typed) return "";
  if (/^(txn_[0-9a-f]{24}|0x[0-9a-f]{40}|0x[0-9a-f]{64})$/.test(typed)) return typed;
  const found = new Set(names.filter((n) => n.label.toLowerCase().includes(typed)).map((n) => n.address.toLowerCase()));
  return found.size ? [...found].slice(0, 50).join(",") : null;
}

export function Payments({ list, query, onQuery, names }: { list: PaymentList | null; query: PaymentQuery; onQuery: (query: PaymentQuery) => void; names: Names }) {
  const [unknown, setUnknown] = useState(false);
  const filtered = query.status !== "" || query.search !== "" || unknown;
  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const terms = searchTerms(String(new FormData(e.currentTarget).get("search")), names);
    setUnknown(terms === null);
    if (terms !== null) onQuery({ ...query, count: 20, search: terms });
  };
  const current = list && list.query.status === query.status && list.query.search === query.search ? list : null;

  return (
    <>
      {(filtered || !current || current.data.length > 0) && (
        <form className={styles.filters} role="search" onSubmit={search}>
          <SelectField label="Show" value={query.status} onChange={(e) => onQuery({ ...query, count: 20, status: e.target.value })}>
            {filters.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </SelectField>
          <Field label="Search payments" name="search" type="search" placeholder="Name, address, payment ID or hash" autoComplete="off" spellCheck={false} />
          <Button type="submit" quiet>Search</Button>
        </form>
      )}
      {unknown ? <p className={styles.muted} role="status">No recipient has that name. You can also search for a full address, payment ID or transaction hash.</p>
        : !current ? <p className={styles.muted} role="status">Loading payments…</p>
        : !current.data.length ? <p className={styles.muted} role="status">{filtered ? "No payments match." : "Nothing yet. Payments the agent makes or tries to make appear here, with the reason if one is refused."}</p>
        : <ol className={styles.payments}>{current.data.map((t) => <Payment key={t.id} payment={t} names={names} />)}</ol>}
      {!unknown && current?.more && <Button quiet onClick={() => onQuery({ ...query, count: query.count + 20 })}>Show more<span className="sr-only"> payments</span></Button>}
    </>
  );
}

function Payment({ payment: t, names }: { payment: Transaction; names: Names }) {
  const [text, tone] = t.approvalId && t.status === "expired" ? ["Not approved in time", "plain"] : t.approvalId && t.status === "rejected" ? ["Rejected by you", "plain"] : paymentStatus[t.status];
  const name = names.find((n) => n.address.toLowerCase() === t.to?.toLowerCase())?.label;
  const what = t.type === "transfer" ? `${t.amount ?? "?"} ${t.token ?? "?"}` : t.type === "call" ? "Contract call" : t.type;
  return (
    <li>
      <div className={styles.head}>
        <p><strong className="num">{what}</strong>{t.to && <> to {name || <code title={t.to}>{t.to.length === 42 ? short(t.to) : t.to}</code>}</>}</p>
        <Pill tone={tone}>{t.type === "call" && t.status === "confirmed" ? "Done" : text}</Pill>
      </div>
      {t.decision?.reasons.map((r) => <p key={r.code}>{r.message}</p>)}
      {t.status === "failed" && <p>{whyFailed[t.failureCode ?? ""] ?? "The network rejected it."} No money moved.{t.signatureLive && !t.approvalId && " It was already signed, so it could still go through while these rules are in force, within their limits."}</p>}
      {t.source === "direct" && <p>{t.agentId ? "The agent did this without asking Wally first. The same limits applied." : "This was signed with your own key, outside Wally."}</p>}
      <p className={styles.muted}><time dateTime={t.createdAt}>{when(t.createdAt)}</time>{t.txHash && <ExplorerLink path={`tx/${t.txHash}`}>View transaction</ExplorerLink>}</p>
      <details className={styles.more}>
        <summary>Details<span className="sr-only"> of payment {t.id}</span></summary>
        <dl className={styles.facts}>
          <div><dt>Payment ID</dt><dd><code className={styles.wrapCode}>{t.id}</code><CopyButton text={t.id} label="payment ID" /></dd></div>
          {t.to && <div><dt>{t.type === "call" ? "Contract" : "Recipient"}</dt><dd><code className={styles.wrapCode}>{t.to}</code></dd></div>}
          {t.data && <div><dt>Call data</dt><dd><code className={styles.wrapCode}>{t.data}</code></dd></div>}
          {t.txHash && <div><dt>Transaction</dt><dd><code className={styles.wrapCode}>{t.txHash}</code></dd></div>}
          {t.policyVersion && <div><dt>Policy</dt><dd>Version {t.policyVersion}</dd></div>}
          {(t.failureCode || t.decision?.reasons.length) ? <div><dt>Codes for the agent</dt><dd><code className={styles.wrapCode}>{[...(t.decision?.reasons.map((r) => r.code) ?? []), ...(t.failureCode ? [t.failureCode] : [])].join(", ")}</code></dd></div> : null}
        </dl>
      </details>
    </li>
  );
}
