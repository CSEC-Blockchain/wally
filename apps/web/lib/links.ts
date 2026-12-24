const repo = "https://github.com/CSEC-Blockchain/wally";
const doc = (file: string) => `${repo}/blob/main/docs/${file}.md`;

export const links = {
  repo,
  sdk: doc("SDK"),
  api: doc("API"),
  architecture: doc("ARCHITECTURE"),
  security: doc("SECURITY"),
  policies: doc("POLICY-ENGINE"),
  // There is no waitlist backend yet, so early access requests go to a public GitHub issue.
  earlyAccess: `${repo}/issues/new?title=${encodeURIComponent("Early access request")}&body=${encodeURIComponent(
    "What will your agent pay for?\n\n\n(This issue is public. Please do not include private details.)",
  )}`,
} as const;

export const navItems = [
  { label: "Product", href: "#product" },
  { label: "How it works", href: "#how-it-works" },
  { label: "Developers", href: "#developers" },
  { label: "Pricing", href: "#pricing" },
] as const;
