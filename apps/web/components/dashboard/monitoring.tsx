"use client";

import { useEffect, useState } from "react";
import { type Alert, type ServiceStatus, api } from "@/lib/api";
import { explain } from "@/lib/browser-wallet";
import type { Place } from "./dashboard";
import { Button, ExplorerLink, Message, Pill, Sign, useAction, when } from "./parts";
import { isMissing } from "./webhooks";
import styles from "./dashboard.module.css";

const alerts: Record<string, [string, string]> = {
  paid_without_wally: ["The agent paid without asking Wally", "The wallet's limits still applied. If you did not expect this, remove the agent from the wallet."],
  rules_changed: ["The wallet's rules were changed outside Wally", "Wally has stopped sending this agent's payments. If it was not you, remove the agent."],
  wallet_changed: ["The wallet's owners or modules changed", "Check the wallet before you send money to it."],
  unexpected_access: ["An agent has access it should not have", "Open the wallet and remove the agent."],
  unexpected_result: ["A transaction did not do what was asked", "Look at it on the block explorer and check the wallet's balance and agent."],
};

export function Monitoring({ open, onGo, onChanged }: { open: Alert[]; onGo: (place: Place) => void; onChanged: () => Promise<void> }) {
  const { run, busy, message } = useAction();
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const load = () => api<ServiceStatus>("GET", "/status").then((s) => { setStatus(s); setError(""); }, (e) => setError(isMissing(e) ? "This Wally server does not report its status yet." : explain(e)));
    const first = setTimeout(load, 0), timer = setInterval(load, 10_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);

  return (
    <div className={styles.detail}>
      <header className={styles.title}><h1>Monitoring</h1></header>
      <section className={styles.card} aria-labelledby="alerts-heading">
        <div className={styles.head}><h2 id="alerts-heading">Alerts</h2>{open.length > 0 && <Pill tone="red">{open.length} to look at</Pill>}</div>
        {!open.length ? <p className={styles.calm}><Sign tone="green" />Nothing needs your attention.</p> : (
          <ul className={styles.keys}>
            {open.map((a) => (
              <li key={a.id}>
                <div>
                  <strong>{alerts[a.code]?.[0] ?? "Something unexpected happened"}</strong>
                  <p>{alerts[a.code]?.[1]}</p>
                  <p className={styles.muted}>{a.walletName}, {when(a.createdAt)} {a.txHash && <ExplorerLink path={`tx/${a.txHash}`}>View transaction</ExplorerLink>}</p>
                </div>
                <div className={styles.actions}>
                  <Button quiet onClick={() => onGo({ wallet: a.walletId })}>Open wallet</Button>
                  <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/alerts/${a.id}/dismiss`); await onChanged(); })}>Dismiss</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <Message text={message} />
      </section>
      <section className={styles.card} aria-labelledby="status-heading">
        <h2 id="status-heading">How Wally is running</h2>
        {status && <Facts s={status} />}
        {!status && !error && <p className={styles.muted} role="status">Loading…</p>}
        <p className={styles.muted}>On free hosting Wally sleeps when nobody uses it, and wakes every 4 hours to look for changes. While it sleeps, alerts and messages wait.</p>
        <Message text={error} />
      </section>
    </div>
  );
}

function Facts({ s }: { s: ServiceStatus }) {
  // The network makes about five blocks a second, so this is a little over three minutes.
  const behind = s.chain.blocksBehind ?? 0, late = behind > 1_000;
  const rows: [string, string, string, string][] = [
    ["Sending payments", s.worker.running ? "Running" : "Not running", s.worker.running ? "green" : "amber", s.worker.running ? "" : `${s.worker.seenAt ? `Last seen ${when(s.worker.seenAt)}. ` : ""}If Wally has just woken up, give it a minute.`],
    ["Watching the network", s.chain.readAt === null ? "Not started" : !s.worker.running ? "Paused" : late ? "Catching up" : "Up to date", s.chain.readAt === null || !s.worker.running || late ? "amber" : "green", late ? `${behind.toLocaleString()} blocks to read.` : s.chain.readAt ? `Last read ${when(s.chain.readAt)}.` : ""],
    ["Test ETH for gas", s.gas.balance === null ? "Unknown" : s.gas.low ? "Running low" : "Enough", s.gas.balance === null ? "plain" : s.gas.low ? "red" : "green", s.gas.balance === null ? "" : `${Number(s.gas.balance).toFixed(5)} ETH.${s.gas.low ? " Payments stop when it runs out." : ""}`],
    ["Stuck payments", s.stuckPayments ? String(s.stuckPayments) : "None", s.stuckPayments ? "red" : "green", s.stuckPayments ? "Sent more than two minutes ago and not finished." : ""],
    ["Webhook messages", !s.webhooks.on ? "Off" : s.webhooks.failed ? `${s.webhooks.failed} failed` : "No failures", !s.webhooks.on ? "plain" : s.webhooks.failed ? "red" : "green", !s.webhooks.on ? "Not set up on this server." : s.webhooks.waiting ? `${s.webhooks.waiting} waiting to be sent.` : ""],
  ];
  return <dl className={styles.tiles}>{rows.map(([what, state, tone, more]) => <div key={what}><dt>{what}</dt><dd><span className={`${styles.state} ${styles[`${tone}Text`]}`}>{state}</span>{more && <span className={styles.muted}>{more}</span>}</dd></div>)}</dl>;
}
