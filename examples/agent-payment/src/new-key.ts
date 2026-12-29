import { appendFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/** Makes the agent's own key and saves it in .env. Only the address is printed. */
const file = fileURLToPath(new URL("../.env", import.meta.url));
const before = existsSync(file) ? readFileSync(file, "utf8") : "";
if (process.env.AGENT_SIGNER_KEY || /^\s*AGENT_SIGNER_KEY\s*=\s*\S/m.test(before)) {
  console.error("There is already an AGENT_SIGNER_KEY, and replacing it would lock the agent out of its wallet. Remove it first if you are sure.");
  process.exit(1);
}
const key = generatePrivateKey();
appendFileSync(file, `${before && !before.endsWith("\n") ? "\n" : ""}AGENT_SIGNER_KEY=${key}\n`, { mode: 0o600 });
chmodSync(file, 0o600);
console.log(`Agent address: ${privateKeyToAccount(key).address}\nThe private key is in examples/agent-payment/.env. Give the dashboard only the address.`);
