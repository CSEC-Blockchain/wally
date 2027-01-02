import Image from "next/image";
import back from "@/public/landscape-back.webp";
import front from "@/public/landscape-front.webp";
import styles from "./landscape.module.css";

/** Decorative scenery in two layers. Anything between them appears to stand in the grass. */
export function LandscapeBack({ priority = false }: { priority?: boolean }) {
  return <Image src={back} alt="" sizes="max(100vw, 1100px)" preload={priority} className={`${styles.layer} ${styles.back}`} />;
}

export function LandscapeFront() {
  return <Image src={front} alt="" sizes="max(100vw, 1100px)" className={`${styles.layer} ${styles.front}`} />;
}
