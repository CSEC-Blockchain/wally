"use client";

import { compilePolicy, hasApprovals, predictRoles, predictSafe, readSafe, readTokenBalance, roleKey, safeProblems, safeSaltNonce } from "@wally/shared";
import { useCallback, useEffect, useState } from "react";
import { type PublicClient, formatUnits, isAddressEqual } from "viem";
import { BrandIcon } from "@/components/brand-icon";
import { type Agent, type Approval, type DelegationState, type LivePolicy, type OwnerAction, type Policy, type Transaction, type User, type Wallet, type WalletEvent, ApiError, api, listUpTo } from "@/lib/api";
import { type BrowserWallet, chain, explain } from "@/lib/browser-wallet";
import { Approvals } from "./approvals";
import type { Place } from "./dashboard";
import { AddressLine, Button, ExplorerLink, Message, Pill, Status, useAction, useNewest, when } from "./parts";
import { PaymentTest } from "./payment-test";
import { type PaymentList, type PaymentQuery, Payments } from "./payments";
import { PolicyForm } from "./policy-form";
import { Budgets, Rules, Versions } from "./policy-view";
import { ReviewAction } from "./review-action";
import styles from "./dashboard.module.css";

type Props = { wallet: Wallet; user: User; agents: Agent[]; app: BrowserWallet | null; apps: BrowserWallet[]; onChoose: (wallet: BrowserWallet) => void; onChanged: () => Promise<void>; onGo: (place: Place) => void };
type ChainView = { usdc: string; eurc: string; verified: boolean | null; at: Date };

const failures: Record<string, string> = {
  relay_unavailable: "Wally could not reach the network or ran out of test ETH for gas. You can try again.",
  transaction_reverted: "The network rejected the transaction. You can try again.",
  simulation_reverted: "The network would have rejected the transaction, so it was not sent. You can try again.",
  verification_failed: "The result on-chain was not what was expected. Check the agent's access below and remove it if you did not intend it.",
};
const progress: Record<OwnerAction["kind"], string> = { link_agent: "Linking the agent", install_policy: "Publishing the policy", revoke_agent: "Removing access", disable_policy: "Switching off spending" };
const reasons: Record<string, string> = {
  expired: "Access has ended. The time limit was enforced on-chain.", no_membership: "The network says this agent has no access.",
  module_disabled: "This wallet's permission contract is switched off.", roles_not_deployed: "This wallet has no permission contract.",
};

/** The address must follow from this wallet's ID and this owner. A wrong one from the API would send money elsewhere. */
export function addressesMatch(wallet: Wallet, user: User) {
  const safe = predictSafe(wallet.chainId, user.address, safeSaltNonce(wallet.id));
  return isAddressEqual(wallet.ownerAddress, user.address) && isAddressEqual(safe, wallet.address) && isAddressEqual(predictRoles(wallet.chainId, safe), wallet.rolesAddress);
}

/** Calls `load` now, whenever it changes, and then regularly: more often while something is on its way. */
function usePolling(load: () => Promise<void>, often: boolean) {
  useEffect(() => {
    const first = setTimeout(load, 0);
    const timer = setInterval(load, often ? 3_000 : 15_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load, often]);
}

export function WalletDetail({ wallet, user, agents, app, apps, onChoose, onChanged, onGo }: Props) {
  const { run, busy, message } = useAction();
  const [view, setView] = useState<ChainView | null>(null);
  const [chainError, setChainError] = useState(false);
  const [delegation, setDelegation] = useState<DelegationState | null>(null);
  const [events, setEvents] = useState<{ data: WalletEvent[]; more: boolean }>({ data: [], more: false });
  const [eventCount, setEventCount] = useState(12);
  const [error, setError] = useState("");
  const [policy, setPolicy] = useState<LivePolicy | null>(null);
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [paymentQuery, setPaymentQuery] = useState<PaymentQuery>({ count: 20, status: "", search: "" });
  const [payments, setPayments] = useState<PaymentList | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [listError, setListError] = useState("");
  const [editing, setEditing] = useState(false);
  const deployed = wallet.status === "deployed";
  const trusted = addressesMatch(wallet, user);

  const newest = useNewest();
  const load = useCallback(async () => {
    const isNewest = newest();
    // Read straight from the network in this browser, not through Wally's API.
    const own = (async () => {
      const client = chain as PublicClient;
      const [usdc, eurc, state] = await Promise.all([readTokenBalance(client, wallet.chainId, "USDC", wallet.address), readTokenBalance(client, wallet.chainId, "EURC", wallet.address), readSafe(client, wallet.address)]);
      if (!isNewest("chain")) return;
      setView({ usdc: formatUnits(usdc, 6), eurc: formatUnits(eurc, 6), verified: state.deployed ? safeProblems(wallet.chainId, wallet.address, user.address, state).length === 0 : null, at: new Date() });
      setChainError(false);
    })().catch(() => { if (isNewest("chain")) setChainError(true); });
    const fromApi = Promise.all([
      // Shown together, so that a new version never appears beside the old one's rules.
      deployed ? Promise.all([
        api<DelegationState>("GET", `/wallets/${wallet.id}/delegation`), api<{ data: Policy[] }>("GET", `/wallets/${wallet.id}/policies`),
        api<LivePolicy>("GET", `/wallets/${wallet.id}/policy`).catch((e) => { if (e instanceof ApiError && e.status === 404) return null; throw e; }),
      ]).then(([d, all, live]) => { if (isNewest("delegation")) { setDelegation(d); setPolicies(all.data); setPolicy(live); } }) : null,
      deployed ? api<{ data: Approval[] }>("GET", `/approvals?walletId=${wallet.id}&limit=100`).then((a) => { if (isNewest("approvals")) setApprovals(a.data); }) : null,
    ]).then(() => { if (isNewest("error")) setError(""); }, (e) => { if (isNewest("error")) setError(explain(e)); });
    await Promise.all([own, fromApi]);
  }, [wallet.id, wallet.address, wallet.chainId, user.address, deployed, newest]);

  // Apart from the rest, so that filtering and "Show more" ask for one list and not for the whole page again.
  const loadPayments = useCallback(async () => {
    if (!deployed) return;
    const isNewest = newest(), { status, search } = paymentQuery;
    await listUpTo<Transaction>(`/wallets/${wallet.id}/transactions`, paymentQuery.count, { ...(status && { status }), ...(search && { search }) })
      .then((t) => { if (isNewest("payments")) { setPayments({ ...t, query: paymentQuery }); setListError(""); } }, (e) => { if (isNewest("payments")) setListError(explain(e)); });
  }, [wallet.id, deployed, newest, paymentQuery]);
  const loadEvents = useCallback(async () => {
    const isNewest = newest();
    await listUpTo<WalletEvent>(`/wallets/${wallet.id}/events`, eventCount).then((e) => { if (isNewest("events")) setEvents(e); }, () => {}); // the other lists report that Wally cannot be reached
  }, [wallet.id, newest, eventCount]);

  const inFlight = delegation?.ownerActions.find((a) => a.status === "queued" || a.status === "submitted") ?? null;
  const waiting = inFlight !== null || payments?.data.some((t) => t.status === "queued" || t.status === "submitted") === true || approvals.some((a) => a.status === "APPROVED" || a.status === "EXECUTING"); // a boolean, because each load creates a new object and would restart the timer at once
  usePolling(load, waiting);
  usePolling(loadPayments, waiting);
  usePolling(loadEvents, waiting);

  const refresh = async () => { await Promise.all([load(), loadPayments(), loadEvents(), onChanged()]); };
  const toSign = delegation?.ownerActions.find((a) => a.status === "awaiting_signature") ?? null;
  const current = delegation?.current ?? null;
  const pendingPolicy = policies.find((p) => p.status === "awaiting_signature") ?? null;
  const removing = [toSign, inFlight].some((a) => a?.kind === "revoke_agent" || a?.kind === "disable_policy");
  const ask = (path: "policy/disable" | "delegation/revoke") => run(async () => { await api<OwnerAction>("POST", `/wallets/${wallet.id}/${path}`); await refresh(); });
  const lastFailure = delegation && !delegation.pending && delegation.history[0]?.status === "failed" ? delegation.history[0] : null;

  if (!trusted) {
    return <section className={styles.card}><h2>{wallet.name}</h2><Message text="This wallet's address does not match its owner. Do not send money to it, and contact the people who run this site." /></section>;
  }

  const pending = approvals.filter((a) => a.status === "PENDING").length;
  const approvalSection = deployed && (approvals.length > 0 || (policy && hasApprovals(compilePolicy(wallet.chainId, policy.rules)))) && (
    <section className={styles.card} aria-labelledby="approvals-heading">
      <div className={styles.head}><h2 id="approvals-heading">Your approval</h2>{pending > 0 && <Pill tone="amber">{pending} waiting</Pill>}</div>
      <Approvals approvals={approvals} policies={policies} wallet={wallet} user={user} app={app} apps={apps} onChoose={onChoose} onChanged={refresh} />
    </section>
  );

  return (
    <div className={styles.detail}>
      <section className={styles.card} aria-labelledby="wallet-name">
        <div className={styles.head}><h2 id="wallet-name">{wallet.name}</h2><Status wallet={wallet} /></div>
        <p className={`${styles.balance} num`}><BrandIcon name="usdc" size={26} />{view ? view.usdc : "…"} <span>USDC</span></p>
        <p className={`${styles.second} num`}>{view ? view.eurc : "…"} <span>EURC</span></p>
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
        <Message text={message || error || listError} />
      </section>

      {pending > 0 && approvalSection /* first, because it waits for the owner */}

      {deployed && (
        <section className={styles.card} aria-labelledby="agent-heading">
          <h2 id="agent-heading">Agent spending</h2>
          {!delegation ? <p className={styles.muted} role="status">Loading…</p> : (
            <>
              {current && (
                <>
                  <div className={styles.head}>
                    <h3>{current.agentName}</h3>
                    {current.onChain.authorized ? <Pill tone="green">{current.kind === "policy" ? "Can spend" : "Linked only"}</Pill> : <Pill tone="amber">{current.status === "disabled" ? "Switched off" : "No access"}</Pill>}
                  </div>
                  {current.status === "disabled" ? <p>This agent cannot spend. Its rules are kept, so you can turn it on again.</p>
                    : !current.onChain.authorized ? <p>{reasons[current.onChain.reason ?? ""] ?? "The network does not currently accept this agent."}</p>
                    : current.kind === "link" && <p>This agent is linked but cannot pay anyone. Set a spending policy to let it spend.</p>}
                  {policy?.changedOutsideWally && <Message text="This wallet's rules were changed outside Wally, so what you see here may be wrong. Wally has stopped sending this agent's payments. Publish a new policy, or remove the agent." />}
                  {policy && current.status === "active" && <Budgets policy={policy} />}
                  {policy ? <Rules policy={compilePolicy(wallet.chainId, policy.rules)} rules={policy.rules} chainId={wallet.chainId} />
                    : <dl className={styles.facts}><div><dt>Access ends</dt><dd>{when(current.expiresAt)}</dd></div></dl>}
                  <dl className={styles.facts}><div><dt>Agent address</dt><dd><AddressLine address={current.agentAddress} label="agent address" /></dd></div></dl>
                  <Button quiet onClick={() => onGo({ view: "agents", agent: current.agentId })}>API keys and setup</Button>
                </>
              )}
              {lastFailure && <Message text={failures[lastFailure.failureCode ?? ""] ?? "The last change failed. You can try again."} />}
              {inFlight && <p className={styles.step} role="status">{progress[inFlight.kind]} on Base Sepolia. This usually takes a few seconds.</p>}
              {removing && <p className={styles.note}>Wally has stopped sending this agent&apos;s payments. Until this is confirmed on Base Sepolia, the agent could still pay on its own, within its limits.</p>}
              {!inFlight && toSign && (toSign.kind !== "install_policy" || pendingPolicy) && (
                <ReviewAction key={toSign.id + toSign.failureCode} action={toSign} policy={pendingPolicy} wallet={wallet} user={user} agents={agents} app={app} apps={apps} onChoose={onChoose} onChanged={refresh} />
              )}
              {!inFlight && !toSign && (current && !editing ? (
                <div className={styles.actions}>
                  <Button onClick={() => setEditing(true)}>{current.status === "disabled" ? "Turn on again" : current.kind === "link" ? "Set a spending policy" : "Change policy"}</Button>
                  {current.kind === "policy" && current.status === "active" && <Button quiet disabled={busy} onClick={() => ask("policy/disable")}>Switch off spending</Button>}
                  <Button danger disabled={busy} onClick={() => ask("delegation/revoke")}>Remove agent</Button>
                </div>
              ) : (
                <PolicyForm wallet={wallet} agents={agents} from={policy} agentId={current?.agentId ?? null} onCancel={current ? () => setEditing(false) : undefined} onCreated={async () => { await refresh(); setEditing(false); }} />
              ))}
              {policies.length > 0 && <Versions policies={policies} chainId={wallet.chainId} />}
              {current && current.status !== "disabled" && (
                <details className={styles.more}>
                  <summary>Stop the agent without Wally</summary>
                  <p>You own this wallet, so you do not need Wally to stop the agent. In any app that works with Safe wallets, open the wallet and remove its module. That cuts off every agent at once.</p>
                  <dl className={styles.facts}>
                    <div><dt>Wallet</dt><dd><AddressLine address={wallet.address} label="wallet" /></dd></div>
                    <div><dt>Module to remove</dt><dd><AddressLine address={wallet.rolesAddress} label="module" /></dd></div>
                    <div><dt>Role key</dt><dd><code className={styles.wrapCode}>{roleKey(current.kind, current.roleNumber)}</code></dd></div>
                  </dl>
                </details>
              )}
            </>
          )}
        </section>
      )}

      {pending === 0 && approvalSection}

      {deployed && policy && current?.status === "active" && (
        <section className={styles.card} aria-labelledby="test-heading">
          <h2 id="test-heading">Test a payment</h2>
          <PaymentTest key={policy.id} walletId={wallet.id} policy={policy} />
        </section>
      )}

      {deployed && policies.length > 0 && (
        <section className={styles.card} aria-labelledby="payments-heading">
          <h2 id="payments-heading">Payments</h2>
          <Payments list={payments} query={paymentQuery} onQuery={setPaymentQuery} names={policies.flatMap((p) => [...p.rules.recipients, ...p.rules.contracts])} />
        </section>
      )}

      {events.data.length > 0 && (
        <section className={styles.card} aria-labelledby="activity-heading">
          <h2 id="activity-heading">Activity</h2>
          <ol className={styles.events}>
            {events.data.map((e) => <li key={e.id}><span>{eventNames[e.type] ?? e.type}</span><time dateTime={e.createdAt}>{when(e.createdAt)}</time></li>)}
          </ol>
          {events.more && <Button quiet onClick={() => setEventCount((n) => n + 30)}>Show more<span className="sr-only"> activity</span></Button>}
        </section>
      )}
    </div>
  );
}

const eventNames: Record<string, string> = {
  "wallet.created": "Wallet created", "wallet.deployment_requested": "Deployment requested", "wallet.deployed": "Wallet deployed", "wallet.deploy_failed": "Deployment failed",
  "wallet.onchain_problem": "Unexpected change found on-chain", "wallet.onchain_problem_cleared": "On-chain setup back to normal",
  "policy.created": "Policy drafted", "policy.active": "Policy in force", "policy.failed": "Policy change failed", "policy.budget_changed": "Policy change stopped because the agent had just paid",
  "policy.disable_requested": "Switching off requested", "policy.disabled": "Spending switched off", "policy.disable_failed": "Switching off failed",
  "transaction.allowed": "Payment allowed", "transaction.rejected": "Payment rejected", "transaction.signed": "Agent signed a payment", "transaction.confirmed": "Payment confirmed", "transaction.failed": "Payment failed", "transaction.submitted": "Payment sent", "transaction.expired": "Payment not signed in time",
  "transaction.direct": "Payment made without asking Wally", "transaction.needs_approval": "Payment needs your approval",
  "approval.requested": "Agent asked for your approval", "approval.approved": "You approved a request", "approval.rejected": "You rejected a request", "approval.expired": "Request for approval expired",
  "approval.cancelled": "Request for approval cancelled", "approval.execution_attempted": "Approved transaction sent", "approval.executed": "Approved transaction done", "approval.failed": "Approved transaction failed",
  "wallet.rules_changed_outside": "Rules changed outside Wally",
  "delegation.requested": "Agent link requested", "delegation.active": "Agent linked", "delegation.failed": "Agent link failed",
  "delegation.revocation_requested": "Removal requested", "delegation.revoked": "Agent access removed", "delegation.revocation_failed": "Removal failed",
  "delegation.check_signed": "Agent started an access check", "delegation.check_confirmed": "Agent proved its access", "delegation.check_failed": "Agent access check failed",
  "delegation.unexpected_access": "Unexpected agent access found", "owner_action.signed": "You signed a transaction", "owner_action.cancelled": "You cancelled a request",
};
