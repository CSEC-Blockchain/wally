import { isAddressEqual } from "viem";
import { readSettings, run } from "./settings";
import { WallyError, createWally } from "./wally";

type Wallet = { name: string; address: `0x${string}` };
type Limit = { window: string; limit: string; available: string };
type Policy = { version: number; status: string; agentAddress: `0x${string}`; rules: { recipients: { label: string; address: string }[]; expiresAt: string }; budgets: { token: string; balance: string; windows: Limit[]; withoutApproval: Limit | null }[] };

/** Checks every setting and prints what the agent may do. Pays nothing. */
await run(async () => {
  const settings = readSettings(), wally = createWally(settings);
  const wallet = await wally.read<Wallet>().catch((e) => {
    if (e instanceof WallyError && e.status === 404) throw new Error("The API key works, but this agent has no access to that wallet. Give it a spending policy in the dashboard first.");
    throw e;
  });
  if (!isAddressEqual(wallet.address, settings.walletAddress)) throw new Error("WALLY_WALLET_ADDRESS is not the address of that wallet.");
  const policy = await wally.read<Policy>("/policy");
  if (!isAddressEqual(policy.agentAddress, settings.signer.address)) throw new Error("AGENT_SIGNER_KEY belongs to a different agent, so its signatures would be refused.");

  console.log(`Connected to ${wallet.name} as ${settings.signer.address}. Policy version ${policy.version} is ${policy.status} until ${policy.rules.expiresAt}.`);
  for (const b of policy.budgets) {
    console.log(`${b.token}: the wallet holds ${b.balance}. Left: ${b.windows.map((w) => `${w.available} of ${w.limit} ${w.window}`).join(", ")}${b.withoutApproval ? `, and ${b.withoutApproval.available} of ${b.withoutApproval.limit} daily without approval` : ""}.`);
  }
  console.log(`Can pay: ${policy.rules.recipients.map((r) => `${r.label || "unnamed"} (${r.address})`).join(", ")}`);
});
