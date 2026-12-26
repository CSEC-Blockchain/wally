/** Deploys Wally's one contract through the standard CREATE2 deployer. Safe to run twice: the address is fixed by the code. */
import { expiryConditionAddress, expiryConditionDeployment, getNetwork, verifyNetwork } from "@wally/shared";
import { createWalletClient, http, publicActions } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { workerConfig } from "../src/config";

const config = workerConfig({ DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:3000", ...process.env });
const { chain, explorer } = getNetwork(config.CHAIN_ID);
const client = createWalletClient({ account: privateKeyToAccount(config.RELAYER_PRIVATE_KEY), chain, transport: http(config.RPC_URL) }).extend(publicActions);
const { missing } = await verifyNetwork(client as never, config.CHAIN_ID);
if (missing.some((name) => name !== "expiryCondition")) throw new Error(`This network lacks ${missing.join(", ")}`);
if (!missing.length) {
  console.log(`Already deployed at ${expiryConditionAddress}`);
} else {
  const hash = await client.sendTransaction(expiryConditionDeployment);
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log(`${receipt.status}: ${explorer}/tx/${hash}`);
  for (let i = 0; (await verifyNetwork(client as never, config.CHAIN_ID)).missing.length; i++) {
    if (i > 20) throw new Error("No code at the expected address");
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`Verified code at ${expiryConditionAddress}`);
}
