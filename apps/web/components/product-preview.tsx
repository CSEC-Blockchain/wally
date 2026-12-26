"use client";

import { useState } from "react";
import { BrandIcon } from "./brand-icon";
import { Icon, type IconName } from "./icons";
import { LogoMark } from "./logo";
import styles from "./product-preview.module.css";

/*
 * Conceptual preview with sample data. The numbers follow the policy rules in docs/POLICY-ENGINE.md:
 * 18.50 + 6.25 + 9.75 = 34.50 spent of the agent's daily 100, and a payment approved by the owner
 * reduces the balance but not the agent's daily budget.
 */
type Status = "approved" | "pending" | "rejected";
type Decision = "waiting" | "approved" | "declined";

const statusStyle: Record<Status, { icon: IconName; label: string }> = {
  approved: { icon: "check", label: "Approved" },
  pending: { icon: "clock", label: "Needs approval" },
  rejected: { icon: "cross", label: "Rejected" },
};

const activity: { name: string; detail: string; amount: string; status: Status }[] = [
  { name: "Compute credits", detail: "6 min ago", amount: "18.50", status: "approved" },
  { name: "0x9f3a…c21e", detail: "Recipient not on the list", amount: "40.00", status: "rejected" },
  { name: "Web search API", detail: "22 min ago", amount: "6.25", status: "approved" },
  { name: "Document parsing", detail: "41 min ago", amount: "9.75", status: "approved" },
];

function Row({ name, detail, amount, status }: (typeof activity)[number]) {
  const { icon, label } = statusStyle[status];
  return (
    <li className={styles.row}>
      <span className={`${styles.badge} ${styles[status]}`}><Icon name={icon} /></span>
      <span className={styles.rowMain}>
        <span>{name}</span>
        <small>{detail}</small>
      </span>
      <span className={styles.rowEnd}>
        <span className={`num ${styles.amount} ${status === "rejected" ? styles.struck : ""}`}><BrandIcon name="usdc" size={15} />{amount}</span>
        <small className={styles[`${status}Text`]}>{label}</small>
      </span>
    </li>
  );
}

export function ProductPreview() {
  const [decision, setDecision] = useState<Decision>("waiting");
  const paid = decision === "approved";

  return (
    <div className={styles.stage} role="group" aria-label="Concept preview of the Wally dashboard, with sample data">
      <div className={`${styles.panel} ${styles.wallet}`}>
        <div className={styles.head}>
          <span className={styles.avatar}>R</span>
          <span>
            <span>Research agent</span>
            <small className={styles.mono}>0x4b1c…88fe</small>
          </span>
        </div>
        <small>Wallet balance</small>
        <p className={`${styles.balance} num`} key={String(paid)}>
          <BrandIcon name="usdc" size={30} />{paid ? "328.60" : "412.60"} <span>USDC</span>
        </p>
        <div className={styles.meterLabel}><small>Spent today</small><small className="num">34.50 of 100</small></div>
        <div className={styles.meter}><span /></div>
        <div className={styles.owner}><small>Owner</small><small>You</small></div>
      </div>

      <div className={styles.center}>
        <div className={`${styles.notice} ${styles[decision]}`} aria-live="polite">
          <span className={`${styles.badge} ${paid ? styles.approved : decision === "declined" ? styles.rejected : styles.pending}`}>
            <Icon name={paid ? "check" : decision === "declined" ? "cross" : "clock"} />
          </span>
          {decision === "waiting" ? (
            <>
              <p><strong>84.00 USDC needs your approval</strong><small>Above the 25.00 limit per payment</small></p>
              <div className={styles.noticeActions}>
                <button type="button" onClick={() => setDecision("declined")}>Decline</button>
                <button type="button" className={styles.approve} onClick={() => setDecision("approved")}>Approve</button>
              </div>
            </>
          ) : (
            <>
              <p>
                <strong>{paid ? "You approved 84.00 USDC" : "You declined 84.00 USDC"}</strong>
                <small>{paid ? "Paid to Market dataset" : "No funds moved"}</small>
              </p>
              <div className={styles.noticeActions}>
                <button type="button" onClick={() => setDecision("waiting")}>Reset</button>
              </div>
            </>
          )}
        </div>

        <div className={`${styles.panel} ${styles.activity}`}>
          <div className={styles.activityHead}>
            <LogoMark size={22} />
            <span>Activity</span>
            <small className={styles.concept}>Concept preview, sample data</small>
          </div>
          <ul>
            <Row
              name="Market dataset"
              detail={decision === "waiting" ? "1 min ago" : paid ? "Approved by you" : "Declined by you"}
              amount="84.00"
              status={decision === "waiting" ? "pending" : paid ? "approved" : "rejected"}
            />
            {activity.map((item) => <Row key={item.name} {...item} />)}
          </ul>
        </div>
      </div>

      <div className={`${styles.panel} ${styles.policy}`}>
        <div className={styles.policyHead}><span>Spending policy</span><small className={styles.active}>Active</small></div>
        <dl>
          <div><dt>Per payment</dt><dd className="num">25.00</dd></div>
          <div><dt>Per day</dt><dd className="num">100.00</dd></div>
          <div><dt>Approved recipients</dt><dd className="num">4</dd></div>
          <div><dt>Above a limit</dt><dd>Ask me</dd></div>
          <div><dt>Unknown recipient</dt><dd>Reject</dd></div>
        </dl>
      </div>
    </div>
  );
}
