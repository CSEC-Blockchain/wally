const repo = "https://github.com/CSEC-Blockchain/wally";
const doc = (file: string) => `${repo}/blob/main/docs/${file}.md`;

export const links = {
  repo,
  sdk: doc("SDK"),
  api: doc("API"),
  architecture: doc("ARCHITECTURE"),
  security: doc("SECURITY"),
  example: `${repo}/tree/main/examples/agent-payment`,
  receiver: `${repo}/tree/main/examples/webhook-receiver`,
  policies: doc("POLICY-ENGINE"),
} as const;

export const navItems = [
  { label: "Product", href: "/#product" },
  { label: "How it works", href: "/#how-it-works" },
  { label: "Developers", href: "/#developers" },
  { label: "Pricing", href: "/#pricing" },
] as const;
