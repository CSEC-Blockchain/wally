"use client";

import type { Outcome, Reason } from "@wally/shared";
import { useState } from "react";
import { type LivePolicy, api } from "@/lib/api";
import { Button, Field, Message, Pill, SelectField, useAction } from "./parts";
import styles from "./dashboard.module.css";

const OTHER = "other";
type Answer = { outcome: Outcome; reasons: Reason[]; policyVersion: number | null };

/** Asks what would happen to a payment. The API stores nothing and nobody signs anything. */
export function PaymentTest({ walletId, policy }: { walletId: string; policy: LivePolicy }) {
  const { run, busy, message } = useAction();
  const { recipients, tokens } = policy.rules;
  const [to, setTo] = useState<string>(recipients[0]?.address ?? OTHER);
  const [answer, setAnswer] = useState<Answer | null>(null);
  return (
    <>
      <p>See what Wally would answer if the agent asked for this payment now. Nothing is sent, signed or stored.</p>
      <form className={styles.filters} onChange={() => setAnswer(null)} onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget), text = (field: string) => String(form.get(field)).trim();
        setAnswer(null);
        void run(async () => setAnswer(await api<Answer>("POST", `/wallets/${walletId}/transactions/evaluate`, { type: "transfer", token: text("token"), to: to === OTHER ? text("address") : to, amount: text("amount").replace(/^\./, "0.") })));
      }}>
        <Field label="Test amount" name="amount" inputMode="decimal" required maxLength={40} autoComplete="off" placeholder="1.50" />
        <SelectField label="Test token" name="token">{tokens.map((t) => <option key={t.token}>{t.token}</option>)}</SelectField>
        <SelectField label="Pay to" value={to} onChange={(e) => setTo(e.target.value)}>
          {recipients.map((r) => <option key={r.address} value={r.address}>{r.label || r.address}</option>)}
          <option value={OTHER}>Another address</option>
        </SelectField>
        {to === OTHER && <Field label="Test address" name="address" required maxLength={60} autoComplete="off" spellCheck={false} placeholder="0x…" />}
        <Button type="submit" quiet disabled={busy}>{busy ? "Checking…" : "Check"}</Button>
      </form>
      <div role="status">
        {answer && (
          <div className={styles.step}>
            {answer.outcome === "ALLOWED" ? <><Pill tone="green">Would be paid</Pill><p>The agent could make this payment by itself.</p></>
              : answer.outcome === "REQUIRES_APPROVAL" ? <Pill tone="amber">Would ask you</Pill> : <Pill tone="red">Would be refused</Pill>}
            {answer.reasons.map((r) => <p key={r.code}>{r.message}</p>)}
          </div>
        )}
      </div>
      <Message text={message} />
    </>
  );
}
