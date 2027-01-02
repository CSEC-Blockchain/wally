"use client";

import { useState } from "react";
import { formatUnits, parseUnits } from "viem";
import type { Transaction } from "@/lib/api";
import styles from "./dashboard.module.css";

const DAYS = 14, UNITS = 6; // both tokens have six decimals
const startOfDay = (time: number | string) => new Date(time).setHours(0, 0, 0, 0);
const dayBefore = (day: number, n: number) => { const d = new Date(day); d.setDate(d.getDate() - n); return d.getTime(); }; // not 24 hours, because clocks change
const label = (day: number) => new Date(day).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** What left the wallet on each day, in one token at a time. `more` means that older payments exist than the ones given, which were read at `now`. */
export function SpendChart({ payments, more, now }: { payments: Transaction[]; more: boolean; now: number }) {
  const paid = payments.filter((t) => t.status === "confirmed" && t.amount !== null && t.token !== null);
  const tokens = [...new Set(["USDC", ...paid.map((t) => t.token!)])];
  const [token, setToken] = useState("USDC");
  const today = startOfDay(now);
  // A day is shown only if all of its payments are here, so that no bar is too short.
  const oldest = more && payments.length ? startOfDay(payments.at(-1)!.createdAt) : 0;
  const days = Array.from({ length: DAYS }, (_, i) => dayBefore(today, DAYS - 1 - i)).filter((d) => d > oldest || d === today);
  const sums = days.map((day) => paid.filter((t) => t.token === token && startOfDay(t.createdAt) === day).reduce((sum, t) => sum + parseUnits(t.amount!, UNITS), 0n));
  const highest = sums.reduce((a, b) => (b > a ? b : a), 0n), total = sums.reduce((a, b) => a + b, 0n);
  const show = (units: bigint) => `${formatUnits(units, UNITS)} ${token}`;

  return (
    <>
      <div className={styles.head}>
        <h2 id="spend-heading">Paid out</h2>
        {tokens.length > 1 && (
          <div className={styles.segments} role="group" aria-label="Token">
            {tokens.map((t) => <button key={t} type="button" aria-pressed={t === token} onClick={() => setToken(t)}>{t}</button>)}
          </div>
        )}
      </div>
      <p className={`${styles.figure} num`}>{formatUnits(total, UNITS)} <span>{token} {days.length > 1 ? `in the last ${days.length} days` : "today"}</span></p>
      <div className={styles.chart} aria-hidden="true">
        <div className={styles.scale}><span>{highest > 0n ? formatUnits(highest, UNITS) : ""}</span></div>
        <div className={styles.bars}>
          {days.map((day, i) => (
            <div key={day} className={styles.column}>
              <i style={{ height: highest ? `${Number((sums[i]! * 1000n) / highest) / 10}%` : 0 }} data-empty={sums[i] === 0n || undefined} />
              <span className={styles.tip}><strong className="num">{show(sums[i]!)}</strong>{label(day)}</span>
            </div>
          ))}
        </div>
        <div className={styles.dates}><span>{label(days[0]!)}</span>{days.length > 1 && <span>Today</span>}</div>
      </div>
      <table className="sr-only">
        <caption>Paid out each day, in {token}</caption>
        <thead><tr><th>Day</th><th>Amount</th></tr></thead>
        <tbody>{days.map((day, i) => <tr key={day}><td>{label(day)}</td><td>{show(sums[i]!)}</td></tr>)}</tbody>
      </table>
    </>
  );
}
