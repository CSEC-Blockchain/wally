"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { BrandIcon } from "@/components/brand-icon";
import { MotionToggle } from "@/components/headline";
import { Icon, type IconName } from "@/components/icons";
import { LandscapeBack, LandscapeFront } from "@/components/landscape";
import { Logo } from "@/components/logo";
import { CloudBank, Sky } from "@/components/sky";
import { type Agent, type Alert, type Approval, ApiError, type User, type Wallet, api } from "@/lib/api";
import { type BrowserWallet, explain, network, signIn, watchWallets } from "@/lib/browser-wallet";
import { Agents, AgentStatus } from "./agents";
import { Monitoring } from "./monitoring";
import { Avatar, Button, Field, Message, Pill, Status, short, useAction, useNewest } from "./parts";
import { type WalletTab, WalletDetail } from "./wallet-detail";
import { Webhooks } from "./webhooks";
import styles from "./dashboard.module.css";

const REMEMBERED = "wally:wallet-app";
const THEME = "wally:theme";

/** What is on screen is kept in the address, so a page can be linked to, reloaded and left with the back button. */
const views = { agents: "Agents", webhooks: "Webhooks", monitoring: "Monitoring" };
const sections: [keyof typeof views | undefined, string, IconName][] = [[undefined, "Wallets", "wallet"], ["agents", "Agents", "agent"], ["webhooks", "Webhooks", "hook"], ["monitoring", "Monitoring", "pulse"]];
export type Place = { view?: keyof typeof views; wallet?: string; agent?: string; tab?: WalletTab };
const go = (place: Place) => window.history.pushState(null, "", Object.keys(place).length ? `?${new URLSearchParams(place)}` : window.location.pathname);

const onThemeChange = (changed: () => void) => { window.addEventListener("storage", changed); return () => window.removeEventListener("storage", changed); };
const readTheme = () => { try { return localStorage.getItem(THEME) === "night" ? "night" : "day"; } catch { return "day"; } };

function ThemeToggle({ theme }: { theme: "day" | "night" }) {
  const next = theme === "day" ? "night" : "day";
  return (
    <button type="button" className={styles.iconButton} title={`Switch to ${next}`} onClick={() => { localStorage.setItem(THEME, next); window.dispatchEvent(new Event("storage")); }}>
      <Icon name={theme === "day" ? "moon" : "sun"} /><span className="sr-only">Switch to {next}</span>
    </button>
  );
}

export function Dashboard() {
  const [apps, setApps] = useState<BrowserWallet[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [user, setUser] = useState<User | null | "loading">("loading");
  const [error, setError] = useState("");
  const theme = useSyncExternalStore(onThemeChange, readTheme, () => "day" as const);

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
  const toggle = <ThemeToggle theme={theme} />;

  return (
    <div className={styles.page} data-theme={theme}>
      {user === "loading" ? <p className={styles.splash} role="status"><Logo /><span className="sr-only">Loading…</span></p>
        : user ? <Workspace user={user} app={app} apps={apps} onChoose={choose} onSignedOut={signedOut} onSignOut={signOut} toggle={toggle} />
        : <SignIn apps={apps} error={error} toggle={toggle} onSignedIn={(wallet, signedIn) => { choose(wallet); setUser(signedIn); }} />}
    </div>
  );
}

const Network = () => <span className={styles.network}><BrandIcon name="base" size={12} />{network.name}<em>Test network</em></span>;

type SignInProps = { apps: BrowserWallet[]; error: string; toggle: React.ReactNode; onSignedIn: (wallet: BrowserWallet, user: User) => void };

function SignIn({ apps, error, toggle, onSignedIn }: SignInProps) {
  const { run, busy, message } = useAction();
  return (
    <div className={styles.welcome}>
      <div className={styles.scenery} aria-hidden="true"><Sky /><div className={styles.horizon}><CloudBank /><LandscapeBack priority /><LandscapeFront /></div></div>
      <div className={styles.welcomeTools}>{toggle}<MotionToggle /></div>
      <main className={styles.welcomeCard}>
        <Link href="/" aria-label="Wally home"><Logo /></Link>
        <h1>Sign in with your wallet app</h1>
        <p>The account you use here will own the wallets you create. Wally never sees its key.</p>
        <AppPicker apps={apps} disabled={busy} onPick={(wallet) => run(async () => onSignedIn(wallet, await signIn(wallet)))} />
        <Message text={message || error} />
        {busy && <p className={styles.muted} role="status">Continue in your wallet app…</p>}
        <Network />
      </main>
    </div>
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
            {wallet.info.name}<Icon name="arrow" />
          </button>
        </li>
      ))}
    </ul>
  );
}

type WorkspaceProps = { user: User; app: BrowserWallet | null; apps: BrowserWallet[]; toggle: React.ReactNode; onChoose: (wallet: BrowserWallet) => void; onSignedOut: () => void; onSignOut: () => void };

function Workspace({ user, app, apps, toggle, onChoose, onSignedOut, onSignOut }: WorkspaceProps) {
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [waiting, setWaiting] = useState<string[]>([]); // the wallet of each request that waits for the owner
  const place = useSearchParams();
  const selected = place.get("wallet");
  const view = Object.keys(views).find((s) => s === place.get("view")) as Place["view"];
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [creating, setCreating] = useState(false); // a new wallet, or a new agent on the agents page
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

  const open = (place: Place) => { setCreating(false); go(place); window.scrollTo(0, 0); };
  const current = wallets?.find((w) => w.id === selected) ?? wallets?.[0];
  const agent = agents.find((a) => a.id === place.get("agent")) ?? (place.get("agent") ? undefined : agents[0]);
  const missing = wallets !== null && !view && selected !== null && current?.id !== selected;

  const list = !view && wallets?.length ? (
    <ItemList title="Your wallets" add="New wallet" adding={creating} onAdd={() => setCreating(true)} items={wallets.map((w) => ({
      id: w.id, name: w.name, address: w.address, current: w.id === current?.id, onOpen: () => open({ wallet: w.id }),
      note: waiting.includes(w.id) ? <Pill tone="amber">Asks you</Pill> : w.status !== "deployed" || w.onChainProblem ? <Status wallet={w} /> : null,
    }))} />
  ) : view === "agents" && agents.length ? (
    <ItemList title="Your agents" add="New agent" adding={creating} onAdd={() => setCreating(true)} items={agents.map((a) => ({
      id: a.id, name: a.name, address: a.signerAddress, current: a.id === agent?.id, onOpen: () => open({ view: "agents", agent: a.id }), note: a.status === "disabled" ? <AgentStatus agent={a} /> : null,
    }))} />
  ) : null;

  return (
    <div className={styles.shell}>
      <div className={styles.side}>
        <Link href="/" aria-label="Wally home" className={styles.home}><Logo /></Link>
        <nav aria-label="Sections" className={styles.sections}>
          {sections.map(([id, name, icon]) => (
            <button key={name} type="button" aria-current={view === id ? "page" : undefined} onClick={() => open(id ? { view: id } : {})}>
              <Icon name={icon} size={18} />{name}
              {id === "monitoring" && alerts.length > 0 && <> <span className={styles.count}>{alerts.length}<span className="sr-only"> alerts</span></span></>}
              {!id && waiting.length > 0 && <> <span className={styles.count}>{waiting.length}<span className="sr-only"> waiting for you</span></span></>}
            </button>
          ))}
        </nav>
        {list}
        <div className={styles.account}>
          <Network />
          <div>
            <code title={user.address}>{short(user.address)}</code>
            {toggle}
            <button type="button" className={styles.iconButton} title="Sign out" onClick={onSignOut}><Icon name="leave" /><span className="sr-only">Sign out</span></button>
          </div>
        </div>
      </div>
      <main className={styles.main}>
        <Message text={error || (missing ? "That wallet does not exist, or another account owns it." : "")} />
        {!wallets ? <p className={styles.muted} role="status">Loading your wallets…</p>
          : view === "webhooks" ? <Webhooks />
          : view === "monitoring" ? <Monitoring open={alerts} onGo={open} onChanged={reload} />
          : view === "agents" ? <Agents agents={agents} agent={agent} adding={creating} wallets={wallets} user={user} onGo={open} onCancel={() => setCreating(false)} onChanged={reload} />
          : creating || !current ? <CreateWallet first={!wallets.length} onCancel={() => setCreating(false)} onCreated={async (w) => { await reload(); open({ wallet: w.id }); }} />
          : <WalletDetail key={current.id} wallet={current} user={user} agents={agents} app={app} apps={apps} tab={place.get("tab")} onChoose={onChoose} onChanged={reload} onGo={open} />}
      </main>
    </div>
  );
}

type Item = { id: string; name: string; address: string; current: boolean; note: React.ReactNode; onOpen: () => void };
const ItemList = ({ title, add, adding, items, onAdd }: { title: string; add: string; adding: boolean; items: Item[]; onAdd: () => void }) => (
  <nav aria-label={title} className={styles.list}>
    <p>{title}</p>
    <ul>
      {items.map((i) => (
        <li key={i.id}><button type="button" aria-current={!adding && i.current ? "true" : undefined} onClick={i.onOpen}><Avatar name={i.name} address={i.address} /><span>{i.name}</span>{i.note}</button></li>
      ))}
      <li><button type="button" aria-current={adding ? "true" : undefined} className={styles.add} onClick={onAdd}><Icon name="plus" />{add}</button></li>
    </ul>
  </nav>
);

function CreateWallet({ first, onCreated, onCancel }: { first: boolean; onCreated: (wallet: Wallet) => Promise<void>; onCancel: () => void }) {
  const { run, busy, message } = useAction();
  // One key per form, so pressing the button twice or retrying after a lost reply cannot create two wallets.
  const [key] = useState(() => crypto.randomUUID());
  return (
    <section className={`${styles.card} ${styles.narrow}`}>
      <h1>{first ? "Create your first wallet" : "New wallet"}</h1>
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
