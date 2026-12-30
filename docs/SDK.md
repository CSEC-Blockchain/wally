# Wally: TypeScript SDK

> **Status:** The agent-facing SDK is implemented in [`packages/sdk`](../packages/sdk/README.md) (`@wally/sdk`) against the live `/v1` agent endpoints in [API §5](API.md#5-implemented). Project keys (`wly_proj_…`), webhooks, and `?waitSeconds=` long-polling remain proposed designs until implemented in `apps/api`.

[`examples/agent-payment`](../examples/agent-payment/README.md) now uses `@wally/sdk` directly via a thin CLI wrapper.

## Implemented vs. proposed

| Area | Implemented in `@wally/sdk` | Still proposed (blocked on `apps/api`) |
|---|---|---|
| Auth | Agent keys (`wly_agt_…`) + local `AgentSigner` | Project keys (`wly_proj_…`) |
| Wallets & policies | `wallets.get`, `getBalance`, `getDelegation`; `policies.getActive` | `wallets.create/list`, `policies.create/list` |
| Delegations | `get`, `requestCheck`, `getCheck`, `submitCheckSignature`, `verifyAccess` | — |
| Transactions | `evaluate`, `request` (both `transfer` and `call`), `get`, `list`, `wait` (client polling) | `?waitSeconds=` long-polling |
| Approvals | `list`, `get`, `cancel` (agent-safe subset) | — |
| Webhooks / agents | — | `agents.*`, `webhooks.*` |
| Tool helper | `createPayTool({ wally, walletId })` | Framework plugins, MCP server, Python SDK |

The sections below retain the original illustrative design.

## 1. Responsibilities

| The SDK does | The SDK does not |
|---|---|
| Typed calls to the Wally API | Evaluate policy locally |
| Build and sign the agent's payload **on the developer's machine** | Send the signer key anywhere |
| Refuse to sign anything that differs from what the caller asked for | Trust payment details returned by the server |
| Safe retries, waiting, typed errors | Retry anything that could pay twice |

## 2. Quick start

**Setup, once, from a trusted server or script** (project key):

```ts
import { Wally } from "@wally/sdk";

const wally = new Wally({ apiKey: process.env.WALLY_PROJECT_KEY! });

await wally.agents.create({
  slug: "research-agent",
  name: "Research agent",
  signerAddress: "0x…",            // the agent's public address only
});

const wallet = await wally.wallets.create({
  agentId: "research-agent",
  ownerAddress: "0x…",
  policy: { /* see POLICY-ENGINE §3 */ },
});

console.log(wallet.setupUrl);      // the owner opens this and signs
```

**At runtime, inside the agent** (agent key and signer):

```ts
import { Wally } from "@wally/sdk";
import { privateKeyToAccount } from "viem/accounts";

const wally = new Wally({
  apiKey: process.env.WALLY_AGENT_KEY!,
  signer: privateKeyToAccount(process.env.AGENT_SIGNER_KEY as `0x${string}`),
});

const result = await wally.transactions.request({
  walletId: "wal_…",
  to: "0x…",
  token: "USDC",
  amount: "3",
  idempotencyKey: "invoice-1042",
});

switch (result.status) {
  case "confirmed":        break; // paid
  case "awaiting_approval": break; // a human must decide; check back later
  case "rejected":         break; // see result.decision.reasons
}
```

**Difference from the original sketch:** the brief showed only an `apiKey`. A `signer` is added because an API key alone would require Wally to hold the agent's signing key, and a breach of Wally could then spend from every wallet ([DECISIONS D8](DECISIONS.md)).

## 3. Client structure

```ts
class Wally {
  constructor(options: {
    apiKey: string;
    signer?: AgentSigner;          // required only for transactions.request
    baseUrl?: string;
    fetch?: typeof fetch;
  });
  agents:       { create; get; list };
  wallets:      { create; get; list };
  policies:     { create; list; getActive };
  transactions: { request; get; list; wait };
  webhooks:     { create; list; delete; verify };
}

/** Any viem local account satisfies this, so KMS-backed accounts work too. */
interface AgentSigner {
  address: `0x${string}`;
  signTypedData(args: TypedDataDefinition): Promise<`0x${string}`>;
}
```

One dependency beyond the platform: `viem` as a peer dependency. No approve, pause or revoke methods, because those belong to the human in the dashboard. No plugin system, middleware or caching.

## 4. What `transactions.request` does

1. Sends the request with the idempotency key.
2. If the status is `awaiting_signature`:
   - rebuilds the payload from the **caller's own** `to` and `amount`, not the server's copy;
   - checks `chainId` is 84532 and that `rolesAddress` matches the value first seen for this wallet (or one pinned in options);
   - derives the salt from the transaction ID and compares it with the response;
   - signs and submits.
3. Waits up to `waitMs` (default 30,000) for a settled status.
4. Returns the `Transaction`. It does **not** throw for `rejected`, `cancelled`, `failed` or `awaiting_approval`; those are outcomes the agent should reason about.

`transactions.wait(id, { until: "confirmed" | "finalized", timeoutMs })` continues waiting later, for example after human approval.

## 5. Idempotency

`idempotencyKey` is **required** in the type. The SDK does not generate one silently, because a random key would make an agent's retry a second payment. Use something from the task itself: an invoice number, job ID or tool-call ID.

Network errors are retried automatically with the same key, which is safe. A transaction that `failed` with `signatureLive: true` must not be re-requested under a new key ([why](TRANSACTIONS.md#5-signed-payloads-stay-live)); `request()` surfaces this as `result.signatureLive`.

## 6. Errors and types

```ts
class WallyError extends Error { code: string; status?: number; requestId?: string }
class WallyAuthError       extends WallyError {}  // 401, 403
class WallyValidationError extends WallyError {}  // 400, 422
class WallyConflictError   extends WallyError {}  // 409
class WallyRateLimitError  extends WallyError { retryAfterMs: number }
class WallyNetworkError    extends WallyError {}  // no answer; outcome unknown
class WallySigningError    extends WallyError {}  // server parameters did not match the request
```

| Situation | Behaviour |
|---|---|
| Timeout, 429, 5xx | Up to 3 retries with backoff, same idempotency key |
| 4xx | Throw immediately |
| `WallySigningError` | Never retried. It suggests a compromised or faulty server |
| `waitMs` elapses | Return the latest status, do not throw |

Types come from the Zod schemas in `packages/shared`, so API and SDK cannot disagree. `amount` is typed as `string`; passing a number is a compile error. Statuses are a union, so `switch` can be checked for completeness. Keys and signatures are never included in error messages.

## 7. Agent integration

**Rule: the model supplies arguments; code supplies authority.** The signer and API key live in the tool's code and never enter the prompt, tool result or conversation.

```ts
export const payTool = {
  name: "pay_usdc",
  description: "Pay an approved recipient in test USDC. May need human approval.",
  inputSchema: z.object({
    to: z.string(), amount: z.string(), reason: z.string(),
  }),
  async execute({ to, amount, reason }, ctx) {
    const tx = await wally.transactions.request({
      walletId: WALLET_ID, to, token: "USDC", amount,
      memo: reason, idempotencyKey: ctx.toolCallId,
    });
    return { status: tx.status, reasons: tx.decision?.reasons ?? [], id: tx.id };
  },
};
```

This shape (name, description, schema, function) is common to most tool-calling frameworks. That is the whole compatibility strategy for now: **a plain function first**. Adapters for specific frameworks, an MCP server and a Python SDK are deferred until a real user asks.

Advice for tool authors:
- Return the reasons, so the model can explain itself instead of retrying blindly.
- Tell the model that `awaiting_approval` is not a failure.
- `memo` is written by the model and shown to the owner. Treat it as untrusted text; it could be written to persuade.

## 8. Versioning

Published as `0.x` until the API is stable. The API path carries the major version. Unknown response fields are ignored; unknown statuses are returned unchanged.
