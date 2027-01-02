"use client";

import { MAX_METHODS, MAX_RECIPIENTS, type PolicyRules, type TokenSymbol, getNetwork, parsePolicy } from "@wally/shared";
import { useId, useRef, useState } from "react";
import { type Agent, ApiError, type Policy, type Wallet, api } from "@/lib/api";
import { Button, Field, Message, useAction, when } from "./parts";
import styles from "./dashboard.module.css";

const NEW = "new";
export const slugFor = (name: string) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "agent"}-${crypto.randomUUID().slice(0, 6)}`;
const limitFields = [["perPayment", "Each payment"], ["daily", "Each day"], ["weekly", "Each week (optional)"], ["monthly", "Each month (optional)"]] as const;
type Limits = { on: boolean; ask: boolean; aloneEach: string; aloneDay: string; perPayment: string; daily: string; weekly: string; monthly: string };
type Row = { key: number; label: string; address: string; methods: string; ask: boolean };

type Props = { wallet: Wallet; agents: Agent[]; from: Policy | null; agentId: string | null; onCreated: () => Promise<void>; onCancel?: () => void };

export function PolicyForm({ wallet, agents, from, agentId, onCreated, onCancel }: Props) {
  const { run, busy, message } = useAction();
  const symbols = Object.keys(getNetwork(wallet.chainId).tokens) as TokenSymbol[];
  const [added, setAdded] = useState<Agent | null>(null); // registered here, so a retry reuses it even before the list reloads
  const available = [...agents, ...(added && !agents.some((a) => a.id === added.id) ? [added] : [])].filter((a) => a.status === "active" && (!a.walletId || a.walletId === wallet.id));
  const [choice, setChoice] = useState(agentId && available.some((a) => a.id === agentId) ? agentId : available[0]?.id ?? NEW);
  const creating = choice === NEW || !available.some((a) => a.id === choice);
  const ids = { agent: useId(), ends: useId() };

  const [tokens, setTokens] = useState(() => Object.fromEntries(symbols.map((s) => {
    const t = from?.rules.tokens.find((x) => x.token === s);
    return [s, { on: from ? Boolean(t) : s === "USDC", perPayment: t?.perPayment ?? "", daily: t?.daily ?? "", ask: Boolean(t?.withoutApproval), aloneEach: t?.withoutApproval?.perPayment ?? "", aloneDay: t?.withoutApproval?.daily ?? "", weekly: t?.weekly ?? "", monthly: t?.monthly ?? "" }];
  })) as Record<TokenSymbol, Limits>);
  const nextKey = useRef(1000);
  const blank = (): Row => ({ key: nextKey.current++, label: "", address: "", methods: "", ask: true });
  const [recipients, setRecipients] = useState<Row[]>(() => from?.rules.recipients.map((r, key) => ({ key, ...r, methods: "", ask: false })) ?? [{ key: 0, label: "", address: "", methods: "", ask: false }]);
  const [contracts, setContracts] = useState<Row[]>(() => from?.rules.contracts.map((c, key) => ({ key, label: c.label, address: c.address, methods: c.methods.join("\n"), ask: c.needsApproval === true })) ?? []);
  const [openedAt] = useState(() => Date.now());
  const canKeep = from !== null && Date.parse(from.rules.expiresAt) > openedAt + 86_400_000;
  const [problems, setProblems] = useState<Record<string, string>>({});
  const wrong = (path: string) => problems[path];
  const enabled = symbols.filter((s) => tokens[s].on);

  const submit = (form: FormData) => run(async () => {
    const days = String(form.get("ends"));
    const input = {
      tokens: enabled.map((token) => {
        const t = tokens[token], text = (v: string) => v.trim().replace(/^\./, "0.");
        return { token, perPayment: text(t.perPayment), daily: text(t.daily), weekly: text(t.weekly) || null, monthly: text(t.monthly) || null, ...(t.ask && { withoutApproval: { perPayment: text(t.aloneEach), daily: text(t.aloneDay) } }) };
      }),
      recipients: recipients.map((r) => ({ label: r.label, address: r.address.trim() })),
      contracts: contracts.map((c) => ({ label: c.label, address: c.address.trim(), methods: c.methods.split("\n").map((m) => m.trim()).filter(Boolean), ...(c.ask && { needsApproval: true as const }) })),
      expiresAt: days === "keep" ? from!.rules.expiresAt : new Date(Date.now() + Number(days) * 86_400_000).toISOString(),
    };
    const show = (list: { path: string; message: string }[]) => {
      setProblems(Object.fromEntries([...list].reverse().map((p) => [p.path, p.message])));
      throw new Error("Some rules need a change. They are marked above.");
    };
    // The same check the API makes, so mistakes show up before anything is sent.
    const parsed = parsePolicy(input, { chainId: wallet.chainId, safe: wallet.address, now: Math.floor(Date.now() / 1000) });
    if (!parsed.ok) return show(parsed.problems);
    setProblems({});
    let agent = choice;
    if (creating) {
      const name = String(form.get("name")).trim();
      const registered = await api<Agent>("POST", "/agents", { slug: slugFor(name), name, signerAddress: String(form.get("signer")).trim() });
      agent = registered.id;
      setAdded(registered); setChoice(agent);
    }
    try {
      await api<{ policy: { rules: PolicyRules } }>("POST", `/wallets/${wallet.id}/policies`, { agentId: agent, policy: parsed.rules });
    } catch (e) {
      if (e instanceof ApiError && e.fields.length) return show(e.fields);
      throw e;
    }
    await onCreated();
  });

  const party = (kind: "recipients" | "contracts", rows: Row[], set: (rows: Row[]) => void, row: Row, i: number) => {
    const change = (part: Partial<Row>) => set(rows.map((r) => (r.key === row.key ? { ...r, ...part } : r)));
    const what = kind === "recipients" ? "Recipient" : "Contract";
    return (
      <li key={row.key}>
        <Field label={`${what} ${i + 1} name`} value={row.label} onChange={(e) => change({ label: e.target.value })} maxLength={40} autoComplete="off" placeholder={kind === "recipients" ? "Hotel supplier" : "Booking contract"} error={wrong(`${kind}.${i}.label`)} />
        <Field label={`${what} ${i + 1} address`} value={row.address} onChange={(e) => change({ address: e.target.value })} required autoComplete="off" spellCheck={false} placeholder="0x…" error={wrong(`${kind}.${i}.address`)} />
        {kind === "contracts" && (
          <MethodsField value={row.methods} onChange={(methods) => change({ methods })} label={`Contract ${i + 1} methods`}
            error={Object.entries(problems).find(([p]) => p.startsWith(`contracts.${i}.methods`))?.[1]} />
        )}
        {kind === "contracts" && <label className={styles.check}><input type="checkbox" checked={row.ask} onChange={(e) => change({ ask: e.target.checked })} />Ask me every time<span className="sr-only"> the agent calls contract {i + 1}</span></label>}
        {(kind === "contracts" || rows.length > 1) && <Button quiet onClick={() => set(rows.filter((r) => r.key !== row.key))}>Remove<span className="sr-only"> {what.toLowerCase()} {i + 1}</span></Button>}
      </li>
    );
  };

  return (
    <form className={styles.policyForm} onSubmit={(e) => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
      <p>{from ? "This makes a new version. What the agent already spent still counts against the new limits." : "Choose an agent and what it may spend. These rules are enforced by the wallet itself on Base Sepolia, even if the agent never talks to Wally."}</p>

      <FormSection title="Agent" hint="It signs with its own key, which stays with the agent.">
        {available.length > 0 && (
          <div className={styles.field}>
            <label htmlFor={ids.agent}>Which agent</label>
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
      </FormSection>

      <FormSection title="Tokens and limits" hint="Each limit applies to that token only. A period starts at a fixed time and then refills in full, so an agent could spend one limit just before the refill and another just after. A month means 30 days.">
        {symbols.map((s) => {
          const i = enabled.indexOf(s);
          return (
            <div key={s} className={styles.token}>
              <label className={styles.check}><input type="checkbox" checked={tokens[s].on} onChange={(e) => setTokens({ ...tokens, [s]: { ...tokens[s], on: e.target.checked } })} />{s}</label>
              {tokens[s].on && (
                <div className={styles.limits}>
                  {limitFields.map(([field, label]) => (
                    <Field key={field} label={label} aria-label={`${s} ${label.toLowerCase()}`} value={tokens[s][field]} onChange={(e) => setTokens({ ...tokens, [s]: { ...tokens[s], [field]: e.target.value } })}
                      inputMode="decimal" autoComplete="off" required={field === "perPayment" || field === "daily"} error={wrong(`tokens.${i}.${field}`)} />
                  ))}
                </div>
              )}
              {tokens[s].on && (
                <>
                  <label className={styles.check}><input type="checkbox" checked={tokens[s].ask} onChange={(e) => setTokens({ ...tokens, [s]: { ...tokens[s], ask: e.target.checked } })} />Ask me above a smaller amount<span className="sr-only"> of {s}</span></label>
                  {tokens[s].ask && (
                    <>
                      <p className={styles.muted}>The agent pays up to these amounts by itself. Above them, up to the limits above, it needs your signature for each payment. Enter 0 to approve every payment.</p>
                      <div className={styles.limits}>
                        {([["aloneEach", "perPayment", "Each payment without asking"], ["aloneDay", "daily", "Each day without asking"]] as const).map(([field, path, label]) => (
                          <Field key={field} label={label} aria-label={`${s} ${label.toLowerCase()}`} value={tokens[s][field]} onChange={(e) => setTokens({ ...tokens, [s]: { ...tokens[s], [field]: e.target.value } })}
                            inputMode="decimal" autoComplete="off" required error={wrong(`tokens.${i}.withoutApproval.${path}`)} />
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          );
        })}
        {wrong("tokens") && <p className={styles.error}>Choose at least one token.</p>}
      </FormSection>

      <FormSection title="Who it can pay" hint="The agent can only send money to these addresses.">
        <ul className={styles.rows}>{recipients.map((r, i) => party("recipients", recipients, setRecipients, r, i))}</ul>
        {recipients.length < MAX_RECIPIENTS && <Button quiet onClick={() => setRecipients([...recipients, blank()])}>Add a recipient</Button>}
      </FormSection>

      <FormSection title="Contracts it can call (optional)" hint="Most agents need none. The limits above do not cover what a contract does once called, and some contracts can be changed by their owners. Only add one you trust.">
        <ul className={styles.rows}>{contracts.map((c, i) => party("contracts", contracts, setContracts, c, i))}</ul>
        {contracts.length < MAX_METHODS && <Button quiet onClick={() => setContracts([...contracts, blank()])}>Add a contract</Button>}
        {wrong("contracts") && <p className={styles.error}>{wrong("contracts")}</p>}
      </FormSection>

      <FormSection title="When it ends" hint="After this the wallet refuses the agent, whatever is left of its limits.">
        <div className={styles.field}>
          <label htmlFor={ids.ends}>All access ends</label>
          <select id={ids.ends} name="ends" defaultValue={canKeep ? "keep" : "30"}>
            {canKeep && <option value="keep">{when(from.rules.expiresAt)} (no change)</option>}
            <option value="1">In 1 day</option><option value="7">In 7 days</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="364">In 1 year</option>
          </select>
          {wrong("expiresAt") && <p className={styles.error}>{wrong("expiresAt")}</p>}
        </div>
      </FormSection>

      <Message text={message} />
      <div className={styles.actions}>
        <Button type="submit" disabled={busy}>{busy ? "Preparing…" : "Review policy"}</Button>
        {onCancel && <Button quiet onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}

/** What a part of the rules is about on the left, and its fields on the right. */
function FormSection({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <fieldset aria-labelledby={id} aria-describedby={`${id}-hint`}>
      <div><h3 id={id}>{title}</h3><p id={`${id}-hint`}>{hint}</p></div>
      <div>{children}</div>
    </fieldset>
  );
}

function MethodsField({ label, value, onChange, error }: { label: string; value: string; onChange: (value: string) => void; error?: string }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <textarea id={id} rows={2} required spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} placeholder="claim(uint256)" aria-invalid={error ? true : undefined} aria-describedby={`${id}-hint`} />
      <p id={`${id}-hint`} className={error ? styles.error : undefined}>{error ? `This ${error}.` : "One on each line, written like claim(uint256)."}</p>
    </div>
  );
}
