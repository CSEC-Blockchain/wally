"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { BrandIcon } from "@/components/brand-icon";
import { Logo } from "@/components/logo";
import { type Agent, type Alert, type Approval, ApiError, type User, type Wallet, api } from "@/lib/api";
import { type BrowserWallet, explain, network, signIn, watchWallets } from "@/lib/browser-wallet";
import { Agents } from "./agents";
import { Monitoring } from "./monitoring";
import { Button, Field, Message, Pill, Status, short, useAction, useNewest } from "./parts";
import { WalletDetail } from "./wallet-detail";
import { Webhooks } from "./webhooks";
import styles from "./dashboard.module.css";

const REMEMBERED = "wally:wallet-app";

/** What is on screen is kept in the address, so a page can be linked to, reloaded and left with the back button. */
const sections = { agents: "Agents", webhooks: "Webhooks", monitoring: "Monitoring" };
export type Place = { view?: keyof typeof sections; wallet?: string; agent?: string };
const go = (place: Place) => window.history.pushState(null, "", Object.keys(place).length ? `?${new URLSearchParams(place)}` : window.location.pathname);

export function Dashboard() {
  const [apps, setApps] = useState<BrowserWallet[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [user, setUser] = useState<User | null | "loading">("loading");
  const [error, setError] = useState("");

  useEffect(() => watchWallets((found) => setApps((list) => (list.some((w) => w.info.uuid === found.info.uuid) ? list : [...list, found]))), []);
  useEffect(() => {
    api<{ user: User }>("GET", "/me").then(
      ({ user }) => { setChosen(localStorage.getItem(REMEMBERED)); setUser(user); },
      (e) => { if (!(e instanceof ApiError && e.status === 401)) setError(explain(e)); setUser(null); },
    );
  }, []);

  const choose = (wallet: BrowserWallet) => { localStorage.setItem(REMEMBERED, wallet.info.rdns); setChosen(wallet.info.rdns); };
  const signOut = async () => { await api("POST", "/auth/logout").catch(() => {}); go({}); setUser(null); };
  const signedOut = useCallback(() => setUser(null), []);
  const app = apps.find((w) => w.info.rdns === chosen) ?? null;

  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <Link href="/" aria-label="Wally home"><Logo /></Link>
        <span className={styles.network}><BrandIcon name="base" size={14} />{network.name}<em>Test network</em></span>
        {user && user !== "loading" && (
          <span className={styles.account}><code title={user.address}>{short(user.address)}</code><Button quiet onClick={signOut}>Sign out</Button></span>
        )}
      </header>
      <main className={styles.main}>
        {user === "loading" ? <p className={styles.muted} role="status">Loading…</p>
          : user ? <Wallets user={user} app={app} apps={apps} onChoose={choose} onSignedOut={signedOut} />
          : <SignIn apps={apps} error={error} onSignedIn={(wallet, signedIn) => { choose(wallet); setUser(signedIn); }} />}
      </main>
    </div>
  );
}

function SignIn({ apps, error, onSignedIn }: { apps: BrowserWallet[]; error: string; onSignedIn: (wallet: BrowserWallet, user: User) => void }) {
  const { run, busy, message } = useAction();
  return (
    <section className={`${styles.card} ${styles.narrow}`}>
      <h1>Sign in with your wallet app</h1>
      <p>The account you use here will own the wallets you create. Wally never sees its key.</p>
      <AppPicker apps={apps} disabled={busy} onPick={(wallet) => run(async () => onSignedIn(wallet, await signIn(wallet)))} />
      <Message text={message || error} />
      {busy && <p className={styles.muted} role="status">Continue in your wallet app…</p>}
    </section>
  );
}

export function AppPicker({ apps, disabled, onPick }: { apps: BrowserWallet[]; disabled?: boolean; onPick: (wallet: BrowserWallet) => void }) {
  if (!apps.length) return <p className={styles.note}>No wallet app was found in this browser. Install one, such as a browser extension, then reload this page.</p>;
  return (
    <ul className={styles.apps}>
      {apps.map((wallet) => (
        <li key={wallet.info.uuid}>
          <button type="button" disabled={disabled} onClick={() => onPick(wallet)}>
            {/* eslint-disable-next-line @next/next/no-img-element -- a data URI announced by the wallet app */}
            {wallet.info.icon.startsWith("data:image/") && <img src={wallet.info.icon} alt="" width={24} height={24} />}
            {wallet.info.name}
          </button>
        </li>
      ))}
    </ul>
  );
}

type WalletsProps = { user: User; app: BrowserWallet | null; apps: BrowserWallet[]; onChoose: (wallet: BrowserWallet) => void; onSignedOut: () => void };

function Wallets({ user, app, apps, onChoose, onSignedOut }: WalletsProps) {
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [waiting, setWaiting] = useState<string[]>([]); // the wallet of each request that waits for the owner
  const place = useSearchParams();
  const selected = place.get("wallet");
  const view = Object.keys(sections).find((s) => s === place.get("view")) as Place["view"];
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  const newest = useNewest();
  const reload = useCallback(async () => {
    const isNewest = newest();
    try {
      const [w, a, r, l] = await Promise.all([api<{ data: Wallet[] }>("GET", "/wallets?limit=100"), api<{ data: Agent[] }>("GET", "/agents"), api<{ data: Approval[] }>("GET", "/approvals?open=true&limit=100"),
        api<{ data: Alert[] }>("GET", "/alerts").catch((e) => { if (e instanceof ApiError && e.status === 404) return { data: [] }; throw e; })]); // the site can be newer than the server
      if (!isNewest("wallets")) return;
      setWallets(w.data); setAgents(a.data); setAlerts(l.data); setWaiting(r.data.filter((x) => x.status === "PENDING").map((x) => x.walletId)); setError("");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onSignedOut();
      else if (isNewest("wallets")) setError(explain(e));
    }
  }, [onSignedOut, newest]);
  const deploying = wallets?.some((w) => w.status === "deploying") ?? false;
  useEffect(() => {
    const first = setTimeout(reload, 0);
    const timer = setInterval(reload, deploying ? 2_000 : 30_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [reload, deploying]);

  if (!wallets) return <><p className={styles.muted} role="status">Loading your wallets…</p><Message text={error} /></>;
  const current = wallets.find((w) => w.id === selected) ?? wallets[0];
  const missing = selected !== null && current?.id !== selected;
  const form = <CreateWallet first={!wallets.length} onCancel={() => setCreating(false)} onCreated={async (w) => { await reload(); go({ wallet: w.id }); setCreating(false); }} />;

  return (
    <>
      <nav aria-label="Sections" className={styles.tabs}>
        <button type="button" aria-current={view ? undefined : "page"} onClick={() => { setCreating(false); go({}); }}>Wallets</button>
        {(Object.keys(sections) as (keyof typeof sections)[]).map((s) => (
          <button key={s} type="button" aria-current={view === s ? "page" : undefined} onClick={() => { setCreating(false); go({ view: s }); }}>
            {sections[s]}{s === "monitoring" && alerts.length > 0 && <> <Pill tone="red">{alerts.length}<span className="sr-only"> alerts</span></Pill></>}
          </button>
        ))}
      </nav>
      <Message text={error || (!view && missing ? "That wallet does not exist, or another account owns it." : "")} />
      {view === "webhooks" ? <Webhooks /> : view === "monitoring" ? <Monitoring open={alerts} onGo={go} onChanged={reload} /> : view === "agents" ? <Agents agents={agents} wallets={wallets} user={user} selected={place.get("agent")} onGo={go} onChanged={reload} /> : !wallets.length ? form : (
        <div className={styles.columns}>
          <nav aria-label="Your wallets" className={styles.list}>
            <h1>Your wallets</h1>
            <ul>
              {wallets.map((w) => (
                <li key={w.id}>
                  <button type="button" aria-current={!creating && w.id === current?.id ? "true" : undefined} onClick={() => { go({ wallet: w.id }); setCreating(false); }}>
                    <span>{w.name}</span>{waiting.includes(w.id) ? <Pill tone="amber">Asks you</Pill> : <Status wallet={w} />}
                  </button>
                </li>
              ))}
            </ul>
            <Button quiet onClick={() => setCreating(true)}>New wallet</Button>
          </nav>
          {creating ? form : current && <WalletDetail key={current.id} wallet={current} user={user} agents={agents} app={app} apps={apps} onChoose={onChoose} onChanged={reload} onGo={go} />}
        </div>
      )}
    </>
  );
}

function CreateWallet({ first, onCreated, onCancel }: { first: boolean; onCreated: (wallet: Wallet) => Promise<void>; onCancel: () => void }) {
  const { run, busy, message } = useAction();
  // One key per form, so pressing the button twice or retrying after a lost reply cannot create two wallets.
  const [key] = useState(() => crypto.randomUUID());
  return (
    <section className={`${styles.card} ${first ? styles.narrow : ""}`}>
      <h2>{first ? "Create your first wallet" : "New wallet"}</h2>
      <p>You will be its only owner. Afterwards you can let an agent spend from it, within limits you set and can remove.</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        const name = String(new FormData(e.currentTarget).get("name"));
        void run(async () => onCreated(await api<Wallet>("POST", "/wallets", { name }, { "idempotency-key": key })));
      }}>
        <Field label="Wallet name" name="name" placeholder="Travel agent" required maxLength={60} autoComplete="off" />
        <div className={styles.actions}>
          <Button type="submit" disabled={busy}>{busy ? "Creating…" : "Create wallet"}</Button>
          {!first && <Button quiet onClick={onCancel}>Cancel</Button>}
        </div>
      </form>
      <Message text={message} />
    </section>
  );
}
