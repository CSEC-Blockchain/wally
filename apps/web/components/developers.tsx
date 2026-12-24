import { links } from "@/lib/links";
import { ButtonLink } from "./button-link";
import styles from "./developers.module.css";
import { Icon } from "./icons";

export function Developers() {
  return (
    <section id="developers" className={styles.section}>
      <div className={`wrap ${styles.grid}`}>
        <div>
          <h2>Built for developers building autonomous agents.</h2>
          <p>
            Wally is designed to fit into the code you already have, through an HTTP API and a TypeScript SDK. Your agent asks for a payment. The wallet’s rules decide.
          </p>
          <ButtonLink href={links.sdk} variant="light">Explore developer docs <Icon name="out" /></ButtonLink>
        </div>
        <figure className={styles.code}>
          <pre tabIndex={0} aria-label="Example payment request"><code>
            <i>const</i> result = <i>await</i> wally.transactions.<u>request</u>({"{"}{"\n"}
            {"  "}walletId: <s>&quot;agent-wallet&quot;</s>,{"\n"}
            {"  "}to: <s>&quot;0x...&quot;</s>,{"\n"}
            {"  "}token: <s>&quot;USDC&quot;</s>,{"\n"}
            {"  "}amount: <s>&quot;10&quot;</s>,{"\n"}
            {"}"});
          </code></pre>
          <figcaption>Proposed syntax. The SDK is not released yet.</figcaption>
        </figure>
      </div>
      <ul className={`wrap ${styles.docs}`}>
        {[
          ["API reference", "Endpoints, errors and webhooks", links.api],
          ["Architecture", "Components and trust boundaries", links.architecture],
          ["Threat model", "What we protect against, and what we don’t", links.security],
        ].map(([title, text, href]) => (
          <li key={title}>
            <a href={href} target="_blank" rel="noreferrer"><span>{title} <Icon name="out" /></span><small>{text}</small></a>
          </li>
        ))}
      </ul>
    </section>
  );
}
