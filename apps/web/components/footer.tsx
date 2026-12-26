import Link from "next/link";
import { links, navItems } from "@/lib/links";
import styles from "./footer.module.css";
import { Logo } from "./logo";

const developer = [
  { label: "TypeScript SDK", href: links.sdk },
  { label: "API reference", href: links.api },
  { label: "Architecture", href: links.architecture },
  { label: "Threat model", href: links.security },
];

export function Footer() {
  return (
    <footer className={styles.footer}>
      <div className={`wrap ${styles.grid}`}>
        <div className={styles.about}>
          <Logo />
          <p>The wallet layer for AI agents. Programmable stablecoin wallets with limits set by humans. In development.</p>
        </div>
        <nav aria-label="Product">
          <h2>Product</h2>
          <ul>{navItems.map((l) => <li key={l.href}><a href={l.href}>{l.label}</a></li>)}</ul>
        </nav>
        <nav aria-label="Developers">
          <h2>Developers</h2>
          <ul>{developer.map((l) => <li key={l.href}><a href={l.href} target="_blank" rel="noreferrer">{l.label}</a></li>)}</ul>
        </nav>
        <div>
          <h2>Social</h2>
          <ul>
            <li><a href={links.repo} target="_blank" rel="noreferrer">GitHub</a></li>
            <li><span>X (coming soon)</span></li>
            <li><span>Discord (coming soon)</span></li>
          </ul>
        </div>
      </div>
      <p className={`wrap ${styles.legal}`}>© {new Date().getFullYear()} Wally. USDC and Base marks belong to their owners, who are not affiliated with Wally. <Link href="/privacy">Privacy</Link></p>
    </footer>
  );
}
