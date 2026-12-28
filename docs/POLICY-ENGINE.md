# Wally: Policy Engine

A policy states what an agent may spend, whom it may pay, which contracts it may call, and until when. The wallet's own contracts enforce it, so it holds even if the agent never talks to Wally.

> **Status.** Everything here is implemented except [§9](#9-designed-but-not-built). Approvals have run only on a local copy of Base Sepolia, not on the live network. Live results for the rest are in [SMART-ACCOUNT §10](SMART-ACCOUNT.md#10-what-has-been-verified). Test funds only: nothing has been audited.

## 1. Two evaluators, one policy

| | Service evaluator (`packages/shared/src/evaluate.ts`) | Contract evaluator (Zodiac Roles) |
|---|---|---|
| Purpose | Explain a decision, avoid wasted transactions | Prevent |
| Outcome | `ALLOWED`, `REQUIRES_APPROVAL`, `REJECTED`, `POLICY_EXPIRED`, `INSUFFICIENT_PERMISSION` | Execute or revert |
| Can be bypassed by someone holding the agent key | **Yes** | No |

## 2. What enforces each policy

Use these words consistently in the product, docs and marketing:

- **Contract-enforced:** the chain reverts a violation, whoever submits it.
- **Signature-enforced:** impossible without the owner's cryptographic signature.
- **Service-enforced:** Wally's API refuses it, but a direct on-chain call would not be stopped.
- **Monitored:** Wally reports it after the fact.

| Rule | Stored in | Enforcement | Mechanism | If Wally fails or is bypassed |
|---|---|---|---|---|
| Limit per payment, per token | Roles condition | **Contract** | `LessThan` on the amount | Still holds |
| Daily, weekly, monthly limits, per token | Roles allowances | **Contract** | One `WithinAllowance` for each | Still holds |
| What the agent may pay without approval, per payment and per day | Roles condition and allowance | **Contract** | The agent's own role stops there | Still holds |
| Contracts that need approval | Roles targets | **Contract** | Not in the agent's role at all | Still holds |
| Approval of one exact transaction | n/a | **Signature** | Only an owner-signed Safe transaction can use the approval role | Nobody else can approve |
| Everything above, for approved payments | The same conditions and allowances | **Contract** | The approval role has the same rules | An approval cannot exceed the policy |
| An approval works once, and only before its deadline | Safe nonce, `ApprovalCheck` | **Contract** | Nonce used up; batch reverts | Still holds |
| Approved recipients | Roles condition | **Contract** | `Or` of `EqualTo` | Still holds |
| Approved tokens | Roles targets | **Contract** | Only those token contracts are in scope | Still holds |
| Approved contracts and methods | Roles targets and functions | **Contract** | Only those functions are in scope | Still holds |
| No ETH, no delegatecall, no `approve` | Roles options | **Contract** | Not permitted for any function | Still holds |
| Expiry | Condition on every function | **Contract** | `ExpiryCondition` | Still holds |
| Switching off, removing the agent | Role membership | **Contract** | Removed once the owner's transaction lands | Owner can do it without Wally |
| Policy change | Roles is owned by the Safe | **Signature** | Only the owner can sign it | Nobody else can change it |
| A limit change keeps what was spent | n/a | **Contract** | `BudgetCheck` cancels a change based on old numbers | The change reverts |
| Stop while a removal is waiting for a signature | Database | Service | Wally stops relaying | The agent can still pay directly, within its limits |
| Expiry of a request nobody signed, and at most 5 waiting | Database | Service | API and worker | Nothing can run without a signature |
| Budget reservations, request limits, reasons | Database | Service | API | Convenience only |
| Payments made without the API | Database | Monitored | Event scanner | History is incomplete; limits hold |
| Rules changed outside Wally | Database | Monitored | Event scanner; relaying stops | History is incomplete; the chain's rules apply |

## 3. Policy schema

```ts
type PolicyRules = {
  tokens: {                         // 1 or 2, each with its own limits
    token: "USDC" | "EURC";
    perPayment: string; daily: string;            // exact decimal text, such as "2.50"
    weekly: string | null; monthly: string | null;
    withoutApproval?: { perPayment: string; daily: string };  // above this the owner has to approve
  }[];
  recipients: { address: `0x${string}`; label: string }[];               // 1 to 50, shared by the tokens
  contracts: { address: `0x${string}`; label: string; methods: string[]; needsApproval?: boolean }[];  // e.g. ["claim(uint256)"]
  expiresAt: string;                // ISO 8601, UTC
};
```

| Field | Rule |
|---|---|
| Amounts | Decimal text, over 0, at most 6 decimal places, fits `uint128`. Never floating point |
| Limits | Payment ≤ day ≤ week ≤ month |
| `withoutApproval` | Optional. Up to the token's own limits, and payment ≤ day. `"0"` for the payment means every payment needs approval. Left out, the agent pays alone up to the normal limits |
| `needsApproval` | Optional. The agent cannot call that contract by itself |
| `recipients` | Unique. Not the zero address, the wallet, its Roles contract or a token contract |
| `contracts` | At most 10 methods in total. The address must hold code. Not the wallet, its Roles contract, Safe or Zodiac infrastructure, Permit2 or a supported token |
| `methods` | Methods that move tokens or let others move them (`transfer`, `approve`, `permit` and similar) are refused for every contract |
| `expiresAt` | 1 hour to 365 days ahead |

`parsePolicy` in `packages/shared` applies these rules. The dashboard uses it before sending and the API uses it again. Contract code is checked by the API only.

**Approval never widens a policy.** The normal limits are the most that can be paid, with or without approval. To pay more, or someone new, the owner publishes a new version. Approved payments use the same daily, weekly and monthly budgets as the agent's own.

**Approved contracts carry their own risk.** Roles limits *which* method runs, not what it does. Tokens it moves do not count against the limits, its arguments are not restricted, and an upgradeable contract can change later. The list of refused methods stops obvious mistakes. It cannot recognise every dangerous method.

## 4. Evaluation

Every check runs, so an answer lists every reason.

| Order | Check | Reason codes |
|---|---|---|
| 1 | Agent and wallet are usable | `agent_disabled`, `wallet_not_ready` |
| 2 | The agent has a policy, and the chain accepts its role now | `no_policy`, `no_access`, `access_ending`, `rules_changed` |
| 3 | Policy has not ended (with a 60 s margin) | `policy_expired` |
| 4 | Type is `transfer` or `call` | `unsupported_transaction` |
| 5 | Token, or contract and method | `token_not_approved`, `contract_not_approved`, `method_not_approved` |
| 6 | Recipient | `recipient_not_approved` |
| 7 | Amount and limits, after reservations | `invalid_amount`, `over_payment_limit`, `over_daily_limit`, `over_weekly_limit`, `over_monthly_limit` |
| 8 | Balance, after reservations | `insufficient_balance` |
| 9 | Approval was asked for, but there is nothing to approve | `approvals_not_enabled` |
| 10 | May the agent do this alone? | `over_alone_payment`, `over_alone_limit`, `contract_needs_approval`, `approval_requested` |

Any code from rows 1 and 2 gives `INSUFFICIENT_PERMISSION`; otherwise an ended policy gives `POLICY_EXPIRED`; otherwise any code from rows 4 to 9 gives `REJECTED`. Only when nothing refuses the request do the codes in row 10 give `REQUIRES_APPROVAL`. So a payment over the policy's limits is refused, never sent for approval. If the chain cannot be read, the API answers 503 and records nothing.

## 5. Spending-limit accounting

**On-chain (authoritative).** Roles stores a balance and a window start for each token and period. A payment lowers every balance; when the period has passed, the balance returns to the limit.

**Off-chain (predictive).** `available = on-chain balance − reserved`, where reserved is the sum of payments in `awaiting_signature` (for 5 minutes), `queued` and `submitted`, and of approvals the owner has signed. A request that still waits for the owner reserves nothing, so an agent cannot block a wallet by asking. Decisions for one wallet run one at a time under a row lock. Reservations are read before the chain, so a payment finishing in between is counted twice for a moment, never missed.

| Case | Behaviour |
|---|---|
| **Window boundary** | Windows are fixed, not rolling. An agent can spend the full limit just before a refill and again just after: up to **2×** in a short time. The form says so |
| "Monthly" | 30 days |
| Window start | When the limit is first set, not midnight. A limit added later starts counting then |
| Failed payments | Do not consume budget |
| Approved payments | Use the daily, weekly and monthly budgets, but not the budget the agent has without approval |
| Refunds from a recipient | Do not restore budget |
| New policy version, new agent, switching off and on | What was spent carries over. Budgets belong to the wallet |
| Lowering a limit below what was spent, then raising it | Only the part up to the lower limit is remembered. This takes two owner signatures |

**Changing a limit.** Roles can only overwrite a balance, so the new one is calculated before the owner signs. If the agent pays in between, that number is out of date, and applying it would hand the money out twice. The batch therefore calls [`BudgetCheck`](SMART-ACCOUNT.md#budget-check) first, which reverts the whole change. Wally then asks the owner to sign again with new numbers. An agent can delay a limit change this way by paying repeatedly, within its current limits. It cannot delay removal, which never uses the check.

## 6. Policy lifecycle

`awaiting_signature` → `submitted` → `active` → `superseded`, `disabled` or `revoked`. A version can also end as `cancelled` or `failed`. Expiry is not a stored status: the chain's clock decides.

- Every edit is a **new version**. Stored rules are never changed: the application's database role has no permission to update them.
- One owner signature installs a version and removes the previous roles, which also ends payments and approvals signed under it.
- A version has a second role, for approved transactions, only if something in it needs approval ([SMART-ACCOUNT §5](SMART-ACCOUNT.md#5-permission-model)).
- Open approval requests are cancelled as soon as the owner asks to disable or remove the policy, and once a new version is in force.
- A version becomes `active` only after the worker finds every rule in the transaction's events and reads the limits back.
- **Disable** removes both roles on-chain and keeps the agent linked. **Remove** also unlinks it. Both need one signature.

## 7. Edge cases and failure behaviour

| Situation | Behaviour |
|---|---|
| RPC unavailable | 503 `chain_unavailable`. Never a cached value |
| Limits on-chain differ from the stored policy, or rules changed outside Wally | `rules_changed`: relaying stops until the owner publishes a new version |
| Policy ends or budget runs out between decision and execution | The contract reverts; the payment is `failed` with that reason |
| Agent pays without the API | Same limits. Recorded with `source: "direct"` once the scanner sees it |
| Zero-value transfer to an approved recipient | The API refuses it. On-chain it succeeds and moves nothing |
| Address in different letter case | Same address |

## 8. Testing

| Kind | Where |
|---|---|
| Unit | `contracts/test`, `packages/shared/test/policy.test.ts` |
| Fork, contracts called directly without the API | `packages/shared/test/policy.fork.test.ts`, `approval.fork.test.ts` |
| **Agreement** | Both files run one table of cases through the evaluator and the contracts and fails if they differ |
| API with real Postgres and contracts | `apps/api/test/policy.integration.test.ts`, `approvals.integration.test.ts` |
| Browser | `apps/web/e2e/dashboard.mts` |
| Live Base Sepolia | `pnpm --filter @wally/api verify-live-policy`. Does not cover approvals |

## 9. Designed but not built

- Limits on the arguments of approved contract methods.
- Limits per recipient or per category.
