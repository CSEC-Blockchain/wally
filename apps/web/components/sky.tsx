import Image from "next/image";
import puffA from "@/public/clouds/puff-a.webp";
import puffB from "@/public/clouds/puff-b.webp";
import puffC from "@/public/clouds/puff-c.webp";
import styles from "./sky.module.css";

/** The hero's sky, with two small clouds beside the headline. */
export function Sky() {
  return (
    <div className={styles.sky} aria-hidden="true">
      <Image src={puffB} alt="" sizes="27vw" className={`${styles.cloud} ${styles.highLeft}`} />
      <Image src={puffC} alt="" sizes="23vw" className={`${styles.cloud} ${styles.highRight}`} />
    </div>
  );
}

/** Clouds behind the product preview. They start where the scene starts, so they never drift under the copy. */
export function CloudBank() {
  return (
    <div className={styles.clouds} aria-hidden="true">
      <Image src={puffA} alt="" sizes="46vw" className={`${styles.cloud} ${styles.towerLeft}`} />
      <Image src={puffB} alt="" sizes="46vw" className={`${styles.cloud} ${styles.towerRight}`} />
      <div className={styles.bank}><i /></div>
      <div className={`${styles.bank} ${styles.horizon}`}><i /></div>
    </div>
  );
}
