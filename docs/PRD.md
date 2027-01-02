# Wally: Product Requirements

**Status:** product specification from Phase 0. Wallets, spending policies and human approvals are built and verified on the test network. The dashboard covers them, and an agent can be connected with the [example](../examples/agent-payment/README.md). Signed [webhooks](API.md#38-webhooks), alerts and a monitoring page are built. The SDK is not built. See the [build plan](BUILD-PLAN.md).
**Reading order:** PRD → [ARCHITECTURE](ARCHITECTURE.md) → [SMART-ACCOUNT](SMART-ACCOUNT.md) → [POLICY-ENGINE](POLICY-ENGINE.md) → [TRANSACTIONS](TRANSACTIONS.md) → [API](API.md) → [SDK](SDK.md) → [DATA-MODEL](DATA-MODEL.md) → [SECURITY](SECURITY.md) → [BUILD-PLAN](BUILD-PLAN.md). Rationale and open questions are in [DECISIONS](DECISIONS.md).

## 1. Vision and positioning

**Wally is the wallet layer for AI agents.** A developer gives an agent a wallet that can spend stablecoins on its own, inside limits a human sets.

> Humans retain financial control. Agents receive limited, enforceable permissions.

"Agent wallet with spending limits" already exists as a category (Coinbase, Privy and Turnkey all offer versions). Wally's specific claim is narrower: **the core limits are enforced by a contract on the wallet, so they hold even if the agent, its API key, or Wally's own backend is compromised.** The exact boundary of that claim is the enforcement table in [POLICY-ENGINE §2](POLICY-ENGINE.md#2-what-enforces-each-policy).

## 2. Problem

An agent that needs to pay for something today usually gets one of two things:

| Common approach | What goes wrong |
|---|---|
| A private key in the agent's environment | One prompt injection, bad tool call or leaked variable can drain the wallet |
| Limits in the prompt or application code | Whoever controls the process, or the key, can skip the check |

Wally gives the agent a key that is *weak by construction*: it can only trigger payments the wallet's own contracts accept.

## 3. Users

| Persona | Goal | What they touch |
|---|---|---|
| **Agent developer** (primary) | Let an agent pay without handing it the treasury | SDK, API, dashboard |
| **Wallet owner** (may be the same person) | Set limits, approve exceptions, stop the agent | Dashboard and their own wallet app |
| **AI agent** (software actor) | Request a payment and get a clear, machine-readable outcome | SDK |

Not targeted: retail wallet users, and enterprises needing multi-approver workflows or compliance tooling.

## 4. Use cases

1. An agent pays a known data or compute provider small amounts many times a day.
2. An operations agent pays approved contractors, and anything large waits for a person.
3. A developer tests an agent's payment behaviour on a testnet with a hard ceiling on damage.

## 5. MVP scope

One human, one agent and one wallet at a time, on **Base Sepolia (chain 84532)** with **test USDC**.

**In scope**
- Wallet creation, owned by the human's own wallet app.
- One policy per wallet: per-transaction limit, periodic limit, recipient allowlist, expiry, and what happens when a limit is exceeded.
- Agent payment requests through the SDK or API.
- Human approval by wallet signature.
- Pause, on-chain revocation, transaction history, audit log and webhooks.

**Explicitly excluded**

| Excluded | Why |
|---|---|
| Mainnet and real funds | Needs an external security review first |
| Tokens other than USDC, and ETH transfers | One asset proves the model |
| General contract calls, swaps, `approve` | Safe calldata policies are a project of their own |
| Multiple owners or approval quorums | Safe supports it; our approval UI will not yet |
| Several agents per wallet | Budget and nonce interactions add complexity |
| x402 and other agent-payment protocols | Contract-wallet compatibility not yet researched |
| Fiat, bridging, cross-chain, gas in USDC | Unrelated to the core proof |
| Python SDK, framework plugins | TypeScript first; see [SDK §7](SDK.md#7-agent-integration) |
| Billing, teams, roles in the dashboard | Not needed for the demo |

### What Wally does not do
- It does not judge whether a payment is *wise*. An agent tricked into paying an approved recipient within its limits will succeed.
- It does not protect the owner's own key. Whoever holds it controls the wallet.
- It does not reverse payments.

## 6. Functional requirements

Priority **M** = must ship for the demo, **S** = should, cut first if late.

| ID | Requirement | Pri |
|---|---|---|
| FR-1 | A human signs in with their wallet (Sign-In with Ethereum) | M |
| FR-2 | A project can register an agent with its public signer address | M |
| FR-3 | Wally deploys a wallet whose sole owner is the human's address | M |
| FR-4 | Before activation, the owner sees the decoded setup and signs it once | M |
| FR-5 | The owner defines a policy as specified in [POLICY-ENGINE §3](POLICY-ENGINE.md#3-policy-schema) | M |
| FR-6 | Per-transaction limit, periodic limit, recipient, token and function are enforced on-chain | M |
| FR-7 | Policy expiry is enforced on-chain | M |
| FR-8 | An agent can request a USDC transfer and gets `allow`, `require_approval` or `reject` with reasons | M |
| FR-9 | Allowed payments execute without human action | M |
| FR-10 | Payments routed to approval execute only with the owner's signature, and only within the policy's limits, recipients and end date | M |
| FR-11 | The owner can decline an approval request | M |
| FR-12 | The dashboard shows each transaction, its decision, reasons, status and explorer link | M |
| FR-13 | The owner can pause Wally-relayed payments immediately | M |
| FR-14 | The owner can revoke the agent on-chain | M |
| FR-15 | The owner can change a policy; earlier signed payments stop being valid | S |
| FR-16 | Repeating a request with the same idempotency key never pays twice | M |
| FR-17 | Payments the agent sends directly on-chain are detected and displayed | M |
| FR-18 | API keys can be created, scoped and revoked | M |
| FR-19 | Signed webhooks report transaction status changes | S |
| FR-20 | An append-only audit log records security-relevant actions | M |

## 7. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 | Wally never receives, stores or logs an owner or agent private key |
| NFR-2 | No component may present a service-side check as an on-chain guarantee, in UI, docs or API |
| NFR-3 | Token amounts are integers in base units internally; floating point is never used |
| NFR-4 | Policy decision returned in under 1 s at p95, excluding agent signing time |
| NFR-5 | Allowed payment reaches on-chain inclusion in under 10 s at p95 under demo load |
| NFR-6 | A backend restart at any point loses no transaction and causes no duplicate payment |
| NFR-7 | An owner can revoke an agent without Wally being online |
| NFR-8 | Every contract address is pinned in one shared config and verified at startup |

NFR-4 and NFR-5 are targets to measure in Phase 1, not observed results.

## 8. User journeys

**J1. Set up.** The owner signs in, registers an agent, sets a policy, reviews the decoded setup and signs once. Wally shows the wallet address, and the owner funds it with test USDC.

**J2. Routine payment.** The agent asks to pay 3 USDC to an approved address. It is allowed, signed by the agent's key, executed and shown as confirmed.

**J3. Exception.** The policy lets the agent pay up to 5 USDC alone and up to 10 USDC with approval. The agent asks to pay 8 USDC. The owner sees the exact amount, recipient and reason, then signs or rejects. The agent learns the outcome. A request for 12 USDC is refused outright: the owner would have to change the policy first.

**J4. Rogue agent.** Someone holding the agent's key skips Wally and calls the contract directly for 8 USDC. The chain reverts it.

**J5. Emergency.** The owner pauses, then revokes on-chain. The agent's key is now useless for this wallet.

## 9. Acceptance criteria

The MVP is accepted when all of these pass on Base Sepolia with real transactions:

| ID | Criterion |
|---|---|
| AC-1 | J1 completes; the wallet's on-chain owner is the human and its only module is the Wally-configured Roles contract |
| AC-2 | J2 completes with no human action and the recipient's USDC balance rises by exactly the amount |
| AC-3 | J3 cannot execute without the owner's signature, and does execute with it |
| AC-4 | J4 produces a **reverted transaction visible on the block explorer** |
| AC-5 | A payment to an unapproved recipient is rejected by Wally *and* reverts when sent directly |
| AC-6 | Payments beyond the periodic limit revert when sent directly |
| AC-7 | After revocation, a previously valid direct payment reverts |
| AC-8 | After policy expiry, a direct payment reverts |
| AC-9 | The same idempotency key sent twice yields one transaction |
| AC-10 | The dashboard shows every one of the above with the correct outcome |

## 10. Success metrics

| Metric | Target for the building week |
|---|---|
| Acceptance criteria passed live | 10 of 10 |
| Time from sign-in to first agent payment, for a new developer | Under 10 minutes, excluding faucet wait |
| Lines a developer writes to request a payment | 15 or fewer |
| Unauthorised payments that succeed in adversarial tests | 0 |
| Outside developers who complete J1 and J2 unaided | 3 |
