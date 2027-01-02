import styles from "./button-link.module.css";

type Props = React.ComponentProps<"a"> & { variant?: "primary" | "quiet" | "light" | "clear"; size?: "md" | "sm" };

export function ButtonLink({ variant = "primary", size = "md", className = "", ...props }: Props) {
  const external = props.href?.startsWith("http");
  return (
    <a
      {...props}
      {...(external && { target: "_blank", rel: "noreferrer" })}
      className={`${styles.button} ${styles[variant]} ${styles[size]} ${className}`}
    />
  );
}
