import { type Hex, getAddress, isAddress, isHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Settings, WallyError } from "./wally";

const need = (name: string, ok: (value: string) => boolean, hint: string) => {
  const value = process.env[name]?.trim();
  if (!value || !ok(value)) throw new Error(`${name} is ${value ? "not valid" : "missing"} in examples/agent-payment/.env. ${hint}`); // never print the value
  return value;
};
const fromDashboard = "The dashboard shows it on the agent's page.";

export const readSettings = (): Settings => ({
  signer: privateKeyToAccount(need("AGENT_SIGNER_KEY", (v) => isHex(v) && v.length === 66, "Run `pnpm --filter @wally/example-agent new-key` to make one.") as Hex),
  url: need("WALLY_URL", (v) => URL.canParse(v), fromDashboard).replace(/\/$/, ""),
  apiKey: need("WALLY_AGENT_KEY", (v) => v.startsWith("wly_agt_"), "Create an API key on the agent's page in the dashboard."),
  walletId: need("WALLY_WALLET_ID", (v) => v.startsWith("wal_"), fromDashboard),
  walletAddress: getAddress(need("WALLY_WALLET_ADDRESS", (v) => isAddress(v), fromDashboard)),
});

/** Prints a problem as one readable line and fails the command. */
export async function run(main: () => Promise<void>) {
  try { await main(); } catch (e) {
    console.error(e instanceof WallyError && e.requestId ? `${e.message} (${e.code}, ${e.requestId})` : e instanceof Error ? e.message : e);
    process.exitCode = 1;
  }
}
