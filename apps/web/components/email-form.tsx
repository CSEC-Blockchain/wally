"use client";

import { useActionState } from "react";
import { type FormState, requestAccess, requestRemoval } from "@/app/actions";
import button from "./button-link.module.css";
import styles from "./email-form.module.css";

const idle: FormState = { status: "idle", message: "", email: "", useCase: "" };

export function EmailForm({ kind }: { kind: "access" | "removal" }) {
  const access = kind === "access";
  const [state, action, pending] = useActionState(access ? requestAccess : requestRemoval, idle);
  const failed = state.status === "error";
  const messageId = `${kind}-message`;

  return (
    <div className={styles.card}>
      {state.status !== "done" && (
        <form action={action}>
          <label htmlFor={`${kind}-email`}>Email</label>
          <input
            id={`${kind}-email`} name="email" type="email" autoComplete="email" placeholder="name@example.com"
            required maxLength={254} defaultValue={state.email} aria-describedby={messageId} aria-invalid={failed || undefined}
          />
          {access && (
            <>
              <label htmlFor="access-use-case">What will your agent pay for? <span>Optional</span></label>
              <textarea id="access-use-case" name="useCase" rows={2} maxLength={1000} defaultValue={state.useCase} />
            </>
          )}
          <div className={styles.trap} aria-hidden="true">
            <label>Website <input name="website" tabIndex={-1} autoComplete="off" /></label>
          </div>
          <button type="submit" disabled={pending} className={`${button.button} ${button.primary} ${button.md} ${styles.submit}`}>
            {pending ? "Sending…" : access ? "Get early access" : "Request removal"}
          </button>
        </form>
      )}
      <p id={messageId} role="status" className={failed ? styles.error : styles.done}>{state.message}</p>
    </div>
  );
}
