"use client";

import { useCallback, useId, useRef, useState } from "react";
import button from "@/components/button-link.module.css";
import { Icon, type IconName } from "@/components/icons";
import type { Wallet } from "@/lib/api";
import { explain, network } from "@/lib/browser-wallet";
import styles from "./dashboard.module.css";

export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Button({ quiet, danger, className = "", ...props }: React.ComponentProps<"button"> & { quiet?: boolean; danger?: boolean }) {
  return <button type="button" {...props} className={`${button.button} ${quiet ? button.quiet : button.primary} ${button.sm} ${styles.button} ${danger ? styles.danger : ""} ${quiet ? styles.quiet : ""} ${className}`} />;
}

export function Field({ label, hint, error, ...props }: React.ComponentProps<"input"> & { label: string; hint?: string; error?: string }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <input id={id} {...props} aria-invalid={error ? true : undefined} aria-describedby={hint || error ? `${id}-hint` : undefined} />
      {(hint || error) && <p id={`${id}-hint`} className={error ? styles.error : undefined}>{error ? `This ${error}.` : hint}</p>}
    </div>
  );
}

export function SelectField({ label, children, ...props }: React.ComponentProps<"select"> & { label: string }) {
  const id = useId();
  return <div className={styles.field}><label htmlFor={id}>{label}</label><select id={id} {...props}>{children}</select></div>;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={styles.copy} onClick={() => navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {})}>
      {copied ? "Copied" : "Copy"}<span className="sr-only"> {label}</span>
    </button>
  );
}

/** Text to paste into a terminal or a file. */
export const CodeBlock = ({ text, label }: { text: string; label: string }) => (
  <div className={styles.codeBlock}><pre tabIndex={0} aria-label={label}><code>{text}</code></pre><CopyButton text={text} label={label} /></div>
);

export const Message = ({ text }: { text: string }) => <p role="alert" className={styles.error}>{text}</p>;

/** Runs one action at a time and turns whatever goes wrong into a sentence. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const running = useRef(false);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true; setBusy(true); setMessage("");
    try { await action(); } catch (e) { setMessage(explain(e)); } finally { running.current = false; setBusy(false); }
  }, []);
  return { run, busy, message };
}

/** Replies can arrive out of order. Call this when a request starts; the result says whether its reply is still worth showing. */
export function useNewest() {
  const started = useRef(0);
  const shown = useRef<Record<string, number>>({});
  return useCallback(() => {
    const request = ++started.current;
    return (what: string) => {
      if (request < (shown.current[what] ?? 0)) return false;
      shown.current[what] = request;
      return true;
    };
  }, []);
}

const labels: Record<Wallet["status"], [string, string]> = {
  undeployed: ["Not deployed", "plain"], deploying: ["Deploying", "blue"], deployed: ["Deployed", "green"], deploy_failed: ["Deployment failed", "red"],
};
export const Status = ({ wallet }: { wallet: Wallet }) => <Pill tone={wallet.onChainProblem ? "red" : labels[wallet.status][1]}>{wallet.onChainProblem ? "Needs attention" : labels[wallet.status][0]}</Pill>;
/** The coloured sign beside a list item. The text next to it always says the same. */
const signs: Record<string, IconName> = { green: "check", amber: "clock", red: "cross", blue: "arrow", plain: "minus" };
export const Sign = ({ tone }: { tone: string }) => <span className={`${styles.sign} ${styles[tone]}`}><Icon name={signs[tone] ?? "minus"} /></span>;

/** A tile with the first letter of a name, in a colour that follows from the address, so two agents rarely look alike. */
export const Avatar = ({ name, address, large }: { name: string; address: string; large?: boolean }) => (
  <span className={`${styles.avatar} ${large ? styles.large : ""}`} style={{ "--hue": parseInt(address.slice(2, 8), 16) % 360 } as React.CSSProperties} aria-hidden="true">{[...name.trim()][0]?.toUpperCase() ?? "?"}</span>
);

export const Pill = ({ tone, children }: { tone: string; children: React.ReactNode }) => <span className={`${styles.pill} ${styles[tone]}`}>{children}</span>;

export function AddressLine({ address, label }: { address: string; label: string }) {
  return (
    <span className={styles.address}>
      <code>{address}</code>
      <CopyButton text={address} label={label} />
      <ExplorerLink path={`address/${address}`}>View<span className="sr-only"> {label} on the block explorer</span></ExplorerLink>
    </span>
  );
}

export const ExternalLink = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a className={styles.link} href={href} target="_blank" rel="noreferrer">{children}<Icon name="out" size={12} /></a>
);
export const ExplorerLink = ({ path, children }: { path: string; children: React.ReactNode }) => <ExternalLink href={`${network.explorer}/${path}`}>{children}</ExternalLink>;
