"use client";

import { linkRoleKey, predictRoles, predictSafe, readSafe, readUsdcBalance, safeProblems, safeSaltNonce } from "@wally/shared";
import { useCallback, useEffect, useState } from "react";
import { type PublicClient, formatUnits, isAddressEqual } from "viem";
import { BrandIcon } from "@/components/brand-icon";
import { type Agent, type DelegationState, type OwnerAction, type User, type Wallet, type WalletEvent, api } from "@/lib/api";
import { type BrowserWallet, chain, explain } from "@/lib/browser-wallet";
import { LinkAgent } from "./link-agent";
import { AddressLine, Button, ExplorerLink, Message, Pill, Status, useAction, useNewest, when } from "./parts";
import { ReviewAction } from "./review-action";
import styles from "./dashboard.module.css";

type Props = { wallet: Wallet; user: User; agents: Agent[]; app: BrowserWallet | null; apps: BrowserWallet[]; onChoose: (wallet: BrowserWallet) => void; onChanged: () => Promise<void> };
type ChainView = { balance: string; verified: boolean | null; at: Date };

const failures: Record<string, string> = {
  relay_unavailable: "Wally could not reach the network or ran out of test ETH for gas. You can try again.",
  transaction_reverted: "The network rejected the transaction. You can try again.",
  simulation_reverted: "The network would have rejected the transaction, so it was not sent. You can try again.",
  verification_failed: "The result on-chain was not what was expected. Check the agent's access below and remove it if you did not intend it.",
};
const reasons: Record<string, string> = {
  expired: "Access has ended. The time limit was enforced on-chain.", no_membership: "The network says this agent has no access.",
  module_disabled: "This wallet's permission contract is switched off.", roles_not_deployed: "This wallet has no permission contract.",
};

/** The address must follow from this wallet's ID and this owner. A wrong one from the API would send money elsewhere. */
function addressesMatch(wallet: Wallet, user: User) {
  const safe = predictSafe(wallet.chainId, user.address, safeSaltNonce(wallet.id));
  return isAddressEqual(wallet.ownerAddress, user.address) && isAddressEqual(safe, wallet.address) && isAddressEqual(predictRoles(wallet.chainId, safe), wallet.rolesAddress);
}

export function WalletDetail({ wallet, user, agents, app, apps, onChoose, onChanged }: Props) {
  const { run, busy, message } = useAction();
  const [view, setView] = useState<ChainView | null>(null);
  const [chainError, setChainError] = useState(false);
  const [delegation, setDelegation] = useState<DelegationState | null>(null);
  const [events, setEvents] = useState<WalletEvent[]>([]);
  const [error, setError] = useState("");
  const [replacing, setReplacing] = useState(false);
  const deployed = wallet.status === "deployed";
  const trusted = addressesMatch(wallet, user);

  const newest = useNewest();
  const load = useCallback(async () => {
    const isNewest = newest();
    // Read straight from the network in this browser, not through Wally's API.
    const own = (async () => {
      const client = chain as PublicClient;
      const [balance, state] = await Promise.all([readUsdcBalance(client, wallet.chainId, wallet.address), readSafe(client, wallet.address)]);
      if (!isNewest("chain")) return;
      setView({ balance: formatUnits(balance, 6), verified: state.deployed ? safeProblems(wallet.chainId, wallet.address, user.address, state).length === 0 : null, at: new Date() });
      setChainError(false);
    })().catch(() => { if (isNewest("chain")) setChainError(true); });
    const fromApi = Promise.all([
      deployed ? api<DelegationState>("GET", `/wallets/${wallet.id}/delegation`).then((d) => { if (isNewest("delegation")) setDelegation(d); }) : null,
      api<{ data: WalletEvent[] }>("GET", `/wallets/${wallet.id}/events`).then((e) => { if (isNewest("events")) setEvents(e.data); }),
    ]).then(() => { if (isNewest("error")) setError(""); }, (e) => { if (isNewest("error")) setError(explain(e)); });
    await Promise.all([own, fromApi]);
  }, [wallet.id, wallet.address, wallet.chainId, user.address, deployed, newest]);

  const inFlight = delegation?.ownerActions.find((a) => a.status === "queued" || a.status === "submitted") ?? null;
  const waiting = inFlight !== null; // a boolean, because each load creates a new object and would restart the timer at once
  useEffect(() => {
    const first = setTimeout(load, 0);
    const timer = setInterval(load, waiting ? 2_000 : 15_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load, waiting]);

  const refresh = async () => { await Promise.all([load(), onChanged()]); };
  const toSign = delegation?.ownerActions.find((a) => a.status === "awaiting_signature") ?? null;
  const current = delegation?.current ?? null;
  const lastFailure = delegation && !current && !delegation.pending && delegation.history[0]?.status === "failed" ? delegation.history[0] : null;

  if (!trusted) {
    return <section className={styles.card}><h2>{wallet.name}</h2><Message text="This wallet's address does not match its owner. Do not send money to it, and contact the people who run this site." /></section>;
  }

  return (
    <div className={styles.detail}>
      <section className={styles.card} aria-labelledby="wallet-name">
        <div className={styles.head}><h2 id="wallet-name">{wallet.name}</h2><Status wallet={wallet} /></div>
        <p className={`${styles.balance} num`}><BrandIcon name="usdc" size={26} />{view ? view.balance : "…"} <span>USDC</span></p>
        <p className={styles.muted} role="status">
          {chainError ? "Your browser could not read Base Sepolia just now. The figures here may be old."
            : view ? `Read from Base Sepolia by your browser at ${view.at.toLocaleTimeString()}.` : "Reading Base Sepolia…"}
        </p>
        <dl className={styles.facts}>
          <div><dt>Address</dt><dd><AddressLine address={wallet.address} label="wallet address" /></dd></div>
          <div><dt>Owner</dt><dd>You{deployed && view?.verified && <Pill tone="green">Only owner, confirmed on-chain</Pill>}{view?.verified === false && <Pill tone="red">On-chain setup has changed</Pill>}</dd></div>
          {wallet.deployTxHash && <div><dt>Deployment</dt><dd><ExplorerLink path={`tx/${wallet.deployTxHash}`}>View transaction</ExplorerLink></dd></div>}
        </dl>

        {(wallet.status === "undeployed" || wallet.status === "deploy_failed") && (
          <div className={styles.step}>
            <p>{wallet.status === "undeployed"
              ? "This address is reserved for you, but the wallet is not on the network yet. Deploying it is free for you: Wally pays the test network fee."
              : failures[wallet.failureCode ?? ""] ?? "Deployment failed. You can try again."}</p>
            <Button disabled={busy} onClick={() => run(async () => { await api("POST", `/wallets/${wallet.id}/deploy`); await refresh(); })}>{wallet.status === "undeployed" ? "Deploy wallet" : "Try again"}</Button>
          </div>
        )}
        {wallet.status === "deploying" && <p className={styles.step} role="status">Deploying to Base Sepolia. This usually takes a few seconds.</p>}
        {wallet.onChainProblem && <Message text="Something about this wallet changed outside Wally. Check its owners and modules before sending money to it." />}
        <Message text={message || error} />
      </section>

      {deployed && (
        <section className={styles.card} aria-labelledby="agent-heading">
          <h2 id="agent-heading">Agent access</h2>
          {!delegation ? <p className={styles.muted} role="status">Loading…</p> : (
            <>
              {current && (
                <>
                  <div className={styles.head}>
                    <h3>{current.agentName}</h3>
                    {current.onChain.authorized ? <Pill tone="green">Has access</Pill> : <Pill tone="amber">No access</Pill>}
                  </div>
                  <p>{current.onChain.authorized
                    ? "This agent can prove it is linked by sending you 0 USDC. It cannot pay anyone. Spending limits come next."
                    : reasons[current.onChain.reason ?? ""] ?? "The network does not currently accept this agent."}</p>
                  <dl className={styles.facts}>
                    <div><dt>Agent address</dt><dd><AddressLine address={current.agentAddress} label="agent address" /></dd></div>
                    <div><dt>Access ends</dt><dd>{when(current.expiresAt)}</dd></div>
                  </dl>
                </>
              )}
              {lastFailure && <Message text={failures[lastFailure.failureCode ?? ""] ?? "The last link failed. You can try again."} />}
              {inFlight && <p className={styles.step} role="status">{inFlight.kind === "link_agent" ? "Linking the agent" : "Removing access"} on Base Sepolia. This usually takes a few seconds.</p>}
              {!inFlight && toSign && <ReviewAction key={toSign.id} action={toSign} wallet={wallet} user={user} agents={agents} app={app} apps={apps} onChoose={onChoose} onChanged={refresh} />}
              {!inFlight && !toSign && (current && !replacing ? (
                <div className={styles.actions}>
                  <Button danger disabled={busy} onClick={() => run(async () => { await api<OwnerAction>("POST", `/wallets/${wallet.id}/delegation/revoke`); await refresh(); })}>Remove access</Button>
                  <Button quiet onClick={() => setReplacing(true)}>Renew or replace</Button>
                </div>
              ) : (
                <LinkAgent wallet={wallet} agents={agents} replaces={current?.agentName ?? null} onCancel={current ? () => setReplacing(false) : undefined} onLinked={async () => { setReplacing(false); await refresh(); }} />
              ))}
              {current && (
                <details className={styles.more}>
                  <summary>Remove access without Wally</summary>
                  <p>You own this wallet, so you do not need Wally to stop the agent. In any app that works with Safe wallets, open the wallet and remove its module. That cuts off every agent at once.</p>
                  <dl className={styles.facts}>
                    <div><dt>Wallet</dt><dd><AddressLine address={wallet.address} label="wallet" /></dd></div>
                    <div><dt>Module to remove</dt><dd><AddressLine address={wallet.rolesAddress} label="module" /></dd></div>
                    <div><dt>Role key</dt><dd><code className={styles.wrapCode}>{linkRoleKey(current.roleNumber)}</code></dd></div>
                  </dl>
                </details>
              )}
            </>
          )}
        </section>
      )}

      {events.length > 0 && (
        <section className={styles.card} aria-labelledby="activity-heading">
          <h2 id="activity-heading">Activity</h2>
          <ol className={styles.events}>
            {events.slice(0, 12).map((e) => <li key={e.id}><span>{eventNames[e.type] ?? e.type}</span><time dateTime={e.createdAt}>{when(e.createdAt)}</time></li>)}
          </ol>
        </section>
      )}
    </div>
  );
}

const eventNames: Record<string, string> = {
  "wallet.created": "Wallet created", "wallet.deployment_requested": "Deployment requested", "wallet.deployed": "Wallet deployed", "wallet.deploy_failed": "Deployment failed",
  "wallet.onchain_problem": "Unexpected change found on-chain", "wallet.onchain_problem_cleared": "On-chain setup back to normal",
  "delegation.requested": "Agent link requested", "delegation.active": "Agent linked", "delegation.failed": "Agent link failed",
  "delegation.revocation_requested": "Removal requested", "delegation.revoked": "Agent access removed", "delegation.revocation_failed": "Removal failed",
  "delegation.check_signed": "Agent started an access check", "delegation.check_confirmed": "Agent proved its access", "delegation.check_failed": "Agent access check failed",
  "delegation.unexpected_access": "Unexpected agent access found", "owner_action.signed": "You signed a transaction", "owner_action.cancelled": "You cancelled a request",
};
