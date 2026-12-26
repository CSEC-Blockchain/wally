import { BrandIcon } from "./brand-icon";
import styles from "./headline.module.css";

/*
 * The icons act out one payment on a shared eight-second loop:
 * the coin turns, the agent takes a new task, and a payment passes its limit, waits, and is approved.
 */
const tasks = [
  { name: "research", path: "M10.500 17a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM20 20l-4.800-4.800" },
  { name: "travel", path: "M20.500 3.500L3 10.200l6.800 3 3 6.800zM20.500 3.500L9.800 13.200" },
  { name: "support", path: "M4 6.500A2.500 2.500 0 0 1 6.500 4h11A2.500 2.500 0 0 1 20 6.500v7a2.500 2.500 0 0 1-2.500 2.500H11l-4.500 4v-4A2.500 2.500 0 0 1 4 13.500z" },
  { name: "code", path: "M8 7l-5 5 5 5M16 7l5 5-5 5" },
];

function Stroke({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.100" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

function Coin() {
  return (
    <span className={`${styles.icon} ${styles.coin}`} aria-hidden="true">
      <span>
        {[-2, -1, 0, 1, 2].map((z) => <i key={z} style={{ "--z": z } as React.CSSProperties} />)}
        <b />
        <BrandIcon name="usdc" size={96} />
        <BrandIcon name="usdc" size={96} />
      </span>
    </span>
  );
}

function AgentTile() {
  // The first task repeats at the end so the roll can restart unseen.
  return (
    <span className={`${styles.icon} ${styles.agent}`} aria-hidden="true">
      <span className={styles.reel}>
        {[...tasks, tasks[0]].map((t, i) => <span key={i} className={styles[t.name]}><Stroke d={t.path} /></span>)}
      </span>
    </span>
  );
}

function LimitSwitch() {
  return (
    <span className={`${styles.icon} ${styles.limit}`} aria-hidden="true">
      <span className={styles.track}>
        <i className={styles.within} /><i className={styles.over} /><i className={styles.mark} /><i className={styles.ok} />
      </span>
      <span className={styles.knob}><Stroke d="M6 12.500l4 4 8-9" /></span>
    </span>
  );
}

export function Headline() {
  return (
    <h1 className={styles.headline}>
      <span className={styles.line}>Money <Coin /> for <AgentTile /> agents.</span>{" "}
      <span className={`${styles.line} ${styles.second}`}>Rules <LimitSwitch /> for humans.</span>
    </h1>
  );
}

/** Lets visitors stop the loop. Works without JavaScript through :has() in hero.module.css. */
export function MotionToggle() {
  return (
    <label className={styles.toggle}>
      <input type="checkbox" data-pause-motion />
      <span className="sr-only">Pause headline animation</span>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path className={styles.pause} d="M5.500 4v8M10.500 4v8" /><path className={styles.play} d="M5.500 3.800v8.400L12 8z" /></svg>
    </label>
  );
}
