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
> **Wally is in development.** You can run the wallet service yourself: create a wallet, give an agent a spending policy, approve larger payments and remove the agent, on the Base Sepolia test network. The SDK is not built, and nothing here has been audited.

## Why Wally

AI agents increasingly need to pay for things: data, compute, services, people. Today they usually get one of two setups.

| Common approach | What goes wrong |
|---|---|
| A private key in the agent's environment | One prompt injection or leaked variable can drain the wallet |
| Limits in the prompt or application code | Whoever controls the process or the key can skip the check |

Wally is designed to move the limits into the wallet itself. The agent gets its own key, and that key can only trigger payments the wallet's contracts accept. The core limits are meant to hold even if the agent, its API key or Wally's own backend is compromised.

**Humans retain financial control. Agents receive limited, enforceable permissions.**

## Capabilities

All of these are built, for the test network only.

- **Programmable wallets.** A dedicated stablecoin wallet for each agent, owned by a human.
- **Spending policies.** Limits per payment, day, week and month in USDC and EURC, approved recipients and contract methods, and an end date.
- **Human approvals.** Payments above what the agent may make alone wait for the wallet owner's signature. An approval covers one exact transaction, once, and never goes beyond the policy.
- **Transaction monitoring.** A history of what was requested, what was decided and why.
- **Agents and keys.** Register an agent, give it an API key, see when the key was last used, and revoke it.
- **Revocation.** The owner can switch off or remove an agent on-chain, even if Wally is offline.

## How it works

```mermaid
flowchart LR
    A[AI agent] -- signs a payment --> W[Wally API]
    W -- within policy: relays --> R[Roles contract<br/>checks the limits]
    W -- needs approval: asks --> H[Wallet owner]
    H -- signs --> S[Safe wallet<br/>holds the USDC]
    S -- approved payment --> R
    R -- accepts --> S
    S -- pays --> P[Recipient]
```

1. The owner creates a wallet and signs its spending policy.
2. The agent requests a payment and signs it with its own key.
3. Wally checks the policy and relays the payment. The contract checks it again before any funds move.
4. If the policy says a payment needs approval, the owner reviews the exact transaction and signs or rejects it. The contract still checks it against the policy.
5. A payment outside the policy is refused, with the reasons.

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

Until it exists, [`examples/agent-payment`](examples/agent-payment/README.md) is a working agent that uses the API directly.

To be told about payments and approvals, add a webhook. [`examples/webhook-receiver`](examples/webhook-receiver/README.md) shows how to check its messages.

See the [SDK](docs/SDK.md) and [API](docs/API.md) specifications.

## Security

We separate what a contract will enforce from what our service will only check.

| Enforced by | Covers |
|---|---|
| **Contract** | Limits per payment, day, week and month, what the agent may do without approval, when an approval ends, approved recipients, tokens and contract methods, expiry, revocation |
| **Owner's signature** | Every policy change, and every approved transaction |
| **Wally's service** | Rate limits, explanations, and stopping payments while a removal waits for the owner's signature |

Limits reduce the damage a compromised agent can do; they do not remove it. An agent can still spend up to its limits, and limits reset at fixed times, so up to twice the daily amount can be spent around a reset. What an approved contract does once called is outside the limits. The full list of risks is in the [threat model](docs/SECURITY.md), and the complete enforcement table is in the [policy engine specification](docs/POLICY-ENGINE.md#2-what-enforces-each-policy).

**Do not use Wally with real funds.**

## Project status

| Area | Status |
|---|---|
| Product and technical specification | Complete, open for review |
| Wallets, agent linking, revocation | Built, and [verified with real transactions](docs/SMART-ACCOUNT.md#10-what-has-been-verified) on Base Sepolia. Not hosted |
| Spending policies and agent payments | Built, and [verified with real payments](docs/SMART-ACCOUNT.md#10-what-has-been-verified) on Base Sepolia. Not hosted |
| Human approvals | Built, and [verified with a real payment](docs/SMART-ACCOUNT.md#10-what-has-been-verified) on Base Sepolia. Not hosted |
| Dashboard: agents, API keys, payment tester and history | Built. Not hosted |
| Webhooks, alerts and monitoring | Built, and tested against a local copy of Base Sepolia. Not hosted |
| Example agent | Built, and tested against a local copy of Base Sepolia |
| Landing page | [Live](https://wally-beryl.vercel.app) |
| SDK | Not started |
| Mainnet | Not planned until an external security review is complete |

## Getting started

You need [Node.js](https://nodejs.org) 22 and [pnpm](https://pnpm.io) 10. The landing page needs nothing else.

```bash
git clone https://github.com/CSEC-Blockchain/wally.git
cd wally
pnpm install
pnpm dev
```

Then open [localhost:3000](http://localhost:3000).

### Run the wallet service

You also need PostgreSQL 16 and a **new** key holding a little Base Sepolia ETH, which pays gas. Never reuse a key that controls anything else.

1. Copy `apps/api/.env.example` to `apps/api/.env` and `apps/web/.env.example` to `apps/web/.env.local`, then fill them in. Set `WALLY_API_URL=http://localhost:4000`.
2. Create the tables, then a login that has only the application's permissions:

   ```bash
   pnpm --filter @wally/api migrate
   ```

   ```sql
   CREATE ROLE wally_api LOGIN PASSWORD '…' IN ROLE wally_app;
   ```

3. Start the API and worker, and in another terminal the site:

   ```bash
   pnpm dev:api
   ```

   ```bash
   pnpm dev
   ```

The dashboard is at [localhost:3000/app](http://localhost:3000/app). Without `WALLY_API_URL` that page does not exist.

### Host a preview

For testing on Base Sepolia only. The choices and their limits are in [D24](docs/DECISIONS.md#d24-a-free-hosted-preview).

1. Create a PostgreSQL database, run `migrate` against it and create the `wally_api` login as above.
2. Run the API and worker in one Node 22 service: build with `pnpm install --frozen-lockfile`, start with `pnpm --filter @wally/api start:all`, health check `/health`. Set the variables in `apps/api/.env.example`. `APP_ORIGIN` is the site's address, and `ALLOWED_ADDRESSES` lists the wallet addresses that may sign in.
3. Set `WALLY_API_URL` to that service's address on the site, and deploy the site again. Remove it to take the dashboard offline.

4. Optional, for webhooks: set `WEBHOOK_KEY` on the service to the output of `openssl rand -hex 32`.
5. Optional, if the service sleeps when idle: set `CRON_SECRET` on the site to a long random text and deploy it. Vercel then wakes the service every 4 hours ([`vercel.json`](apps/web/vercel.json)).

Run `migrate` yourself before deploying a version with a new migration.

### Connect an agent

1. Make the agent's own key. This prints its address and keeps the private key on your computer:

   ```bash
   pnpm --filter @wally/example-agent new-key
   ```

2. In the dashboard, create and deploy a wallet, and set a spending policy for that address. Send the wallet some test USDC from [Circle's faucet](https://faucet.circle.com).
3. Open **Agents**, create an API key and add the lines it shows to `examples/agent-payment/.env`.
4. Check the connection, then pay. The agent's page has this command with your recipient filled in:

   ```bash
   pnpm --filter @wally/example-agent check
   pnpm --filter @wally/example-agent pay --to 0x… --amount 1 --key invoice-1042
   ```

| Command | Purpose |
|---|---|
| `pnpm dev` | Start the development server |
| `pnpm build` | Create a production build |
| `pnpm test` | Contract, encoder and API tests. Needs PostgreSQL in `TEST_DATABASE_URL` and network access: they run real contract code on a local copy of Base Sepolia |
| `pnpm test:browser` | The dashboard in a real browser, with the real API behind it |
| `pnpm --filter @wally/api verify-live` | The whole flow with real transactions on Base Sepolia |
| `pnpm --filter @wally/api verify-live-policy` | Spending policies with real payments. The relayer's account must hold 4 test USDC and 2 test EURC |
| `pnpm --filter @wally/api verify-live-approvals` | Human approvals with a real payment. The relayer's account must hold 4 test USDC |
| `pnpm --filter @wally/api deploy-contracts` | Deploys any of Wally's three contracts if the network lacks them. The API and worker refuse to start without them |
| `pnpm lint` | Run repository checks and ESLint |
| `pnpm typecheck` | Check types |

### Repository layout

```
apps/web         Landing page and wallet dashboard (Next.js)
apps/api         HTTP API and worker (Hono, PostgreSQL)
examples         A small agent that pays through the API, and a webhook receiver
packages/shared  Contract addresses, transaction encoding and decoding, chain reads
contracts        The expiry condition and the budget check, our only contracts (Foundry)
docs             Product, architecture and security specification
```

## Documentation

| Document | Read it for |
|---|---|
| [Product requirements](docs/PRD.md) | Scope, users and acceptance criteria. **Start here** |
| [Architecture](docs/ARCHITECTURE.md) | Components, flows and trust boundaries |
| [Smart account](docs/SMART-ACCOUNT.md) | Contracts, permissions and revocation |
| [Policy engine](docs/POLICY-ENGINE.md) | Spending rules and what enforces them |
| [Transactions](docs/TRANSACTIONS.md) | Lifecycle, retries and reconciliation |
| [API](docs/API.md) and [SDK](docs/SDK.md) | Developer interfaces. The SDK is proposed |
| [Data model](docs/DATA-MODEL.md) | Tables and constraints |
| [Security](docs/SECURITY.md) | Threats, keys and emergency revocation |
| [Decisions](docs/DECISIONS.md) | Why we chose this design, and open questions |
| [Build plan](docs/BUILD-PLAN.md) | How the MVP will be delivered |

## Contributing

Feedback on the specification is the most useful contribution right now. [Open an issue](https://github.com/CSEC-Blockchain/wally/issues) to question a decision or point out a gap.

For code changes, branch from `main` as `feat/<short-description>`, run the lint, type, test and build commands above, and open a pull request into `main`. If a change departs from the specification, update the relevant document in the same pull request.

Please do not post undisclosed vulnerabilities in public issues.

## License

No license has been chosen yet. Until one is added, all rights are reserved.
