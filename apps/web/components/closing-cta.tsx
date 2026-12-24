import { links } from "@/lib/links";
import { ButtonLink } from "./button-link";
import styles from "./closing-cta.module.css";
import { LandscapeBack } from "./landscape";

export function ClosingCta() {
  return (
    <section id="early-access" className={styles.closing}>
      <LandscapeBack />
      <div className={`wrap ${styles.copy}`}>
        <h2>Give your agents financial capabilities.</h2>
        <p>Keep the rules, permissions, and control in your hands.</p>
        <ButtonLink href={links.earlyAccess}>Get early access</ButtonLink>
        <small>Opens a public request on GitHub. There’s no waitlist form yet.</small>
      </div>
    </section>
  );
}
