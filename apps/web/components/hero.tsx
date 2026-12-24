import { ButtonLink } from "./button-link";
import styles from "./hero.module.css";
import { LandscapeBack, LandscapeFront } from "./landscape";
import { ProductPreview } from "./product-preview";

export function Hero() {
  return (
    <section className={styles.hero}>
      <div className={`wrap ${styles.copy}`}>
        <h1>
          Money for agents.
          <span>Rules for humans.</span>
        </h1>
        <p>Programmable wallets that let AI agents move money autonomously, within limits you control.</p>
        <div className={styles.actions}>
          <ButtonLink href="#early-access">Get early access</ButtonLink>
          <ButtonLink href="#product" variant="quiet">Explore the product</ButtonLink>
        </div>
        <small>In development. Testnet preview planned for Base Sepolia.</small>
      </div>
      <div className={styles.scene}>
        <LandscapeBack priority />
        <ProductPreview />
        <LandscapeFront />
      </div>
    </section>
  );
}
