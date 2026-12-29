"use client";

import { useCallback, useEffect, useState } from "react";
import { type Agent, type AgentKey, type LivePolicy, type User, type Wallet, ApiError, api } from "@/lib/api";
import { explain } from "@/lib/browser-wallet";
import { links } from "@/lib/links";
import type { Place } from "./dashboard";
import { AddressLine, Button, CodeBlock, ExternalLink, Field, Message, Pill, useAction, useNewest, when } from "./parts";
import { slugFor } from "./policy-form";
import { addressesMatch } from "./wallet-detail";
import styles from "./dashboard.module.css";

type Props = { agents: Agent[]; wallets: Wallet[]; user: User; selected: string | null; onGo: (place: Place) => void; onChanged: () => Promise<void> };
const EXAMPLE = "pnpm --filter @wally/example-agent";

export function Agents({ agents, wallets, user, selected, onGo, onChanged }: Props) {
  const [adding, setAdding] = useState(false);
  const current = agents.find((a) => a.id === selected) ?? (selected ? null : agents[0]);
  const form = <AddAgent first={!agents.length} onCancel={() => setAdding(false)} onAdded={async (a) => { await onChanged(); onGo({ view: "agents", agent: a.id }); setAdding(false); }} />;
  if (!agents.length) return form;
  return (
    <div className={styles.columns}>
      <nav aria-label="Your agents" className={styles.list}>
        <h1>Your agents</h1>
        <ul>
          {agents.map((a) => (
            <li key={a.id}>
              <button type="button" aria-current={!adding && a.id === current?.id ? "true" : undefined} onClick={() => { onGo({ view: "agents", agent: a.id }); setAdding(false); }}>
                <span>{a.name}</span><AgentStatus agent={a} />
              </button>
            </li>
          ))}
        </ul>
        <Button quiet onClick={() => setAdding(true)}>New agent</Button>
      </nav>
      {adding ? form : current ? <AgentDetail key={current.id} agent={current} wallet={wallets.find((w) => w.id === current.walletId) ?? null} user={user} onGo={onGo} onChanged={onChanged} />
        : <section className={styles.card}><Message text="That agent does not exist, or belongs to another account." /></section>}
    </div>
  );
}

const AgentStatus = ({ agent }: { agent: Agent }) =>
  agent.status === "disabled" ? <Pill tone="amber">Disabled</Pill> : agent.walletId ? <Pill tone="green">Has a wallet</Pill> : <Pill tone="plain">No wallet</Pill>;

function AddAgent({ first, onAdded, onCancel }: { first: boolean; onAdded: (agent: Agent) => Promise<void>; onCancel: () => void }) {
  const { run, busy, message } = useAction();
  return (
    <section className={`${styles.card} ${first ? styles.narrow : ""}`}>
      <h2>{first ? "Add your first agent" : "New agent"}</h2>
      <p>An agent signs with its own key, which stays with the agent. Wally only needs the public address.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget), name = String(form.get("name")).trim();
        void run(async () => onAdded(await api<Agent>("POST", "/agents", { slug: slugFor(name), name, signerAddress: String(form.get("signer")).trim() })));
      }}>
        <Field label="Agent name" name="name" placeholder="Travel agent" required maxLength={60} autoComplete="off" />
        <Field label="Agent address" name="signer" placeholder="0x…" required pattern="\s*0x[0-9a-fA-F]{40}\s*" title="0x followed by 40 letters and digits" autoComplete="off" spellCheck={false} hint="Never enter a private key here." />
        <div className={styles.actions}>
          <Button type="submit" disabled={busy}>{busy ? "Adding…" : "Add agent"}</Button>
          {!first && <Button quiet onClick={onCancel}>Cancel</Button>}
        </div>
      </form>
      <Message text={message} />
      <details className={styles.more}>
        <summary>I don&apos;t have an agent address yet</summary>
        <p>In your copy of the Wally repository, this makes a new key, saves it on your computer and prints its address:</p>
        <CodeBlock label="command to make a key" text={`${EXAMPLE} new-key`} />
      </details>
    </section>
  );
}

function AgentDetail({ agent, wallet, user, onGo, onChanged }: { agent: Agent; wallet: Wallet | null; user: User; onGo: (place: Place) => void; onChanged: () => Promise<void> }) {
  const { run, busy, message } = useAction();
  const [confirming, setConfirming] = useState(false);
  const checked = wallet && addressesMatch(wallet, user) ? wallet : null; // never hand out an address that does not follow from this owner
  return (
    <div className={styles.detail}>
      <section className={styles.card} aria-labelledby="agent-name">
        <div className={styles.head}><h2 id="agent-name">{agent.name}</h2><AgentStatus agent={agent} /></div>
        <dl className={styles.facts}>
          <div><dt>Address</dt><dd><AddressLine address={agent.signerAddress} label="agent address" /></dd></div>
          <div><dt>Wallet</dt><dd>{wallet ? <Button quiet onClick={() => onGo({ wallet: wallet.id })}>{wallet.name}</Button> : "None. Open a wallet and set a spending policy for this agent."}</dd></div>
          <div><dt>Added</dt><dd>{when(agent.createdAt)}</dd></div>
        </dl>
        {agent.status === "disabled" ? (
          <p className={styles.note}>This agent&apos;s API keys no longer work.{agent.walletId && " It can still pay on its own, within its limits, until you remove it from its wallet."}</p>
        ) : confirming ? (
          <div className={styles.step}>
            <p>All of this agent&apos;s API keys stop working at once, and its open requests for approval are cancelled. This cannot be undone.{agent.walletId && " It does not take away the agent's access on Base Sepolia. To do that, remove the agent from its wallet."}</p>
            <div className={styles.actions}>
              <Button danger disabled={busy} onClick={() => run(async () => { await api("POST", `/agents/${agent.id}/disable`); await onChanged(); setConfirming(false); })}>Disable for good</Button>
              <Button quiet disabled={busy} onClick={() => setConfirming(false)}>Keep it</Button>
            </div>
          </div>
        ) : <Button quiet onClick={() => setConfirming(true)}>Disable agent</Button>}
        <Message text={message} />
      </section>
      <Keys agent={agent} wallet={checked} />
      {agent.status === "active" && <Guide wallet={checked} />}
    </div>
  );
}

function Keys({ agent, wallet }: { agent: Agent; wallet: Wallet | null }) {
  const { run, busy, message } = useAction();
  const [keys, setKeys] = useState<AgentKey[] | null>(null);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState<string | null>(null); // kept in memory only, until the owner closes it
  const newest = useNewest();
  const load = useCallback(async () => {
    const isNewest = newest();
    await api<{ data: AgentKey[] }>("GET", `/agents/${agent.id}/api-keys`).then(({ data }) => { if (isNewest("keys")) { setKeys(data); setError(""); } }, (e) => { if (isNewest("keys")) setError(explain(e)); });
  }, [agent.id, newest]);
  useEffect(() => {
    const first = setTimeout(load, 0), timer = setInterval(load, 15_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load]);
  const working = keys?.filter((k) => !k.revokedAt) ?? [], revoked = keys?.filter((k) => k.revokedAt) ?? [];

  return (
    <section className={styles.card} aria-labelledby="keys-heading">
      <h2 id="keys-heading">API keys</h2>
      <p>A key lets the agent ask Wally for payments. It cannot pay by itself: each payment also needs the agent&apos;s own signature.</p>
      {secret ? (
        <div className={styles.step}>
          <h3>Copy this now</h3>
          <p>The key is shown only once. Add these lines to <code>examples/agent-payment/.env</code>, or to wherever your agent keeps its secrets.</p>
          <CodeBlock label="settings for the agent" text={[`WALLY_URL=${window.location.origin}/api/wally`, `WALLY_AGENT_KEY=${secret}`, ...(wallet ? [`WALLY_WALLET_ID=${wallet.id}`, `WALLY_WALLET_ADDRESS=${wallet.address}`] : [])].join("\n")} />
          {!wallet && <p>The agent also needs <code>WALLY_WALLET_ID</code> and <code>WALLY_WALLET_ADDRESS</code>. They are shown below once it has a wallet.</p>}
          <Button onClick={() => setSecret(null)}>I have saved it</Button>
        </div>
      ) : agent.status === "active" && (
        <form className={styles.filters} onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget, name = String(new FormData(form).get("key"));
          void run(async () => { setSecret((await api<{ secret: string }>("POST", `/agents/${agent.id}/api-keys`, { name })).secret); await load(); });
        }}>
          <Field label="Key name" name="key" placeholder="Production" required maxLength={60} autoComplete="off" />
          <Button type="submit" disabled={busy}>{busy ? "Creating…" : "Create key"}</Button>
        </form>
      )}
      {!keys ? !error && <p className={styles.muted} role="status">Loading…</p> : !working.length ? <p className={styles.muted}>No working keys.</p> : (
        <ul className={styles.keys}>
          {working.map((k) => (
            <li key={k.id}>
              <div><strong>{k.name}</strong> <code>{k.prefix}…</code><p className={styles.muted}>{k.lastUsedAt ? `Last used ${when(k.lastUsedAt)}` : "Never used"}, created {when(k.createdAt)}</p></div>
              <Button quiet disabled={busy} onClick={() => run(async () => { await api("DELETE", `/api-keys/${k.id}`); await load(); })}>Revoke<span className="sr-only"> {k.name}</span></Button>
            </li>
          ))}
        </ul>
      )}
      {revoked.length > 0 && (
        <details className={styles.more}>
          <summary>Revoked keys ({revoked.length})</summary>
          <ul className={styles.keys}>{revoked.map((k) => <li key={k.id}><div><strong>{k.name}</strong> <code>{k.prefix}…</code><p className={styles.muted}>Revoked {when(k.revokedAt!)}</p></div></li>)}</ul>
        </details>
      )}
      <Message text={message || error} />
    </section>
  );
}

/** Takes a developer from a key to a first payment, with the real values of this agent. */
function Guide({ wallet }: { wallet: Wallet | null }) {
  const [policy, setPolicy] = useState<LivePolicy | null>(null);
  const [error, setError] = useState("");
  const walletId = wallet?.id;
  useEffect(() => {
    if (!walletId) return;
    let stale = false;
    api<LivePolicy>("GET", `/wallets/${walletId}/policy`).then((p) => { if (!stale) setPolicy(p); }, (e) => { if (!stale && !(e instanceof ApiError && e.status === 404)) setError(explain(e)); });
    return () => { stale = true; };
  }, [walletId]);
  const token = policy?.rules.tokens[0], recipient = policy?.rules.recipients[0];

  return (
    <section className={styles.card} aria-labelledby="guide-heading">
      <h2 id="guide-heading">Connect your agent</h2>
      <p>The repository has a small example agent that asks for a payment, checks what it is about to sign, signs it and waits for the result. There is no SDK package yet, so start from this example.</p>
      <ol className={styles.guide}>
        <li>
          <p>Get the code. Skip this if you already have it.</p>
          <CodeBlock label="commands to get the code" text={`git clone ${links.repo}.git\ncd wally\npnpm install`} />
        </li>
        <li>
          <p>Put the agent&apos;s own private key in <code>examples/agent-payment/.env</code> as <code>AGENT_SIGNER_KEY</code>. If you made it with <code>new-key</code>, it is already there. Then create an API key above and add the lines it shows.</p>
          {wallet && <CodeBlock label="wallet settings for the agent" text={`WALLY_WALLET_ID=${wallet.id}\nWALLY_WALLET_ADDRESS=${wallet.address}`} />}
        </li>
        <li><p>Check the connection. This prints the agent&apos;s limits and pays nothing.</p><CodeBlock label="command to check the connection" text={`${EXAMPLE} check`} /></li>
        <li>
          <p>Make a payment in test money. Use a new <code>--key</code> for each new payment, and the same one to retry it. The same key never pays twice.</p>
          {token && recipient ? <CodeBlock label="command to pay" text={`${EXAMPLE} pay --to ${recipient.address} --amount ${Number(token.perPayment) < 1 ? token.perPayment : "1"} --token ${token.token} --key first-payment`} />
            : <p className={styles.muted}>The command appears here once this agent has a wallet with a spending policy.</p>}
        </li>
      </ol>
      <p><ExternalLink href={links.example}>Read the example</ExternalLink> <ExternalLink href={links.api}>API reference</ExternalLink></p>
      <Message text={error} />
    </section>
  );
}
