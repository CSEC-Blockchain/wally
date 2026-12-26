"use client";

import { useId, useState } from "react";
import { type Agent, type Wallet, api } from "@/lib/api";
import { Button, Field, Message, useAction } from "./parts";
import styles from "./dashboard.module.css";

const NEW = "new";
const slugFor = (name: string) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "agent"}-${crypto.randomUUID().slice(0, 6)}`;

type Props = { wallet: Wallet; agents: Agent[]; replaces: string | null; onLinked: () => Promise<void>; onCancel?: () => void };

export function LinkAgent({ wallet, agents, replaces, onLinked, onCancel }: Props) {
  const { run, busy, message } = useAction();
  const available = agents.filter((a) => a.status === "active" && (!a.walletId || a.walletId === wallet.id));
  const [choice, setChoice] = useState(available[0]?.id ?? NEW);
  const ids = { agent: useId(), days: useId() };
  const creating = choice === NEW || !available.some((a) => a.id === choice);

  return (
    <form className={styles.form} onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      void run(async () => {
        let agentId = choice;
        if (creating) {
          const name = String(form.get("name")).trim();
          const agent = await api<Agent>("POST", "/agents", { slug: slugFor(name), name, signerAddress: String(form.get("signer")).trim() });
          agentId = agent.id;
          setChoice(agentId); // a retry reuses this agent instead of registering it again
        }
        await api("POST", `/wallets/${wallet.id}/delegation`, { agentId, expiresAt: new Date(Date.now() + Number(form.get("days")) * 86_400_000).toISOString() });
        await onLinked();
      });
    }}>
      <p>{replaces ? `This ends ${replaces}'s current access and starts a new period, in one transaction.` : "Link an agent by its public address. It gets no control over your wallet, and cannot spend yet."}</p>
      {available.length > 0 && (
        <div className={styles.field}>
          <label htmlFor={ids.agent}>Agent</label>
          <select id={ids.agent} value={creating ? NEW : choice} onChange={(e) => setChoice(e.target.value)}>
            {available.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            <option value={NEW}>Add a new agent</option>
          </select>
        </div>
      )}
      {creating && (
        <>
          <Field label="Agent name" name="name" placeholder="Travel agent" required maxLength={60} autoComplete="off" />
          <Field label="Agent address" name="signer" placeholder="0x…" required pattern="\s*0x[0-9a-fA-F]{40}\s*" title="0x followed by 40 letters and digits" autoComplete="off" spellCheck={false}
            hint="The public address of the agent's own key. Never enter a private key here." />
        </>
      )}
      <div className={styles.field}>
        <label htmlFor={ids.days}>Access lasts</label>
        <select id={ids.days} name="days" defaultValue="7"><option value="1">1 day</option><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option></select>
      </div>
      <div className={styles.actions}>
        <Button type="submit" disabled={busy}>{busy ? "Preparing…" : "Review access"}</Button>
        {onCancel && <Button quiet onClick={onCancel}>Cancel</Button>}
      </div>
      <Message text={message} />
    </form>
  );
}
