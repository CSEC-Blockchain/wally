import styles from "./pricing.module.css";

export function Pricing() {
  return (
    <section id="pricing" className={`wrap ${styles.pricing}`}>
      <h2>Pricing isn’t set yet.</h2>
      <p className="lead">
        The first preview is planned for a test network, where the stablecoins have no real value. We’ll publish pricing before Wally handles real money.
      </p>
    </section>
  );
}
