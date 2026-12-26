/** Deploys Wally's own contracts through the standard CREATE2 deployer. Safe to run twice: each address is fixed by its code. */
import { getNetwork, ownContracts, verifyNetwork } from "@wally/shared";
import { createWalletClient, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { workerConfig } from "../src/config";

const config = workerConfig({ DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:3000", ...process.env });
const { chain, explorer } = getNetwork(config.CHAIN_ID);
const client = createWalletClient({ account: privateKeyToAccount(config.RELAYER_PRIVATE_KEY), chain, transport: http(config.RPC_URL) }).extend(publicActions);
const { missing } = await verifyNetwork(client as never, config.CHAIN_ID);
const foreign = missing.filter((name) => !(name in ownContracts));
if (foreign.length) throw new Error(`This network lacks ${foreign.join(", ")}`);
for (const [name, own] of Object.entries(ownContracts)) {
  if (!missing.includes(name as keyof typeof ownContracts)) { console.log(`${name}: already deployed at ${own.address}`); continue; }
  const hash = await client.sendTransaction(own.call);
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log(`${name}: ${receipt.status}, ${explorer}/tx/${hash}`);
}
for (let i = 0; (await verifyNetwork(client as never, config.CHAIN_ID)).missing.length; i++) {
  if (i > 20) throw new Error("No code at an expected address");
  await new Promise((r) => setTimeout(r, 1000));
}
console.log("Every contract is deployed, with the expected code");
