import styles from "./problem.module.css";

const options = [
  { name: "A private key", verdict: "No limits at all.", detail: "Whoever holds the key can spend everything, including an agent that has been tricked." },
  { name: "Rules in the prompt", verdict: "Only a suggestion.", detail: "One mistake or one malicious web page, and the agent can talk itself past them." },
  { name: "Rules in the wallet", verdict: "Checked before money moves.", detail: "The wallet itself is designed to refuse a payment outside the limits, whatever the agent decides.", wally: true },
];

export function Problem() {
  return (
    <section className={`wrap ${styles.problem}`}>
      <div className={`reveal ${styles.intro}`}>
        <h2>AI agents can think. But can they spend safely?</h2>
        <p className="lead">
          Agents already research, book and buy on our behalf. Giving one access to money usually means giving it access to all of it.
        </p>
      </div>
      <dl className="reveal">
        {options.map((o) => (
          <div key={o.name} className={o.wally ? styles.wally : undefined}>
            <dt>{o.name}</dt>
            <dd><strong>{o.verdict}</strong> {o.detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
