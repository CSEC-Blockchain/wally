"use client";

import { useCallback, useEffect, useState } from "react";
import { type Delivery, type Webhook, type WebhookEvent, ApiError, api, listUpTo } from "@/lib/api";
import { explain } from "@/lib/browser-wallet";
import { links } from "@/lib/links";
import { Button, CodeBlock, ExternalLink, Field, Message, Pill, useAction, useNewest, when } from "./parts";
import styles from "./dashboard.module.css";

const events: [WebhookEvent, string][] = [
  ["transaction.updated", "A payment changes status"], ["approval.created", "An agent asks for your approval"], ["approval.decided", "A request is approved, rejected or runs out"],
  ["wallet.updated", "A wallet or an agent's access changes"], ["policy.activated", "A spending policy comes into force"],
  ["wallet.alert", "Something needs your attention"], ["service.alert", "Wally itself has a problem, such as little gas left"],
];
const problems: Record<string, string> = {
  unexpected_status: "The receiver answered with an error", timeout: "No answer within 10 seconds", connection_failed: "Could not connect securely",
  address_not_allowed: "The address no longer leads to the public internet", secret_unreadable: "Wally can no longer read this webhook's secret. Delete it and add it again",
};
const labels: Record<Delivery["status"], [string, string]> = { pending: ["Waiting", "blue"], delivered: ["Delivered", "green"], failed: ["Failed", "red"], cancelled: ["Cancelled", "plain"] };
export const isMissing = (e: unknown) => e instanceof ApiError && e.status === 404;

export function Webhooks() {
  const [webhooks, setWebhooks] = useState<Webhook[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<string | null>(null); // kept in memory only, until the owner closes it
  const load = useCallback(() => api<{ data: Webhook[] }>("GET", "/webhooks").then(
    ({ data }) => { setWebhooks(data); setError(""); },
    (e) => setError(isMissing(e) ? "This Wally server does not have webhooks yet." : explain(e))), []);
  useEffect(() => { const first = setTimeout(load, 0); return () => clearTimeout(first); }, [load]);

  return (
    <div className={styles.detail}>
      <header className={styles.title}><h1>Webhooks</h1></header>
      <section className={styles.card} aria-label="Add a webhook">
        <p>Wally can tell your own program when something happens, by sending a signed message to a web address you choose. Messages carry IDs and statuses, never keys.</p>
        {secret ? (
          <div className={styles.step}>
            <h3>Copy this now</h3>
            <p>Your program needs this secret to check that a message really came from Wally. It is shown only once.</p>
            <CodeBlock label="webhook secret" text={`WALLY_WEBHOOK_SECRET=${secret}`} />
            <p><ExternalLink href={links.receiver}>See an example that checks it</ExternalLink></p>
            <Button onClick={() => setSecret(null)}>I have saved it</Button>
          </div>
        ) : webhooks && (adding || !webhooks.length
          ? <AddWebhook onCancel={webhooks.length ? () => setAdding(false) : undefined} onAdded={async (made) => { setSecret(made.secret); setAdding(false); await load(); }} />
          : <Button onClick={() => setAdding(true)}>Add webhook</Button>)}
        {!webhooks && !error && <p className={styles.muted} role="status">Loading…</p>}
        <Message text={error} />
      </section>
      {webhooks?.map((w) => <WebhookCard key={w.id} webhook={w} onChanged={load} />)}
    </div>
  );
}

function AddWebhook({ onAdded, onCancel }: { onAdded: (made: Webhook & { secret: string }) => Promise<void>; onCancel?: () => void }) {
  const { run, busy, message } = useAction();
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      void run(async () => {
        const chosen = form.getAll("event");
        if (!chosen.length) throw new ApiError(0, "no_events", "Choose at least one event.");
        await onAdded(await api("POST", "/webhooks", { url: String(form.get("url")).trim(), events: chosen }));
      });
    }}>
      <Field label="Web address" name="url" type="url" placeholder="https://example.com/wally" required maxLength={2000} pattern="https://.+" title="An address that starts with https://" autoComplete="off" spellCheck={false} />
      <fieldset className={styles.choices}>
        <legend>Tell me when</legend>
        {events.map(([type, label]) => <label key={type} className={styles.check}><input type="checkbox" name="event" value={type} defaultChecked />{label}</label>)}
      </fieldset>
      <div className={styles.actions}>
        <Button type="submit" disabled={busy}>{busy ? "Adding…" : "Add webhook"}</Button>
        {onCancel && <Button quiet onClick={onCancel}>Cancel</Button>}
      </div>
      <Message text={message} />
    </form>
  );
}

function WebhookCard({ webhook, onChanged }: { webhook: Webhook; onChanged: () => Promise<void> }) {
  const { run, busy, message } = useAction();
  const [list, setList] = useState<{ data: Delivery[]; more: boolean } | null>(null);
  const [count, setCount] = useState(5);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const newest = useNewest();
  const load = useCallback(async () => {
    const isNewest = newest();
    await listUpTo<Delivery>(`/webhooks/${webhook.id}/deliveries`, count).then((l) => { if (isNewest("list")) { setList(l); setError(""); } }, (e) => { if (isNewest("list")) setError(explain(e)); });
  }, [webhook.id, count, newest]);
  // Often only while a message is about to go out, not while it waits hours for its next attempt.
  const soon = list?.data.some((d) => d.status === "pending" && d.attempts === 0) ?? false;
  useEffect(() => {
    const first = setTimeout(load, 0), timer = setInterval(load, soon ? 2_000 : 20_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [load, soon]);

  return (
    <section className={styles.card} aria-label={`Webhook to ${webhook.url}`}>
      <h2 className={styles.wrap}>{webhook.url}</h2>
      <p className={styles.muted}>{events.filter(([type]) => webhook.events.includes(type)).map(([, label]) => label).join(". ")}. Added {when(webhook.createdAt)}.</p>
      {confirming ? (
        <div className={styles.step}>
          <p>Wally stops sending to this address at once, and messages that are still waiting are dropped.</p>
          <div className={styles.actions}>
            <Button danger disabled={busy} onClick={() => run(async () => { await api("DELETE", `/webhooks/${webhook.id}`); await onChanged(); })}>Delete for good</Button>
            <Button quiet disabled={busy} onClick={() => setConfirming(false)}>Keep it</Button>
          </div>
        </div>
      ) : (
        <div className={styles.actions}>
          <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/webhooks/${webhook.id}/test`); await load(); })}>Send a test</Button>
          <Button quiet onClick={() => setConfirming(true)}>Delete</Button>
        </div>
      )}
      <h3 className={styles.sub}>Recent messages</h3>
      {!list ? !error && <p className={styles.muted} role="status">Loading…</p> : !list.data.length ? <p className={styles.muted}>Nothing has been sent yet.</p> : (
        <ul className={styles.keys}>
          {list.data.map((d) => (
            <li key={d.id}>
              <div>
                <code>{d.type}</code> <Pill tone={labels[d.status][1]}>{labels[d.status][0]}</Pill>
                <p className={styles.muted}>
                  {when(d.createdAt)}{d.error && `. ${problems[d.error] ?? "It could not be delivered"}${d.responseCode ? ` (${d.responseCode})` : ""}`}
                  {d.status === "pending" && d.attempts > 0 && d.nextAttemptAt && `. Next try ${when(d.nextAttemptAt)}`}
                </p>
              </div>
              {d.status === "failed" && <Button quiet disabled={busy} onClick={() => run(async () => { await api("POST", `/webhook-deliveries/${d.id}/resend`); await load(); })}>Send again</Button>}
            </li>
          ))}
        </ul>
      )}
      {list?.more && <Button quiet onClick={() => setCount((n) => n + 20)}>Show more<span className="sr-only"> messages</span></Button>}
      <Message text={message || error} />
    </section>
  );
}
