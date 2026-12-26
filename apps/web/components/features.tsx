import { links } from "@/lib/links";
import styles from "./features.module.css";
import { BrandIcon } from "./brand-icon";
import { Icon } from "./icons";

function WalletsArt() {
  const wallets = [
    { name: "Research agent", balance: "412.60", tone: styles.blue },
    { name: "Travel agent", balance: "1,250.00", tone: styles.green },
    { name: "Support agent", balance: "86.15", tone: styles.amber },
  ];
  return (
    <ul className={styles.wallets}>
      {wallets.map((w) => (
        <li key={w.name}>
          <i className={w.tone}>{w.name[0]}</i>
          <span>{w.name}</span>
          <BrandIcon name="usdc" size={17} /><b className="num">{w.balance}</b>
        </li>
      ))}
    </ul>
  );
}

function PolicyArt() {
  return (
    <div className={styles.limits}>
      <div className={styles.limitLabels}><span>Agent pays alone</span><span>You decide</span></div>
      <div className={styles.track}><span /><i /></div>
      <div className={`${styles.limitValues} num`}><span>0</span><b>25.00</b><span>150.00</span></div>
    </div>
  );
}

function ApprovalArt() {
  return (
    <div className={styles.sign}>
      <small>Market dataset</small>
      <p className="num"><BrandIcon name="usdc" size={28} />84.00 <span>USDC</span></p>
      <div className={styles.signature}>
        <svg viewBox="0 0 200 48" aria-hidden="true">
          <path d="M8 34c14-22 24-30 27-24 4 8-16 26-10 28 8 2 18-26 25-24 6 2-8 22-1 23 8 1 14-19 21-18 5 1-5 16 2 17 10 1 14-14 24-15 8-1 4 12 14 12 16 0 28-10 78-12" />
        </svg>
        <small>Signed by the wallet owner</small>
      </div>
    </div>
  );
}

function HistoryArt() {
  const events = [
    { time: "14:02:11", text: "Payment requested", tone: styles.dot },
    { time: "14:02:11", text: "Above the limit per payment", tone: styles.dotAmber },
    { time: "14:03:40", text: "Approved by owner", tone: styles.dotGreen },
    { time: "14:03:46", text: "Confirmed on-chain", tone: styles.dotGreen },
  ];
  return (
    <ol className={styles.history}>
      {events.map((e) => <li key={e.text}><i className={e.tone} /><time>{e.time}</time><span>{e.text}</span></li>)}
    </ol>
  );
}

const features = [
  { title: "Programmable wallets", text: "Dedicated stablecoin wallets for AI agents. Each one stays under its human owner’s control.", art: <WalletsArt /> },
  { title: "Spending policies", text: "Define limits, permissions, and transaction rules, down to who an agent can pay and how much.", art: <PolicyArt /> },
  { title: "Human approvals", text: "Keep sensitive transactions under human control. Larger payments wait for the owner’s signature.", art: <ApprovalArt /> },
  { title: "Transaction monitoring", text: "Track activity with a clear, auditable history: what was asked, what was decided, and why.", art: <HistoryArt /> },
];

export function Features() {
  return (
    <section id="product" className={`wrap ${styles.features}`}>
      <div className={`reveal ${styles.intro}`}>
        <h2>Freedom to spend, inside a fence you build.</h2>
        <p className="lead">Four building blocks, designed to work together. All are in development.</p>
      </div>
      <div className={styles.grid}>
        {features.map((f) => (
          <article key={f.title} className={`reveal ${styles.tile}`}>
            <div className={styles.art} aria-hidden="true">{f.art}</div>
            <h3>{f.title}</h3>
            <p>{f.text}</p>
          </article>
        ))}
      </div>
      <a className={styles.more} href={links.policies} target="_blank" rel="noreferrer">
        See which limits the contract enforces, and which it doesn’t <Icon name="out" />
      </a>
    </section>
  );
}
