"use client";

import Link from "next/link";
import { useRef } from "react";
import { navItems } from "@/lib/links";
import { ButtonLink } from "./button-link";
import { Icon } from "./icons";
import { Logo } from "./logo";
import styles from "./nav.module.css";

export function Nav() {
  const menu = useRef<HTMLDivElement>(null);
  const close = () => menu.current?.hidePopover();

  return (
    <header className={styles.header}>
      <nav className={`wrap ${styles.nav}`} aria-label="Main">
        <Link href="/#top" aria-label="Wally home"><Logo /></Link>
        <ul className={styles.links}>
          {navItems.map((item) => <li key={item.href}><a href={item.href}>{item.label}</a></li>)}
        </ul>
        <div className={styles.actions}>
          <button type="button" className={styles.login} popoverTarget="login-note">Log in</button>
          <ButtonLink href="/#early-access" size="sm">Get early access</ButtonLink>
          <button type="button" className={styles.menuButton} popoverTarget="mobile-menu" aria-label="Menu">
            <Icon name="menu" size={20} />
          </button>
        </div>
      </nav>

      <div id="login-note" popover="auto" className={styles.note}>
        <strong>Accounts aren’t open yet</strong>
        <p>Wally is still being built, so there is nothing to log in to. Early access is the way in.</p>
      </div>

      <div id="mobile-menu" popover="auto" ref={menu} className={styles.menu}>
        <ul>
          {navItems.map((item) => <li key={item.href}><a href={item.href} onClick={close}>{item.label}</a></li>)}
          <li><button type="button" popoverTarget="login-note">Log in</button></li>
        </ul>
      </div>
    </header>
  );
}
