# Wally: Building Week Plan

> **Progress:** wallet infrastructure (Phase 1) is built and verified on Base Sepolia: the expiry contract, encoders, sign-in, wallet creation, delegation without spending, revocation, API, worker and dashboard. Spending policies and agent payments (Phase 2) are built and verified there too, with real test payments. Human approvals (Phase 3) are built and verified there as well. The dashboard and developer experience (Phase 6) are built: agents and their API keys, a payment tester, a full payment history, and a guide with a runnable example agent. It was built before the SDK (Phase 4), which is postponed, so the example uses the API directly. Webhooks and monitoring (Phase 5) are built too: signed messages, alerts, a monitoring page and an example receiver. **Next:** the SDK. The day-by-day plan below is the original and has not been rescheduled.

Five working days, three developers. Requirement and acceptance IDs refer to the [PRD](PRD.md).

**The one goal:** a payment outside policy reverts on Base Sepolia, live, even when Wally is bypassed. Protect that before anything else.

## 1. Ownership

| | Owns | Also responsible for |
|---|---|---|
| **Dev 1: Blockchain** | `contracts`, payload encoders in `packages/shared` | Fork tests, address config, rogue-agent script |
| **Dev 2: Backend / AI** | `apps/api`, `packages/sdk`, database | Relayer, event watcher, demo agent |
| **Dev 3: Frontend / Product** | `apps/web` | Transaction decoder UI, end-to-end tests, demo script, scope decisions |

Changes to `packages/shared` need a second developer's review.

## 2. Before Day 1

| Task | Owner |
|---|---|
| Collect test USDC and Base Sepolia ETH on several addresses, over several days if faucets are limited | Dev 3 |
| Two RPC provider accounts | Dev 2 |
| PostgreSQL and hosting accounts | Dev 2 |
| All three read PRD, ARCHITECTURE and SMART-ACCOUNT; list disagreements | All |

## 3. Shared interfaces

Agreed and merged by **midday on Day 1**. They let everyone work in parallel against mocks.

| Interface | Provider | Users | Source |
|---|---|---|---|
| `Policy` and API schemas (Zod) | Dev 2 | All | [POLICY-ENGINE §3](POLICY-ENGINE.md#3-policy-schema), [API](API.md) |
| Address and ABI config | Dev 1 | All | [SMART-ACCOUNT §3](SMART-ACCOUNT.md#3-contracts-and-addresses) |
| `encodeSetup(policy, …)`, `encodePolicyUpdate(…)`, `encodeRevoke(…)` → Safe transaction | Dev 1 | Dev 2, Dev 3 | [SMART-ACCOUNT §6, §8](SMART-ACCOUNT.md#6-wallet-setup) |
| `buildAgentPayload(tx)` → typed data; `attachSignature(…)` → calldata | Dev 1 | Dev 2 (SDK, worker) | [SMART-ACCOUNT §7](SMART-ACCOUNT.md#7-authorization-and-execution) |
| `decodeSafeTx(safeTx)` → readable steps, or throws on unknown content | Dev 1 | Dev 3 | [SECURITY T9](SECURITY.md#t9-backend-or-dashboard-compromise) |
| `decodeRevert(data)` → `failureCode` | Dev 1 | Dev 2 | [SMART-ACCOUNT §7](SMART-ACCOUNT.md#revert-reasons-the-backend-must-decode) |
| Mock API server with fixed responses | Dev 2 | Dev 3 | [API](API.md) |

## 4. Dependencies

```mermaid
flowchart LR
    I[Shared interfaces<br/>Day 1] --> E[Encoders<br/>Dev 1]
    I --> S[Schema and API<br/>Dev 2]
    I --> U[UI on mock API<br/>Dev 3]
    X[Expiry condition<br/>Dev 1] --> E
    E --> RL[Relayer<br/>Dev 2]
    E --> SG[Signing flow<br/>Dev 3]
    S --> RL
    S --> SDK[SDK<br/>Dev 2]
    U --> SG
    RL --> C2{{Checkpoint 2<br/>first real payment}}
    SG --> C2
    SDK --> C2
    C2 --> AP[Approvals and revocation]
    C2 --> EV[Event watcher]
    AP --> C3{{Checkpoint 3<br/>full demo flow}}
    EV --> C3
    C3 --> H[Hardening and rehearsal]
```

**Critical path:** encoders → relayer → first real payment. Dev 1 is the bottleneck until Day 3, so Dev 1 takes no other work before then.

## 5. Daily plan

### Day 1: prove the foundation

| Dev 1 | Dev 2 | Dev 3 |
|---|---|---|
| **Spike:** scripted Safe + Roles setup and one real agent payment on Base Sepolia (A1) | Schemas, database migrations, mock API | Next.js shell, wallet sign-in |
| Expiry condition and tests (A3) | Sign-in, agents, API keys | Policy form on mock API |
| Bytecode check (A6) | RPC checks (A4) | Test signing display in two wallet apps (A2) |

**Checkpoint 1, end of day:** a script pays within policy and gets a revert outside it, on the real testnet.

> **Go or no-go.** If the spike has not worked by midday on Day 2, switch to the fallback in [DECISIONS D1](DECISIONS.md#d1-smart-account-infrastructure) and remove the affected claims.

### Day 2: connect the pieces

| Dev 1 | Dev 2 | Dev 3 |
|---|---|---|
| Encoders, decoders, revert decoding | Policy evaluator, transaction endpoints | Setup review and signing screen |
| Fork tests for each limit | Relayer: deploy Safe, submit owner actions | Wallet page |

**Checkpoint 2, by midday on Day 3:** a wallet created in the UI, and one payment made through the SDK.

### Day 3: complete the flow

| Dev 1 | Dev 2 | Dev 3 |
|---|---|---|
| Policy update and revocation encoding | SDK `request` and `wait`; receipt verification | Approval inbox and signing |
| Escalation and known-exploit tests | Approval endpoints | Transaction list and detail |

### Day 4: make it honest

| Dev 1 | Dev 2 | Dev 3 |
|---|---|---|
| Rogue-agent script | Event watcher, external payments, reconciliation | Stop-agent flow with both warnings |
| Evaluator agreement tests | Crash and race tests; demo agent | End-to-end tests |

**Checkpoint 3, end of day:** all ten acceptance criteria attempted live. **Feature freeze.**

### Day 5: harden and rehearse

Morning: fix failures only. Midday: break-glass revocation with Wally switched off. Afternoon: two full rehearsals, a recorded backup video, and an updated open-questions register.

## 6. Parallel work

| Can run in parallel | Must be sequential |
|---|---|
| UI on mocks, API, encoders after interfaces freeze | Encoders before relayer |
| Expiry contract and database work | Relayer before SDK end-to-end tests |
| Webhooks, audit view, demo agent | Approvals before full rehearsal |

## 7. Cut list

If behind, cut in this order and say so in the demo:

1. Webhooks (FR-19)
2. Policy updates in the UI (FR-15). Revoking and setting up a new agent and wallet still works
3. Finality tracking
4. Automatic fee replacement
5. Second RPC provider

**Never cut:** on-chain limits, owner-signed approval, decoded signing screen, on-chain revocation, external-payment detection, contract tests.

## 8. Demo script

Policy: 8 USDC per payment and 15 per day, of which 5 per payment and 10 per day without approval. One approved recipient, unknown recipients rejected. Wallet funded with 20 USDC.

| # | Brief step | Shown live | Expected result |
|---|---|---|---|
| 1 | Create agent wallet | Owner reviews decoded setup, signs once | Active; explorer shows the human as sole owner |
| 2 | Fund it | Send 20 test USDC | Balance appears |
| 3 | Define policy | Read back from chain in the UI | Matches the form |
| 4, 5, 6 | Permitted payment | Agent pays 3 | `confirmed`, no human action |
| 7a | Above what it may pay alone | Agent asks for 8 | `awaiting_approval`; owner signs; `confirmed` |
| 7b | Unknown recipient | Agent asks to pay 1 to a stranger | `rejected` |
| **7c** | **Bypass** | Script uses the agent's key directly, without Wally, for 8 | **Reverted transaction on the explorer** |
| 8 | Dashboard | History shows every case with reasons | Correct outcomes |
| 9 | Stop | Revoke, then repeat a direct 1 USDC payment | Reverts |

For 7c, the script must set a gas limit by hand; otherwise the client refuses to send a transaction it knows will fail and nothing appears on the explorer. The dashboard will not list reverted direct attempts, because reverted transactions emit no events. Show them on the explorer and say so.

**Demo acceptance:** AC-1 to AC-10 pass, with real transaction links for every on-chain step. Nothing simulated is presented as real.

## 9. Definition of done for each change

Typed, tested, reviewed by someone else, no secret in code or logs, enforcement label correct, and the relevant document updated if behaviour differs from it.
