# `@wally/sdk`

TypeScript SDK for Wally's **live agent `/v1` API** on Base Sepolia (chain `84532`).

- **Two keys, two jobs:** `apiKey` (`wly_agt_…`) identifies the agent; `signer` holds the agent's signing key locally and never leaves your process.
- **Verify before signing:** Every EIP-712 `ModuleTx` payload (for `transfer`, `call`, and delegation checks) is rebuilt from your own arguments and pinned wallet address. If the server's payload differs, `WallySigningError` is thrown without signing or retrying.
- **Safe retries:** `idempotencyKey` is required (8–100 letters, digits, hyphens, or underscores). Network errors, `429`, and `5xx` are retried up to 3 times with backoff using the same key.
- **Outcomes, not exceptions:** Policy rejections (`rejected`), human approvals (`awaiting_approval`), `cancelled`, `failed`, and `expired` are returned as normal `Transaction` objects.

## Quick start

```ts
import { Wally } from "@wally/sdk";
import { privateKeyToAccount } from "viem/accounts";

const wally = new Wally({
  apiKey: process.env.WALLY_AGENT_KEY!,
  baseUrl: process.env.WALLY_URL!, // e.g. http://localhost:4000/v1 or http://localhost:3000/api/wally
  signer: privateKeyToAccount(process.env.AGENT_SIGNER_KEY as `0x${string}`),
  walletAddresses: { [process.env.WALLY_WALLET_ID!]: process.env.WALLY_WALLET_ADDRESS as `0x${string}` },
});

const tx = await wally.transactions.request({
  walletId: process.env.WALLY_WALLET_ID!,
  token: "USDC",
  to: "0x…",
  amount: "1.50",
  idempotencyKey: "invoice-1042",
});

const done = await wally.transactions.wait(tx.id, { timeoutMs: 60_000 });
if (done.status === "failed" && done.signatureLive) {
  // The signature could still be used on-chain while the policy version is active.
  // Do NOT re-request this payment under a new idempotencyKey.
}
```

## Available methods

- `wally.wallets`: `get`, `getBalance`, `getDelegation`
- `wally.policies`: `getActive`
- `wally.delegations`: `get`, `requestCheck`, `getCheck`, `submitCheckSignature`, `verifyAccess`
- `wally.transactions`: `evaluate`, `request`, `get`, `list`, `wait`
- `wally.approvals`: `list`, `get`, `cancel`
- `createPayTool({ wally, walletId })`: plain tool-calling helper (no framework lock-in)

Owner-only actions (approve, reject, pause, revoke, policy changes) are intentionally omitted. Project keys, webhooks, and server long-polling are deferred until implemented in `apps/api`.
