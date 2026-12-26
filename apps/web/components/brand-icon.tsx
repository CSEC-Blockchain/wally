import Image from "next/image";

// Unmodified marks from their owners:
// usdc.svg        github.com/circlefin/arc-commerce  public/usdc-logo.svg
// base-square.svg github.com/base/brand-kit          logo/TheSquare/Digital/Base_square_blue.svg
const sources = { usdc: "/usdc.svg", base: "/base-square.svg" } as const;

export function BrandIcon({ name, size = 16, className }: { name: keyof typeof sources; size?: number; className?: string }) {
  return <Image src={sources[name]} alt="" width={size} height={size} unoptimized className={className} style={{ flex: "none" }} />;
}
