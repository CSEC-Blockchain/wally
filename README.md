<p align="center">
  <a href="https://wally-beryl.vercel.app">
    <img src="docs/assets/banner.jpg" alt="Wally concept preview: an agent wallet, its spending policy, and a payment waiting for human approval" width="100%">
  </a>
</p>

<p align="center">
  <strong>Programmable wallets that let AI agents move money autonomously, within limits you control.</strong>
</p>

<p align="center">
  <a href="https://wally-beryl.vercel.app">Website</a> ·
  <a href="docs/PRD.md">Documentation</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/SECURITY.md">Threat model</a> ·
  <a href="https://github.com/CSEC-Blockchain/wally/issues">Issues</a>
</p>

> [!IMPORTANT]
> **Wally is in development.** This repository contains the specification and the landing page. The wallet service, SDK and contracts are not built yet, and nothing here has been audited. The first release targets the Base Sepolia test network with test USDC only.

## Why Wally

AI agents increasingly need to pay for things: data, compute, services, people. Today they usually get one of two setups.

| Common approach | What goes wrong |
|---|---|
| A private key in the agent's environment | One prompt injection or leaked variable can drain the wallet |
| Limits in the prompt or application code | Whoever controls the process or the key can skip the check |

Wally is designed to move the limits into the wallet itself. The agent gets its own key, and that key can only trigger payments the wallet's contracts accept. The core limits are meant to hold even if the agent, its API key or Wally's own backend is compromised.

**Humans retain financial control. Agents receive limited, enforceable permissions.**

## Planned capabilities

- **Programmable wallets.** A dedicated stablecoin wallet for each agent, owned by a human.
- **Spending policies.** Limits per payment and per day, approved recipients, and an expiry date.
- **Human approvals.** Payments beyond the limits wait for the wallet owner's signature.
- **Transaction monitoring.** A history of what was requested, what was decided and why.
- **Revocation.** The owner can remove an agent's access on-chain, even if Wally is offline.

## How it works

```mermaid
flowchart LR
    A[AI agent] -- signs a payment --> W[Wally API]
    W -- within policy: relays --> R[Roles contract<br/>checks the limits]
    W -- over a limit: asks --> H[Wallet owner]
    H -- signs --> S[Safe wallet<br/>holds the USDC]
    R -- accepts --> S
    S -- pays --> P[Recipient]
```

1. The owner creates a wallet and signs its spending policy.
2. The agent requests a payment and signs it with its own key.
3. Wally checks the policy and relays the payment. The contract checks it again before any funds move.
4. If the payment is over a limit, only the owner's signature can release it.

Wallets are designed on [Safe](https://safe.global) smart accounts, with limits enforced by the [Zodiac Roles Modifier](https://github.com/zodiaceco/zodiac-modifier-roles-v2). Neither project is affiliated with Wally or has endorsed it.

### Proposed SDK

The interface below is a design, not a published package.

```ts
const wally = new Wally({
  apiKey: process.env.WALLY_AGENT_KEY!,
  signer: agentAccount, // the agent's key stays in your environment
});

const result = await wally.transactions.request({
  walletId: "wal_…",
  to: "0x…",
  token: "USDC",
  amount: "10",
  idempotencyKey: "invoice-1042",
});
```

See the [SDK](docs/SDK.md) and [API](docs/API.md) specifications.

## Security

We separate what a contract will enforce from what our service will only check.

| Enforced by | Covers |
|---|---|
| **Contract** | Limit per payment, daily limit, approved recipients, USDC transfers only, expiry, revocation |
| **Owner's signature** | Payments beyond the agent's limits, and every policy change |
| **Wally's service** | Pausing, rate limits, and whether a blocked payment is rejected or sent for approval |

Limits reduce the damage a compromised agent can do; they do not remove it. An agent can still spend up to its limits, and the daily limit resets at fixed times, so up to twice the daily amount can be spent around a reset. The full list of risks is in the [threat model](docs/SECURITY.md), and the complete enforcement table is in the [policy engine specification](docs/POLICY-ENGINE.md#2-what-enforces-each-policy).

**Do not use Wally with real funds.**

## Project status

| Area | Status |
|---|---|
| Product and technical specification | Complete, open for review |
| Core payment flow | Simulated against contracts deployed on Base Sepolia; no real transaction sent |
| Landing page | [Live](https://wally-beryl.vercel.app) |
| Contracts, API, SDK and dashboard | Not started |
| Mainnet | Not planned until an external security review is complete |

## Getting started

You can run the landing page locally. You need [Node.js](https://nodejs.org) 22 and [pnpm](https://pnpm.io) 10.

```bash
git clone https://github.com/CSEC-Blockchain/wally.git
cd wally
pnpm install
pnpm dev
```

Then open [localhost:3000](http://localhost:3000).

| Command | Purpose |
|---|---|
| `pnpm dev` | Start the development server |
| `pnpm build` | Create a production build |
| `pnpm lint` | Run ESLint |
| `pnpm typecheck` | Check types |

### Repository layout

```
apps/web    Landing page (Next.js, TypeScript); the dashboard will live here too
docs        Product, architecture and security specification
```

## Documentation

| Document | Read it for |
|---|---|
| [Product requirements](docs/PRD.md) | Scope, users and acceptance criteria. **Start here** |
| [Architecture](docs/ARCHITECTURE.md) | Components, flows and trust boundaries |
| [Smart account](docs/SMART-ACCOUNT.md) | Contracts, permissions and revocation |
| [Policy engine](docs/POLICY-ENGINE.md) | Spending rules and what enforces them |
| [Transactions](docs/TRANSACTIONS.md) | Lifecycle, retries and reconciliation |
| [API](docs/API.md) and [SDK](docs/SDK.md) | Proposed developer interfaces |
| [Data model](docs/DATA-MODEL.md) | Tables and constraints |
| [Security](docs/SECURITY.md) | Threats, keys and emergency revocation |
| [Decisions](docs/DECISIONS.md) | Why we chose this design, and open questions |
| [Build plan](docs/BUILD-PLAN.md) | How the MVP will be delivered |

## Contributing

Feedback on the specification is the most useful contribution right now. [Open an issue](https://github.com/CSEC-Blockchain/wally/issues) to question a decision or point out a gap.

For code changes, branch from `main` as `feat/<short-description>`, run the lint, type and build commands above, and open a pull request into `main`. If a change departs from the specification, update the relevant document in the same pull request.

Please do not post undisclosed vulnerabilities in public issues.

## License

No license has been chosen yet. Until one is added, all rights are reserved.
