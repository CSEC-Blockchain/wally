# Wally: Architecture Decision Record

D1 to D10 date from Phase 0 (2026-12-24), D11 to D16 from Phase 1 and D17 to D21 from Phase 2 (both 2026-12-26). All are **accepted for the MVP**, not permanently.

## D1. Smart-account infrastructure

- **Decision:** Safe v1.4.1 with Zodiac Roles Modifier v2.1.1.
- **Context:** We need an account a human owns, with a second key limited by amount, period, recipient and function, enforced on-chain.
- **Options considered:** Safe + Roles; Safe + Allowance Module; Safe7579 + Smart Sessions; Coinbase Smart Wallet + Spend Permissions; Roles v3; custom contracts; server-side policy in a secure enclave (Privy, Turnkey).
- **Selected approach:** Safe + Roles v2.1.1.
- **Reasoning:** The only option examined that covers all our limits using deployed, production-status contracts and no extra infrastructure. Confirmed by simulation on Base Sepolia ([SMART-ACCOUNT §10](SMART-ACCOUNT.md#10-what-has-been-verified)).
- **Trade-offs:** Conditions are intricate and easy to misconfigure. Roles 2.1.0 was exploited in June 2026. v2's successor has a restrictive licence. Enclave-based products are easier to integrate and cover more chains, but customers must trust the vendor.
- **Fallback:** Safe Allowance Module. It loses the per-transaction limit and recipient allowlist, so those claims must be dropped with it.
- **Open questions:** Q1, Q2.

## D2. Delegation method

- **Decision:** The agent's address is a role member and signs each payment.
- **Context:** The agent needs a revocable, limited key.
- **Options considered:** ERC-4337 session keys; Roles membership with signed payloads; agent sends its own transactions; agent as a Safe co-owner; EIP-7702 delegation.
- **Selected approach:** Roles membership with signed payloads.
- **Reasoning:** Gives session-key properties (scoped, revocable, expiring) without a bundler, EntryPoint or account adapter. A co-owner on a 1-of-1 Safe would have full power.
- **Trade-offs:** Not a standard session-key format, so wallets will not recognise it. Signed payloads have no deadline ([TRANSACTIONS §5](TRANSACTIONS.md#5-signed-payloads-stay-live)).
- **Open questions:** Would ERC-7715-style permission requests matter to customers later?

## D3. Where policy is enforced

- **Decision:** Both places. The contract is the authority; the service explains and routes.
- **Context:** On-chain checks only answer yes or no. Off-chain checks can be bypassed.
- **Options considered:** Off-chain only; on-chain only; both.
- **Selected approach:** Both, with an explicit label for every rule ([POLICY-ENGINE §2](POLICY-ENGINE.md#2-what-enforces-each-policy)).
- **Reasoning:** Off-chain only makes Wally a trusted custodian. On-chain only gives agents opaque reverts and no route to a human.
- **Trade-offs:** Two evaluators can disagree, so agreement tests are mandatory. On-chain rules cost gas and are harder to change.
- **Open questions:** Which future rules justify on-chain cost?

## D4. Backend transaction orchestration

- **Decision:** One Node/TypeScript service with a worker, using PostgreSQL as its queue.
- **Context:** Payments need durable state, retries and event tracking, built by three people.
- **Options considered:** Synchronous handling in the API; Redis-backed queue; workflow engine; microservices; PostgreSQL queue.
- **Selected approach:** PostgreSQL queue with `FOR UPDATE SKIP LOCKED`.
- **Reasoning:** Job and business state commit together, which removes a class of lost-update bugs, and there is one less system to run.
- **Trade-offs:** Polling adds slight delay; one relayer key limits throughput. Both are acceptable at MVP volume.
- **Open questions:** Q6.

## D5. Human approval mechanism

- **Decision:** Approval *is* an owner-signed Safe transaction, and it runs **through the policy**, not around it. This replaces the Phase 0 version, in which the owner signed a plain transfer that skipped the Roles contract.
- **Context:** Some payments need a human. An approval must not become a way past the recipients, limits or end date that the owner set.
- **Options considered:** Database flag checked by the backend; plain owner transfer (Phase 0); custom condition in Roles; one-time role given to the agent; the owner's own key as role member; custom module or Safe guard; a second role held by the Safe.
- **Selected approach:** Each policy version has a second role, `approved-v<n>`, whose only member is the Safe itself. The owner signs one batch: a deadline check, then the exact call under that role.
- **Reasoning:** Nothing in Wally can fake the signature. The Safe nonce makes it work once. Roles applies the same recipients, budgets and end date as for the agent. Conditions in Roles are read-only, so they could not use up an approval. A one-time role takes two transactions and leaves access behind. An owner key as member has no deadline and survives a revocation.
- **Trade-offs:** The owner must have their wallet at hand. Approvals run one at a time per wallet. A payment beyond the policy needs a new policy version first. Setup costs more gas. A dishonest dashboard is still a risk.
- **Open questions:** Q5.

## D6. Agent authentication

- **Decision:** An API key identifies the agent; its signature authorises each payment.
- **Context:** The backend must know who is calling without being able to spend for them.
- **Options considered:** API key alone; signature on every request; OAuth client credentials; mutual TLS; API key plus payment signature.
- **Selected approach:** API key plus payment signature.
- **Reasoning:** Familiar for developers, and a stolen API key cannot move funds.
- **Trade-offs:** Two secrets instead of one.
- **Open questions:** Should agents sign in with their signer key and drop API keys entirely?

## D7. Database and indexing

- **Decision:** PostgreSQL, with our own `eth_getLogs` poller.
- **Context:** We need relational integrity and awareness of on-chain activity for a small number of wallets.
- **Options considered:** Subgraph; hosted indexer; Safe Transaction Service; websocket subscriptions; own poller.
- **Selected approach:** Own poller, re-reading from the `safe` block.
- **Reasoning:** Fewer than ten event types. No dependency on a third party for security-relevant monitoring.
- **Trade-offs:** We handle reorganisations and gaps ourselves. Will not scale to many thousands of wallets unchanged.
- **Open questions:** RPC provider log-range limits.

## D8. Who holds the agent's signing key

- **Decision:** The developer. Wally never receives it.
- **Context:** The original SDK sketch had only an API key, implying Wally signs for the agent.
- **Options considered:** Wally stores keys; third-party KMS or enclave run by Wally; developer holds the key.
- **Selected approach:** Developer holds it and passes a `signer` to the SDK.
- **Reasoning:** Otherwise a breach of Wally could spend up to every wallet's limit at once, and "limits hold even if Wally is compromised" would be much weaker.
- **Trade-offs:** More setup and one more secret to protect. The signer interface allows KMS-backed keys.
- **Open questions:** Q4.

## D9. Policy expiry

- **Decision:** One small, stateless custom condition contract.
- **Context:** Roles v2 has no expiry; the product requires one.
- **Options considered:** Backend-only expiry; scheduled revocation (needs an owner signature at the time); wait for Roles v3; custom condition.
- **Selected approach:** Custom condition.
- **Reasoning:** The only option that is contract-enforced today. It can only deny, so a mistake cannot widen access beyond the other limits.
- **Trade-offs:** Wally now has one contract to test and review.
- **If it slips:** ship service-enforced expiry and label it so; FR-7 and AC-8 then fail openly.
- **Open questions:** None beyond review.

## D10. Paying for gas

- **Decision:** A Wally relayer pays, holding only gas ETH.
- **Context:** Agents and owners should not need ETH.
- **Options considered:** Agent pays; ERC-4337 paymaster; hosted relay; own relayer.
- **Selected approach:** Own relayer.
- **Reasoning:** Both payload types can be submitted by anyone, so a plain account is enough.
- **Trade-offs:** We manage nonces, balance and abuse. A commercial model for gas is undecided.
- **Open questions:** Q6.

## D11. A wallet can exist without an agent

- **Decision:** Creating a wallet and linking an agent are separate steps. This replaces the Phase 0 rule that a wallet needs an agent and a policy at creation.
- **Reasoning:** A human should be able to own and check a wallet before giving anything access to it. The link, not the wallet, now holds the agent, the role and the expiry.
- **Trade-offs:** The owner signs once more often than in the combined flow.

## D12. Separate statuses for deployment and delegation

- **Decision:** `wallets.status` describes deployment, `delegations.status` describes access. This replaces one combined status.
- **Reasoning:** They change independently: a deployed wallet can have no agent, a pending one, or a revoked one. Expiry is not a stored status, because only the chain's clock decides it.

## D13. Phase 1 delegation cannot spend

- **Decision:** The first role allows only a transfer of 0 USDC to the owner ([SMART-ACCOUNT §11](SMART-ACCOUNT.md#11-the-phase-1-role-link-only)).
- **Options considered:** Prove access only; a small spending limit; the full policy role.
- **Reasoning:** It exercises the real contracts, signatures, expiry and revocation with nothing at risk, before the policy engine exists.
- **Trade-offs:** Owners sign again to move to a policy role in Phase 2.

## D14. Owners may have an EIP-7702 delegation

- **Decision:** Accept owner accounts whose only code is an EIP-7702 delegation. Refuse contract owners, and agents with any code.
- **Reasoning:** Some wallet apps add a delegation, and Safe still accepts the account's own signature. Tested on a fork.

## D15. Periodic state reads instead of an event watcher

- **Decision:** Phase 1 reads owners, modules and access on demand and every 5 minutes. The event watcher moves to Phase 2.
- **Reasoning:** Nothing in Phase 1 needs a complete history, and the public RPC returns logs for 200 blocks at a time. Payments will need the watcher.

## D16. The API process has no signing key

- **Decision:** Only the worker is given the relayer key.
- **Reasoning:** The process that faces the internet should not hold any key, even one that only pays gas.

## D17. A second small contract for limit changes

- **Decision:** Add `BudgetCheck`, a stateless view function that cancels a policy change if the budget moved after the owner reviewed it.
- **Context:** In simulation, an agent that paid while the owner was signing spent 15 under a limit of 10.
- **Options considered:** Document the gap; remove the agent, wait, then set the new limit (two signatures); a check contract.
- **Reasoning:** Roles can only overwrite an allowance, and nothing in Safe or Roles can make a step conditional. The contract can only cancel, so a bug in it cannot widen access.
- **Trade-offs:** One more contract to review. An agent can delay a limit change, but not a removal.

## D18. A policy version is a role

- **Decision:** Every edit creates a new version with a new role key, and removes the old role in the same transaction.
- **Reasoning:** Old signatures stop working at once, versions cannot be rewritten, and one mechanism covers creating, editing and turning on again.
- **Trade-offs:** Each edit writes all rules again, up to about 4.3M gas for the largest policy. The relayer pays.

## D19. Budgets belong to the wallet

- **Decision:** Budgets are kept per wallet and token, not per agent or version.
- **Reasoning:** Otherwise replacing an agent or republishing a policy would refill them.

## D20. Disabling is on-chain

- **Decision:** Switching off spending removes the role with an owner signature. This replaces the Phase 0 idea of a pause that only stops relaying.
- **Reasoning:** A pause that an agent can ignore would be mistaken for a stop. Wally still stops relaying as soon as the owner asks.

## D21. Approved contract methods, without argument limits

- **Decision:** Owners can approve specific methods. Methods that move or approve tokens are refused, and arguments are not restricted.
- **Reasoning:** Covers simple uses such as claiming or checking in. Anything more needs rules written for each contract.
- **Trade-offs:** What the contract does is outside the spending limits. The form says so.

## D22. A separate limit for what the agent does alone

- **Decision:** A token can have `withoutApproval` limits, per payment and per day, below its normal limits. Above them the owner has to approve.
- **Reasoning:** With a limit per payment only, an agent could split one large payment into small ones and never ask. The daily part closes that, on-chain.
- **Trade-offs:** One more budget to install and explain. It covers a day only, so a patient agent can still spend that amount every day.

## D23. A deadline contract for approvals

- **Decision:** Add `ApprovalCheck`, a contract with one function that reverts once a deadline has passed and otherwise emits an event. It is the first step of every approval.
- **Reasoning:** A Safe signature has no end date, and nothing else we use can give it one. Without the contract, expiry of a signed approval would be a promise by Wally's server.
- **Trade-offs:** One more contract to deploy and review. It has no owner, storage, token access or upgrade path, and can only cancel.

## D24. A free hosted preview

- **Decision:** For testing, the dashboard runs on the existing Vercel site, the API and worker together in one free Render service, and the database on free Neon. Only listed wallet addresses can sign in.
- **Reasoning:** It costs nothing and is enough for a few testers on Base Sepolia.
- **Options considered:** Railway at $5 a month, which never sleeps; paid Render services; Supabase, which pauses a free project after a week without use.
- **Trade-offs:** The service sleeps after 15 minutes without a request. Queued payments then wait, history falls behind and an approval can expire. A payment is never sent twice, because each signed transaction is stored before it is sent. The relayer key is given only to the worker process, but both processes share a container, so someone who took over the API could reach it. The key must hold only a little test ETH. Do not use this setup for anything else.

## D25. Webhook messages are saved with the change

- **Decision:** A webhook message and an alert are written in the same database transaction as the audit event they report. The worker sends messages from that table. On the free preview, a Vercel schedule calls `/api/wake` every 4 hours, which wakes the Render service.
- **Reasoning:** A crash cannot lose a message or send one for a change that was undone. It needs no queue service. Waking every 4 hours stays within the free plans and leaves the scanner little to catch up on.
- **Options considered:** Sending directly from the request, which loses messages in a crash; a hosted queue; waking once a day, after which the scanner might not catch up before the service sleeps again; keeping the service awake, which would use up Neon's free hours.
- **Trade-offs:** Receivers can get a message twice and in any order. On the preview, an alert about something done outside Wally can be about 4 hours late, and so can a retry. Vercel Schedules is in beta. The schedule needs `CRON_SECRET`; without it the route refuses every call.

## Open questions register

| ID | Question | Why it matters | Decide by |
|---|---|---|---|
| Q1 | How long will Roles v2 receive security fixes? | Foundation of enforcement | Before mainnet; ask the Zodiac team |
| Q2 | Can Wally use Roles v3 commercially under its licence? | Migration path | Before mainnet; needs legal advice |
| Q3 | ~~Should human-approved payments reduce the agent's budget?~~ | **Answered in Phase 3:** yes, they use the same daily, weekly and monthly budgets ([D5](#d5-human-approval-mechanism)) | Closed |
| Q4 | Will developers accept holding a second secret? | Adoption | During the building week, with 3 outside developers |
| Q5 | Do owners need mobile or passkey approval? | A desktop wallet slows approvals | After the MVP |
| Q6 | Who pays gas, and what is the pricing model? | Business viability | Before mainnet |
| Q7 | Is "enforced on-chain" a reason to buy, against Coinbase, Privy and Turnkey? | Positioning | Customer interviews, starting now |
| Q8 | What regulatory obligations apply to relaying payments and defining policy? | Could constrain the product | Legal advice before real funds |

## Unvalidated assumptions

| ID | Assumption | Validate | Owner |
|---|---|---|---|
| A1 | Real transactions behave as simulated. **Confirmed** for access and for spending within a policy | Base Sepolia | Dev 1 |
| A2 | Common wallet apps show the Safe transaction clearly enough | Day 1, two wallet apps | Dev 3 |
| A3 | The Solidity expiry condition behaves like the simulated bytecode. **Confirmed** | Unit, fuzz, fork and live tests | Dev 1 |
| A4 | Our chosen RPC providers support the `safe` and `finalized` tags (the public endpoint does) and needed log ranges | Day 1 | Dev 2 |
| A5 | Enough test USDC is available. Sources disagree on faucet limits, so the demo uses under 20 USDC per wallet | Before Day 1 | Dev 3 |
| A6 | Safe and Roles addresses have the expected bytecode, not merely some code. **Confirmed for Safe**; Roles is pinned by hash but not compared with source | Compare Roles against a build from source | Dev 1 |
| A7 | Competitor features described in Phase 0 came from search summaries | Read primary docs before publishing any comparison | Dev 3 |
