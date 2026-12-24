import styles from "./how-it-works.module.css";

// x and y are percentages of the hill line's box, so each marker sits exactly on the curve.
const steps = [
  { title: "Create an agent wallet", text: "One wallet per agent, owned by you.", x: 0, y: 80 },
  { title: "Fund it with stablecoins", text: "Add only what the agent should have.", x: 25, y: 44 },
  { title: "Define its financial permissions", text: "Set limits, recipients and approvals.", x: 50, y: 62 },
  { title: "Let the agent transact", text: "It pays on its own, within those rules.", x: 75, y: 20 },
];

export function HowItWorks() {
  return (
    <section id="how-it-works" className={styles.how}>
      <div className="wrap">
        <h2 className="reveal">From new wallet to first payment.</h2>
        <div className={styles.flow}>
          <svg className={styles.hill} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path className={styles.fill} d="M0 80C9 80 16 44 25 44S41 62 50 62 66 20 75 20 91 40 100 34V100H0Z" />
            <path className={styles.line} d="M0 80C9 80 16 44 25 44S41 62 50 62 66 20 75 20 91 40 100 34" />
          </svg>
          <ol>
            {steps.map((s, i) => (
              <li key={s.title}>
                <span className={styles.marker} style={{ "--x": s.x / 100, "--y": s.y / 100 } as React.CSSProperties}>{i + 1}</span>
                <h3>{s.title}</h3>
                <p>{s.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
