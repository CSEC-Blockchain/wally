export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden="true">
      <rect width="28" height="28" rx="8" fill="#1d4d38" />
      <path
        d="M5.5 10.5c1.8 5.2 3.4 7.6 5 7.6 2 0 2.2-5.6 3.7-5.6s1.7 5.6 3.6 5.6c1.7 0 3.2-2.8 4.7-8.6"
        fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}

export function Logo() {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 9, fontSize: 19, fontWeight: 600, letterSpacing: "-0.035em" }}>
      <LogoMark />
      Wally
    </span>
  );
}
