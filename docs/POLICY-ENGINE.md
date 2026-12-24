# Wally: Policy Engine

A policy states what an agent may spend alone, what needs a human, and what is refused.

## 1. Two evaluators, one policy

| | Service evaluator (API) | Contract evaluator (Roles) |
|---|---|---|
| Purpose | Explain, route to a human, avoid wasted transactions | Prevent |
| Outcome | `allow`, `require_approval`, `reject` | Execute or revert |
| Can be bypassed by someone holding the agent key | **Yes** | No |

## 2. What enforces each policy

Use these four words consistently in the product, docs and marketing:

- **Contract-enforced:** the chain reverts a violation, whoever submits it.
- **Signature-enforced:** impossible without the owner's cryptographic signature.
- **Service-enforced:** Wally's API refuses it, but a direct on-chain call would not be stopped.
- **Monitored:** Wally reports it after the fact.

| Policy | Enforcement | Mechanism |
|---|---|---|
| Per-transaction limit | **Contract** | `LessThan` on the amount |
| Periodic (daily) limit | **Contract** | `WithinAllowance` with refill |
| Approved recipients | **Contract** | `Or` of `EqualTo` |
| Supported token (USDC only) | **Contract** | Only the USDC address is in scope |
| Permitted action (`transfer` only) | **Contract** | Only that function is in scope |
| Approved contracts | **Contract**, by exclusion | USDC is the only callable contract |
| Permission expiry | **Contract** | Custom expiry condition |
| Agent-specific permission | **Contract** | Role membership of one address |
| Revocation | **Contract** | Role membership removed |
| Payment beyond the agent's limits needs approval | **Signature** | Only an owner-signed Safe transaction can do it |
| Policy change | **Signature** | Roles is owned by the Safe |
| `approvalMaximum` | Service | API will not offer it for approval; the owner could still send it themselves |
| *Which* action follows a violation (approve or reject) | Service | Routing only; the contract blocks the agent either way |
| Pause | Service | Stops relaying; does **not** stop a direct on-chain call |
| Request rate limits | Service | API throttling |
| Direct on-chain payments by the agent | Monitored | Event watcher |

## 3. Policy schema

```ts
type Policy = {
  version: number;                 // assigned by Wally, starts at 1
  token: "USDC";
  allowedActions: ["transfer"];    // fixed in the MVP
  allowedContracts: [];            // reserved; must be empty in the MVP
  perTransactionLimit: string;     // decimal USDC, e.g. "5". Also the approval threshold
  period: { limit: string; seconds: number };
  allowedRecipients: { address: `0x${string}`; label: string }[];
  expiresAt: string;               // ISO 8601, UTC
  overLimitAction: "require_approval" | "reject";
  overBudgetAction: "require_approval" | "reject";
  unknownRecipientAction: "require_approval" | "reject";
  approvalMaximum: string | null;  // above this, reject outright
};
```

**The approval threshold is `perTransactionLimit`.** There is no separate field, because "the most the agent can spend alone" and "the point where a human is needed" are the same number. Two fields could contradict each other.

### Validation rules

| Field | Rule |
|---|---|
| Amounts | Decimal string, over 0, at most 6 decimal places, fits `uint128` in base units |
| `perTransactionLimit` | At most `period.limit` |
| `period.seconds` | 3600 to 2,592,000; default 86,400 |
| `allowedRecipients` | 1 to 50, unique. Not the zero address, the wallet itself, its Roles contract, or USDC |
| `expiresAt` | 1 hour to 365 days ahead when signed |
| `approvalMaximum` | Null, or greater than `perTransactionLimit` |
| `allowedContracts` | Must be empty, else `unsupported_policy` |

The limit of 50 is a gas choice: a payment costs about 181k gas with one recipient and up to 403k with 50.

**Defaults:** `overLimitAction` and `overBudgetAction` are `require_approval`; `unknownRecipientAction` is `reject`, because an unfamiliar address is the most common sign of a manipulated agent.

### Example

```json
{
  "version": 1,
  "token": "USDC",
  "allowedActions": ["transfer"],
  "allowedContracts": [],
  "perTransactionLimit": "5",
  "period": { "limit": "10", "seconds": 86400 },
  "allowedRecipients": [
    { "address": "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1", "label": "Data provider" }
  ],
  "expiresAt": "2027-01-31T00:00:00Z",
  "overLimitAction": "require_approval",
  "overBudgetAction": "require_approval",
  "unknownRecipientAction": "reject",
  "approvalMaximum": "50"
}
```

| Request | Service decision | If sent directly on-chain |
|---|---|---|
| 3 to the data provider | `allow` | Succeeds |
| 8 to the data provider | `require_approval` (`per_transaction_limit_exceeded`) | Reverts |
| 3 to an unknown address | `reject` (`recipient_not_allowed`) | Reverts |
| 60 to the data provider | `reject` (`approval_maximum_exceeded`) | Reverts |
| 3 after 9 already spent today | `require_approval` (`period_limit_exceeded`) | Reverts |

## 4. Evaluation sequence

Runs in one database transaction holding a row lock on the wallet.

| Step | Check | If it fails | Reason code |
|---|---|---|---|
| 1 | Agent is `active` and wallet is `active` | reject | `agent_disabled`, `wallet_not_active` |
| 2 | Policy has not expired (with a 60 s margin) | reject | `policy_expired` |
| 3 | Token is USDC | reject | `token_not_allowed` |
| 4 | Recipient is approved | `unknownRecipientAction` | `recipient_not_allowed` |
| 5 | Amount is at most `approvalMaximum` | reject | `approval_maximum_exceeded` |
| 6 | Amount is at most `perTransactionLimit` | `overLimitAction` | `per_transaction_limit_exceeded` |
| 7 | Amount is at most available budget (§5) | `overBudgetAction` | `period_limit_exceeded` |
| 8 | Wallet's USDC balance covers the amount plus reservations | reject | `insufficient_balance` |

- Steps 1 to 3 stop immediately. Steps 4 to 8 **all run**, so the response lists every reason.
- Combined outcome: any `reject` wins, then any `require_approval`, otherwise `allow`.
- The decision, reasons, policy version and budget snapshot are stored with the transaction and never edited.
- Malformed input never reaches the evaluator; it is a 400 error.

## 5. Spending-limit accounting

**On-chain (authoritative).** Roles stores `balance`, `refill`, `maxRefill`, `period` and `timestamp`. We set `refill = maxRefill = period.limit`. A payment reduces `balance`; when a full period has passed since `timestamp`, the balance returns to the limit.

**Off-chain (predictive).** Payments already allowed but not yet on-chain must be counted, or two quick requests could both be allowed:

```
available = onChainBalance(now) − Σ reserved amounts
reserved  = agent-path transactions in awaiting_signature, queued or submitted
```

The reservation is released on `failed` or `expired`. On `confirmed` it is replaced by the on-chain change.

| Case | Behaviour |
|---|---|
| **Window boundary** | Windows are fixed, not rolling. An agent can spend the full limit just before a refill and again just after: up to **2×** in a short time. Show this in the UI |
| Window start | Set when the policy activates, not at midnight |
| Unused budget | Does not accumulate beyond the limit |
| Human-approved payments | Do **not** consume the agent's budget. Shown separately |
| Reverted payments | Do not consume budget |
| Refunds from a recipient | Do not restore budget |
| Two simultaneous requests | The row lock serialises evaluation; the contract is the final arbiter |
| Policy edited mid-period | Spending carries over ([SMART-ACCOUNT §8](SMART-ACCOUNT.md#8-policy-changes-and-revocation)) |

## 6. Policy lifecycle

`draft` → `awaiting_owner_signature` → `active` → `superseded`. A policy also counts as expired when `expiresAt` passes, computed rather than stored.

Only one version is `active` per wallet. A version becomes active **only after the worker reads matching state from the chain**. Until then the previous version applies. Active policies are immutable: any edit creates a new version and needs a new owner signature.

## 7. Edge cases and failure behaviour

The rule is to **fail closed**: if the evaluator is unsure, it does not allow.

| Situation | Behaviour |
|---|---|
| RPC unavailable, so budget cannot be read | 503 `chain_unavailable`. Never fall back to a cached value |
| Database policy differs from chain | Set wallet to `paused`, raise an alert, require review |
| Policy expires between decision and execution | Contract reverts; transaction becomes `failed` with `policy_expired` |
| Policy changes between decision and execution | Old role key is dead; transaction becomes `failed` with `policy_superseded` |
| Agent pays directly within policy | Recorded as `external`; budget re-read from chain |
| Amount `0` | 400 error. On-chain, a zero transfer to an approved recipient would succeed harmlessly |
| Recipient written in different letter case | Normalised to a checksummed address before comparison |
| Contract would allow but service rejects | Possible when paused. This is expected and is why pause is labelled service-enforced |

## 8. Testing

The two evaluators must not drift apart. A shared table of cases (every row of §3's example, every boundary: limit, limit + 1 base unit, expiry − 1 s, expiry) runs against both the TypeScript evaluator and a fork of Base Sepolia. **Any case the service allows but the contract reverts, or the contract allows outside the policy, fails the build.**
