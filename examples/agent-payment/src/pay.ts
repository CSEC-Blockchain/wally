import { parseArgs } from "node:util";
import { DEFAULT_CHAIN_ID, type TokenSymbol, getNetwork } from "@wally/shared";
import { isAddress } from "viem";
import { readSettings, run } from "./settings";
import { createWally } from "./wally";

const usage = 'Usage: pay --to 0x… --amount 1.50 --key invoice-1042 [--token USDC] [--reason "What it is for"] [--wait 60]';
const says: Record<string, string> = {
  awaiting_approval: "The wallet's owner has to approve this payment in the dashboard.", queued: "Signed. Wally is sending it.", submitted: "Sent. Waiting for the network.",
  confirmed: "Paid.", rejected: "Refused.", failed: "Failed.", expired: "Nobody signed or approved it in time.", cancelled: "Cancelled.",
};

await run(async () => {
  const { values: v } = parseArgs({ options: { to: { type: "string" }, amount: { type: "string" }, key: { type: "string" }, token: { type: "string", default: "USDC" }, reason: { type: "string" }, wait: { type: "string", default: "60" } } });
  if (!v.to || !isAddress(v.to) || !v.amount || !v.key || !(Number(v.wait) >= 0)) throw new Error(usage);
  const wally = createWally(readSettings());
  const show = (p: { status: string }) => console.log(says[p.status] ?? p.status);

  // The key comes from the task itself, such as an invoice number. A random one would turn a retry into a second payment.
  const asked = await wally.pay({ to: v.to, amount: v.amount, token: v.token as TokenSymbol, key: v.key, ...(v.reason && { reason: v.reason }) });
  const done = await wally.wait(asked.id, { seconds: Number(v.wait), onChange: show });

  for (const r of done.decision?.reasons ?? []) console.log(`- ${r.message} (${r.code})`);
  if (done.failureCode) console.log(`- ${done.failureCode}`);
  if (done.signatureLive) console.log("- The signature could still be used. Do not ask for this payment again under a new key.");
  if (done.txHash) console.log(`${getNetwork(DEFAULT_CHAIN_ID).explorer}/tx/${done.txHash}`);
  console.log(`Payment ID: ${done.id}`);
  if (done.status !== "confirmed") process.exitCode = 1;
});
