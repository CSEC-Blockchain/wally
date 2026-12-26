# Wally: Transaction Lifecycle

A **transaction** here is one payment *intent*. It may produce zero, one or several on-chain attempts, but it must move money **at most once**.

> **Phase 2** implements the agent path. Differences from the design below:
>
> - No approvals, so no `pending_approval` or `declined`. `path` is called `source`: `api` or `direct`.
> - `failed → confirmed` and `expired → confirmed` happen when the scanner finds the signed payload executed later.
> - A stored signature is kept when a payment fails and `signatureLive` is `true` whenever one exists, because the agent may have kept its own copy.
> - `confirmed` needs a successful receipt, `HashExecuted` with the expected hash and, for a transfer, the exact `Transfer` event.
> - No finality tracking, reorganisation handling, fee replacement or 10-minute limit yet. Events are scanned every 4 seconds, up to 3 blocks behind the latest.
> - Failure codes are the [reason codes](POLICY-ENGINE.md#4-evaluation) plus `transaction_reverted`, `verification_failed`, `simulation_reverted` and `relay_unavailable`.

## 1. State machine

```mermaid
stateDiagram-v2
    [*] --> rejected: decision reject
    [*] --> awaiting_signature: decision allow
    [*] --> pending_approval: decision require_approval

    awaiting_signature --> queued: valid agent signature
    awaiting_signature --> expired: 5 min without signature

    pending_approval --> queued: valid owner signature
    pending_approval --> declined: owner declines
    pending_approval --> expired: 24 h without answer

    queued --> submitted: simulated and broadcast
    queued --> failed: simulation reverts, or 10 min limit

    submitted --> confirmed: success verified
    submitted --> failed: reverted on-chain
    submitted --> submitted: replaced with higher fee
    queued --> pending_approval: Safe nonce went stale

    confirmed --> submitted: block reorganised away
    failed --> confirmed: late execution detected

    rejected --> [*]
    declined --> [*]
    expired --> [*]
    confirmed --> [*]
    failed --> [*]
```

| Status | Meaning | Budget reserved (agent path) |
|---|---|---|
| `rejected` | Policy refused it. Never signed | No |
| `awaiting_signature` | Allowed; waiting for the agent to sign | Yes |
| `pending_approval` | Needs the owner | No |
| `queued` | Signed and ready to send | Yes |
| `submitted` | Broadcast; outcome unknown | Yes |
| `confirmed` | Included, successful and verified | Consumed on-chain |
| `failed` | Did not move money | Released |
| `declined` | Owner said no | No |
| `expired` | Nobody signed in time | Released |

Each transaction also has a `path`: `agent` (through Roles), `owner` (through a Safe transaction), or `external` (seen on-chain, not requested through Wally).

## 2. Lifecycle in steps

| # | Step | Where | Detail |
|---|---|---|---|
| 1 | Agent requests | SDK → API | `to`, `token`, `amount`, idempotency key |
| 2 | Validate | API | Authentication, schema, wallet belongs to agent |
| 3 | Evaluate | API | [POLICY-ENGINE §4](POLICY-ENGINE.md#4-evaluation), under a wallet row lock |
| 4 | Route | API | `awaiting_signature`, `pending_approval` or `rejected` |
| 5 | Execute | Worker | Verify signature, simulate, broadcast |
| 6 | Verify result | Worker | §7 |
| 7 | Record | All | Audit event and webhook on every status change |

Steps 3 and 4 commit together with the budget reservation, so a crash cannot leave one without the other.

## 3. Idempotency and duplicates

Three independent layers:

1. **Request.** `Idempotency-Key` is required and unique per agent. Same key and same body returns the original transaction. Same key with a different body returns 409 `idempotency_conflict`.
2. **Payload.** The signing salt is derived from the transaction ID. One transaction has exactly one payload hash.
3. **Chain.** Roles stores each executed hash and refuses it a second time.

Layer 3 holds even if the backend misbehaves. Layer 1 is what stops an agent that *meant* to pay once from creating two different transactions. **Two requests with different keys are two payments**; the SDK therefore asks callers for a stable key ([SDK §5](SDK.md#5-idempotency)).

## 4. Nonces

| Nonce | Scope | Managed by | Rule |
|---|---|---|---|
| Relayer account nonce | All wallets | Worker | Assigned under a database row lock; one relayer key in the MVP |
| Safe nonce | One wallet, owner-signed transactions only | Safe contract | Read from chain when the owner is about to sign |
| Agent payload salt | One transaction | Derived | Unordered, so agent payments never block each other |

**Safe nonces are strictly sequential.** If two owner actions are signed with the same nonce, only one can execute. So the nonce is fixed at signing time, not when the request appears, and only one owner action per wallet may be in flight. Others wait in the inbox. If the owner uses their Safe elsewhere, a signed action may become stale. The owner action then fails with `safe_nonce_stale`, the transaction and its approval request return to `pending_approval` and `pending`, and the owner signs again.

## 5. Signed payloads stay live

An agent payload carries **no deadline**, and a reverted attempt does **not** consume it. In Phase 0 simulation, a payment rejected for lack of budget succeeded unchanged one day later, once the budget had refilled.

The danger is a double payment: attempt one reverts on-chain, which **publishes the signed payload** in public calldata; the agent makes a fresh request and is paid; later, anyone resubmits the first.

| Rule | Effect |
|---|---|
| Sign only after an `allow` decision | Rejected requests never have a payload |
| Always simulate before broadcasting | Payloads that would revert are rarely published |
| Delete the stored signature when a transaction fails before broadcast | Nothing is left to replay |
| If it reverted on-chain, set `signatureLive: true` and keep watching its hash | Late execution is detected and shown |
| SDK does not retry a `failed` transaction that has `signatureLive: true` | Prevents the double-pay pattern |
| Policy update rotates the role key | Kills all older payloads for that wallet |
| Policy expiry | Final upper bound |

The agent can also call `invalidate(hash)` on the Roles contract, but only from its own address, which needs gas. The MVP documents this and does not automate it.

**Residual risk:** any late execution is still limited to an approved recipient, the per-transaction limit and the current budget.

Signed Safe transactions have no deadline either. They die when their nonce is used. An owner who signs and then changes their mind must execute another transaction with that nonce.

## 6. Broadcasting

1. Lock the `queued` transaction and the relayer row.
2. Simulate the exact call with `eth_call`. If it reverts, decode the reason and set `failed`.
3. Sign the outer transaction and **store its hash and raw bytes before sending**.
4. Broadcast; set `submitted`.

If the worker dies after step 3, it resends the stored bytes. Resending an identical transaction is harmless.

## 7. Verification

`confirmed` requires **all** of the following, not just a receipt:

- Receipt status is success.
- A USDC `Transfer` event exists from this Safe to the requested recipient for the exact amount.
- Agent path: `HashExecuted` with the expected hash, from this wallet's Roles contract.
- Owner path: `ExecutionSuccess` with the expected Safe transaction hash.

A successful receipt without the matching transfer is an incident: pause the wallet and alert.

### Confirmation and finality

Base documents three stages ([source](https://docs.base.org/base-chain/network-information/transaction-finality.md)):

| Stage | Approximate time | Wally's use |
|---|---|---|
| L2 inclusion | 200 ms | `confirmed` |
| L1 batch inclusion | 2 min | Not shown |
| L1 batch finality | 20 min | Sets `finalizedAt` |

On 2026-12-24 Base Sepolia showed about five blocks per second, with the `finalized` block about 18 minutes behind the latest. `confirmed` is suitable for test USDC. An agent releasing something irreversible should wait for `finalizedAt`.

## 8. Failures and retries

| Failure | Status | Automatic retry |
|---|---|---|
| RPC timeout or 5xx before broadcast | Stays `queued` | Yes: 1, 2, 4, 8 … 30 s, then the second provider |
| RPC error *during* broadcast | `submitted` | Resend the same bytes. **Never** assume it was lost |
| Relayer out of ETH | Stays `queued` | Yes, with an alert |
| No receipt after 30 s | Stays `submitted` | Replace: same nonce, same call, fee raised at least 10% |
| Simulation reverts (policy, balance) | `failed` | No |
| Reverted on-chain | `failed`, `signatureLive: true` | No |
| `HashAlreadyConsumed` | Look up the earlier execution | Reconcile to `confirmed` |
| `queued` for over 10 min | `failed` (`relay_timeout`), signature deleted | No |

A replacement contains the same payload, so if both the original and the replacement were somehow included, only the first could move money.

`failureCode` values: `policy_expired`, `policy_superseded`, `agent_revoked`, `recipient_not_allowed`, `per_transaction_limit_exceeded`, `period_limit_exceeded`, `insufficient_balance`, `token_transfer_failed`, `relay_timeout`, `unknown_revert`.

## 9. Monitoring and reconciliation

The worker polls; it does not rely on websocket subscriptions, which can drop silently.

| Loop | Interval | Action |
|---|---|---|
| Receipts | 1 s while anything is `submitted` | Verify or replace |
| Event scan | 5 s | Read wallet, Roles and USDC events from the last stored block, always re-reading everything after the `safe` block |
| Finality | 60 s | Set `finalizedAt` using the `finalized` block tag |
| Expiry | 30 s | Expire unsigned transactions and unanswered approvals |
| State check | 5 min, and after any permission event | Compare owner, modules, role members, budget and balance with the database |

**External payments.** A transfer out of the wallet that matches no Wally transaction is recorded with `path = external` and status `confirmed`, and shown prominently. It is either the owner acting directly or the agent bypassing the API, distinguished by whether the event came through Roles.

**Unexpected permission changes** (new module, new owner, new role member) pause the wallet and raise an alert.

**Reorganisation.** If a recorded block hash no longer matches, dependent `confirmed` transactions return to `submitted` and are verified again.
