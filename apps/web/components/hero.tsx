import { BrandIcon } from "./brand-icon";
import { ButtonLink } from "./button-link";
import { Headline, MotionToggle } from "./headline";
import styles from "./hero.module.css";
import { LandscapeBack, LandscapeFront } from "./landscape";
import { ProductPreview } from "./product-preview";
import { CloudBank, Sky } from "./sky";

export function Hero() {
  return (
    <section className={styles.hero}>
      <Sky />
      <div className={`wrap ${styles.copy}`}>
        <Headline />
        <p>Programmable wallets that let AI agents move money autonomously, within limits you control.</p>
        <div className={styles.actions}>
          <ButtonLink href="#early-access" variant="light">Get early access</ButtonLink>
          <ButtonLink href="#product" variant="clear">Explore the product</ButtonLink>
        </div>
        <small>
          In development. Testnet preview planned for{" "}
          <span className={styles.network}><BrandIcon name="base" size={11} />Base Sepolia.</span>
          <MotionToggle />
        </small>
      </div>
      <div className={styles.scene}>
        <CloudBank tall />
        <LandscapeBack priority />
        <ProductPreview />
        <LandscapeFront />
      </div>
    </section>
  );
}
