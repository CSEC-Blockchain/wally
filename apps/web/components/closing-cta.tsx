import Link from "next/link";
import styles from "./closing-cta.module.css";
import { EmailForm } from "./email-form";
import { LandscapeBack } from "./landscape";

export function ClosingCta() {
  return (
    <section id="early-access" className={styles.closing}>
      <LandscapeBack />
      <div className={`wrap ${styles.copy}`}>
        <h2>Give your agents financial capabilities.</h2>
        <p>Keep the rules, permissions, and control in your hands.</p>
        <EmailForm kind="access" />
        <small>Your details stay private. <Link href="/privacy">What we store, and how to remove it</Link></small>
      </div>
    </section>
  );
}
