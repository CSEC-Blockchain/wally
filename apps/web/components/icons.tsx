const paths = {
  check: "M3.5 8.5l3 3 6-7",
  clock: "M8 4.5V8l2.500 1.500M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z",
  cross: "M4.500 4.500l7 7M11.500 4.500l-7 7",
  arrow: "M3 8h10M9 4l4 4-4 4",
  out: "M4.5 11.5l7-7M5.5 4.5h6v6",
  menu: "M2.500 5.500h11M2.500 10.500h11",
  pen: "M3 13l.7-3L10.500 3.200l2.300 2.300L6 12.300 3 13z",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
