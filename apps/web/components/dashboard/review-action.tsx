"use client";

import { type SafeTx, type SafeTxDescription, compilePolicy, describeSafeTx, readAllowances, readSafe, safeTypedData, sameRules } from "@wally/shared";
import { useEffect, useState } from "react";
import { type PublicClient, formatUnits, hashTypedData, isAddressEqual } from "viem";
import { type Agent, type OwnerAction, type Policy, type Prepared, type User, type Wallet, api } from "@/lib/api";
import { type BrowserWallet, chain, clientFor, connect, explain } from "@/lib/browser-wallet";
import { AppPicker } from "./dashboard";
import { Button, Message, useAction, when } from "./parts";
import { Rules, periods } from "./policy-view";
import styles from "./dashboard.module.css";

type Props = { action: OwnerAction; policy: Policy | null; wallet: Wallet; user: User; agents: Agent[]; app: BrowserWallet | null; apps: BrowserWallet[]; onChoose: (wallet: BrowserWallet) => void; onChanged: () => Promise<void> };
type Review = { tx: SafeTx; description: SafeTxDescription };
const expected = { link_agent: "link", install_policy: "policy", revoke_agent: "revoke", disable_policy: "revoke" } as const;

const BIGINTS = ["value", "safeTxGas", "baseGas", "gasPrice", "nonce"];

const titles: Record<OwnerAction["kind"], string> = {
  link_agent: "Review the agent's access", install_policy: "Review the spending policy", revoke_agent: "Review the removal", disable_policy: "Review switching off spending",
};

/** Gets the transaction and explains it from its own bytes. Throws if it does anything Wally should not ask for. */
async function prepare(action: OwnerAction, policy: Policy | null, wallet: Wallet, owner: User["address"]): Promise<Review> {
  const mismatch = () => new Error("This transaction does not match what you asked for. Do not sign it.");
  const { safeTx } = await api<Prepared>("POST", `/owner-actions/${action.id}/prepare`);
  const tx = Object.fromEntries(Object.entries(safeTx).map(([k, v]) => [k, BIGINTS.includes(k) ? BigInt(v) : v])) as SafeTx;
  const client = chain as PublicClient;
  // The budgets come from this browser's own read, so the API cannot quietly hand the agent more than is left.
  const [state, allowances] = await Promise.all([readSafe(client, wallet.address), readAllowances(client, wallet.chainId, wallet.address)]);
  const description = describeSafeTx(tx, { chainId: wallet.chainId, safe: wallet.address, owner, allowances });
  if (description.kind !== expected[action.kind]) throw mismatch();
  if (description.kind === "policy" && (!policy || description.version !== policy.version || !isAddressEqual(description.agent, policy.agentAddress)
    || !sameRules(description.policy, compilePolicy(wallet.chainId, policy.rules)))) throw mismatch();
  if (!state.deployed || state.nonce !== tx.nonce) throw new Error("The wallet changed while this was being prepared. Try again in a moment.");
  return { tx, description };
}

/** The owner's decision point: what will change, in plain words, taken from the exact bytes they are about to sign. */
export function ReviewAction({ action, policy, wallet, user, agents, app, apps, onChoose, onChanged }: Props) {
  const { run, busy, message } = useAction();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    prepare(action, policy, wallet, user.address).then((r) => { if (!stale) { setReview(r); setError(""); } }, (e) => { if (!stale) setError(explain(e)); });
    return () => { stale = true; };
    // Prepared once per action and attempt. Polling the wallet must not swap the transaction under the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action.id, attempt]);

  const sign = (wallets: BrowserWallet, { tx }: Review) => run(async () => {
    const account = await connect(wallets);
    if (!isAddressEqual(account, user.address)) throw new Error("Your wallet app is using a different account. Switch to the one that owns this wallet.");
    const typedData = safeTypedData(wallet.chainId, wallet.address, tx);
    const signature = await clientFor(wallets).signTypedData({ account, ...typedData });
    try {
      await api("POST", `/owner-actions/${action.id}/signature`, { safeTxHash: hashTypedData(typedData), signature });
    } catch (e) { setReview(null); setAttempt((n) => n + 1); throw e; }
    await onChanged();
  });

  const d = review?.description;
  const known = d && agents.find((a) => isAddressEqual(a.signerAddress, d.agent));
  return (
    <div className={styles.review}>
      <h3>{titles[action.kind]}</h3>
      {action.failureCode === "budget_changed" && <p className={styles.note}>The agent paid while you were signing, so nothing was changed. The budgets below are up to date. Sign again to apply your rules.</p>}
      {!review && !error && <p className={styles.muted} role="status">Preparing the transaction…</p>}
      {d && (
        <>
          <p>{d.kind === "link"
            ? <>You are about to give <strong>{known?.name ?? "an agent Wally does not know"}</strong> access until <strong>{when(new Date(d.expiresAt * 1000).toISOString())}</strong>. It cannot move your money.</>
            : d.kind === "policy" ? <>You are about to let <strong>{known?.name ?? "an agent Wally does not know"}</strong> spend from this wallet, within these rules only:</>
            : action.kind === "disable_policy" ? <>You are about to switch off all spending by <strong>{known?.name ?? "this agent"}</strong>. Its rules are kept, so you can turn it on again.</>
            : <>You are about to remove all access <strong>{known?.name ?? "this agent"}</strong> has to this wallet.</>}</p>
          {d.kind === "policy" && policy && (
            <>
              <Rules policy={d.policy} rules={policy.rules} chainId={wallet.chainId} />
              {d.budgets.some((b) => b.change.kind === "carry") && (
                <ul className={styles.note}>
                  {d.budgets.flatMap((b) => (b.change.kind === "carry" ? [<li key={b.key}>What was already spent still counts: {formatUnits(b.change.balance, 6)} of {formatUnits(b.limit, 6)} {b.token} is left {periods[b.window]}, or the full limit if that period has ended.</li>] : []))}
                </ul>
              )}
            </>
          )}
          <p className={styles.muted}>Your signature allows exactly this:</p>
          <ol className={styles.steps}>{d.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          {app ? <Button disabled={busy} danger={d.kind === "revoke"} onClick={() => sign(app, review)}>{busy ? "Continue in your wallet app…" : `Sign with ${app.info.name}`}</Button>
            : <AppPicker apps={apps} onPick={onChoose} />}
        </>
      )}
      {error && <Button onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Try again</Button>}
      <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/owner-actions/${action.id}/cancel`); await onChanged(); })}>Cancel</Button>
      <Message text={message || error} />
    </div>
  );
}
