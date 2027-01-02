# Wally: System Architecture

How the parts fit together and who is trusted with what. Contract detail is in [SMART-ACCOUNT](SMART-ACCOUNT.md); the transaction state machine is in [TRANSACTIONS](TRANSACTIONS.md).

## 1. Overview

```mermaid
flowchart TB
    subgraph Dev["Developer's environment (untrusted by the wallet)"]
        AG[AI agent] --> SDK[Wally SDK]
        AK[(Agent key)] -. signs locally .-> SDK
    end
    subgraph Human["Wallet owner"]
        OW[Own wallet app<br/>holds owner key]
    end
    subgraph Wally["Wally service"]
        WEB[Dashboard<br/>Next.js]
        API[API and policy evaluator<br/>Node, TypeScript]
        WRK[Worker<br/>relay, watch, webhooks]
        DB[(PostgreSQL<br/>state and job queue)]
        RK[(Relayer key<br/>gas ETH only)]
        WEB --> API
        API <--> DB
        WRK <--> DB
        RK -.-> WRK
    end
    subgraph Chain["Base Sepolia"]
        ROLES[Roles Modifier v2.1.1<br/>agent limits]
        SAFE[Safe v1.4.1<br/>holds the tokens]
        EXP[Expiry, budget and approval checks<br/>Wally's own contracts]
        USDC[USDC, EURC]
        ROLES -- checks expiry --> EXP
        ROLES -- execTransactionFromModule --> SAFE
        SAFE -- transfer --> USDC
    end
    SDK -- "API key + agent signature" --> API
    OW -- "session + owner signature" --> WEB
    WRK -- "agent-signed payment" --> ROLES
    WRK -- "owner-signed transaction" --> SAFE
    WRK -- "reads receipts and events" --> Chain
```

> **Built so far:** everything above except the SDK. Human approval (§4.3) is built, and one approved payment has run on the live network.

The API and worker are **one deployable Node service** with two entry points, sharing one database. There are no other services. The hosted preview starts both in one container with `start:all` ([D24](DECISIONS.md#d24-a-free-hosted-preview)).

## 2. Component responsibilities

| Component | Responsible for | Never does |
|---|---|---|
| **SDK** | Calls the API, builds and signs the agent's payload locally | Send the agent key anywhere |
| **Dashboard** | Shows state; decodes what the owner is about to sign; collects the owner's signature through their wallet app | Hold keys, decide policy |
| **API** | Authentication, validation, off-chain policy evaluation, budget reservation | Sign payments |
| **Worker** | Simulates, broadcasts, tracks, reconciles, delivers webhooks | Alter a signed payload |
| **PostgreSQL** | Intent, decisions, status, audit log, job queue | Act as the source of truth for balances or permissions |
| **Safe** | Holds funds; executes only owner-signed transactions or calls from an enabled module | Know about agents |
| **Roles Modifier** | Decides whether an agent-signed call is inside its role | Hold funds |
| **Expiry condition** | Answers "is the policy still in date?" | Store anything |
| **Approval check** | Cancels an approval after its deadline, records which request it was | Store anything, authorise anything |

**Source of truth:** the chain, for ownership, permissions, budget and balances. The database, for intent, reasons and history. When they disagree, the chain wins and the database is repaired ([TRANSACTIONS §9](TRANSACTIONS.md#9-monitoring-and-reconciliation)).

## 3. Where policy is enforced

Every agent payment is checked twice, for different reasons.

1. **Off-chain, by the API.** Fast, explains itself, and can route to a human. It is a *convenience and safety net*. Anyone holding the agent's key can go around it.
2. **On-chain, by the Roles contract.** Runs inside the same transaction that moves the money. It cannot be skipped, because the Safe only accepts instructions from its owner or from this contract.

**Why frontend or backend checks alone are not enough:** a check only binds those who are forced through it. If the agent held a key that could move funds directly, a backend check would bind nobody. If the backend held that key, a backend compromise would drain every wallet. Putting the check between the key and the funds removes both failure modes.

## 4. Flows

### 4.1 Wallet creation

> **Phase 1** splits this flow. The owner creates a wallet (address only), deploys it, and links an agent later with one signature. **Phase 2** replaces the link with a spending policy, still one signature. The worker re-reads each wallet's owner, modules and agent access every 5 minutes, and a scanner reads Safe and Roles events for payments and rule changes made without Wally.

```mermaid
sequenceDiagram
    autonumber
    actor H as Owner
    participant W as Dashboard
    participant A as API
    participant R as Worker (relayer)
    participant C as Base Sepolia

    H->>W: Sign in with wallet, register agent address
    H->>W: Define policy
    W->>A: POST /v1/wallets
    A->>A: Validate policy, store wallet as "deploying"
    R->>C: Deploy Safe (owner = human, 1 of 1, no modules)
    C-->>R: Safe address
    A-->>W: Status "awaiting_owner_signature"
    W->>C: Read Safe: owner, threshold, modules, implementation
    W->>W: Decode the setup transaction and show it in plain words
    H->>W: Sign one Safe transaction in own wallet app
    W->>A: POST signature
    R->>C: Submit signed setup (deploy Roles, enable it, set policy)
    C-->>R: Receipt
    R->>C: Read back role, budget, modules
    A-->>W: Status "active"
    H->>C: Send test USDC to the Safe
```

The relayer can deploy the Safe unaided because deployment grants it nothing: the owner is fixed at creation. Everything that grants power needs the owner's signature.

### 4.2 Agent payment, within policy

```mermaid
sequenceDiagram
    autonumber
    participant G as Agent
    participant S as SDK
    participant A as API
    participant R as Worker (relayer)
    participant M as Roles contract
    participant F as Safe
    participant U as USDC

    G->>S: request(to, amount)
    S->>A: POST /v1/transactions + Idempotency-Key
    A->>A: Authenticate, evaluate, reserve budget
    A-->>S: "awaiting_signature" + parameters
    S->>S: Rebuild payload from own arguments, sign with agent key
    S->>A: POST /v1/transactions/{id}/signature
    A->>A: Verify signer and payload, set "queued"
    R->>M: Simulate, then broadcast
    M->>M: Check signature, role, recipient, amount, budget, expiry
    M->>F: execTransactionFromModule
    F->>U: transfer(to, amount)
    R->>R: Verify receipt and Transfer event
    A-->>S: "confirmed"
    S-->>G: Result
```

The agent signs only *after* an `allow` decision. This matters because a signed payload has no built-in deadline ([TRANSACTIONS §5](TRANSACTIONS.md#5-signed-payloads-stay-live)).

### 4.3 Human approval

```mermaid
sequenceDiagram
    autonumber
    participant G as Agent
    participant A as API
    participant W as Dashboard
    actor H as Owner
    participant R as Worker (relayer)
    participant F as Safe
    participant C as ApprovalCheck
    participant M as Roles

    G->>A: POST /wallets/{id}/transactions
    A->>A: Within the policy, but above what the agent may do alone
    A-->>G: "awaiting_approval" + reasons + approvalId
    A-->>W: Listed for the owner
    H->>W: Review the exact transaction
    alt Owner approves
        W->>A: POST /approvals/{id}/prepare
        A->>A: Evaluate again, simulate, set the deadline
        A-->>W: Safe transaction with current nonce
        W->>W: Rebuild it from the request and compare
        H->>W: Sign in own wallet app
        W->>A: POST /approvals/{id}/approve
        R->>F: execTransaction(batch, owner signature)
        F->>F: Verify owner signature, use up the nonce
        F->>C: check(request, agent, version, deadline)
        F->>M: execTransactionWithRole(call, approved-v<n>)
        M->>M: Recipient, limits, budgets, end date
        M->>F: transfer(to, amount)
        A-->>G: "confirmed"
    else Owner rejects
        W->>A: POST /approvals/{id}/reject
        A-->>G: "rejected"
    else No answer in time
        A-->>G: "expired"
    end
```

Approval does not unlock the agent, and the agent never receives it. It is one exact transaction, signed by the owner, that still has to pass the policy in the Roles contract. The status in the database only tells the worker to send it: setting it to approved without the signature moves nothing. Decision [D5](DECISIONS.md#d5-human-approval-mechanism) explains the choice.

### 4.4 Data and event flow

| Event | Produced by | Consumed by |
|---|---|---|
| Decision and status changes | API, worker | `audit_events`, webhooks, dashboard (polling every 2 s) |
| `HashExecuted`, `ConsumeAllowance` | Roles | Worker: match to a transaction, reconcile budget |
| `AssignRoles`, `ScopeFunction`, `SetAllowance` | Roles | Worker: detect permission changes made outside Wally |
| `Transfer` from the Safe | USDC | Worker: verify amounts; detect external payments |
| `EnabledModule`, `AddedOwner`, `ExecutionSuccess` | Safe | Worker: detect ownership or module changes |

## 5. Trust boundaries

| Boundary | What crosses it | Treated as |
|---|---|---|
| Agent → API | Requests, signatures | Untrusted. The agent may be prompt-injected |
| Browser → API | Session, owner signatures | Session is authenticated; money and permissions also need a signature |
| API → owner's wallet app | Data to sign | **The weakest link.** A malicious dashboard could present harmful data ([SECURITY T9](SECURITY.md#t9-backend-or-dashboard-compromise)) |
| Worker → chain | Signed payloads | Can be withheld or delayed, not altered |
| RPC provider → worker | Chain state | Semi-trusted; can lie or be stale ([SECURITY T10](SECURITY.md#t10-rpc-or-provider-manipulation)) |

**If one party is fully compromised:**

| Compromised | Can | Cannot |
|---|---|---|
| Agent or agent key | Spend within policy, to approved recipients | Exceed limits, change policy, reach other wallets |
| Agent's API key only | Create and read that agent's requests | Move funds: no agent signature |
| Wally backend and relayer | Refuse service, show false data, replay a live signed payload, attempt to trick the owner, spend the relayer's gas ETH | Move funds or change policy without a signature |
| Owner key | Everything | n/a |

## 6. Failure scenarios

| Failure | Effect | Response |
|---|---|---|
| API down | No new relayed payments | Owner can still use the Safe directly; funds unaffected |
| Worker crashes mid-broadcast | Transaction may or may not be on-chain | On restart, look up the recorded hash before doing anything else |
| RPC down | Cannot simulate or broadcast | Stay `queued`, back off, switch to the second provider |
| Relayer out of ETH | Payments stall | `service.alert` and a warning on the Monitoring page below 0.0002 ETH; stay `queued` |
| Free server asleep | No scans, retries or alerts | A schedule wakes it every 4 hours ([D25](DECISIONS.md#d25-webhook-messages-are-saved-with-the-change)) |
| Webhook receiver down | Its messages wait | Six retries over about 15 hours, then `failed`; the owner can send again |
| Off-chain budget differs from chain | A payment allowed by the API may revert | Simulation catches it; chain value replaces the local one |
| Owner loses key | Wallet unrecoverable in the MVP | Documented limitation; test funds only |
| USDC paused or address blocked by issuer | Transfers revert | Report as `failed`; outside Wally's control |

## 7. External dependencies

| Dependency | Used for | If it disappears |
|---|---|---|
| Safe v1.4.1 contracts | Account | Already deployed and not upgradeable by third parties |
| Zodiac Roles v2.1.1 contracts | Agent limits | Same; future fixes would need migration |
| Circle USDC (Base Sepolia) | Asset | MVP cannot run |
| Base Sepolia sequencer | Execution | Payments stall |
| RPC provider | Chain access | Use a second one. Base describes its public endpoint as rate limited and [not suitable for production](https://docs.base.org/base-chain/quickstart/connecting-to-base.md) |
| Managed PostgreSQL | State | Service down; funds unaffected |

Wally deliberately does **not** depend on the hosted Safe Transaction Service, the hosted Zodiac API, or an ERC-4337 bundler.

## 8. Repository layout

```
apps/web          Next.js dashboard
apps/api          HTTP API and worker entry points
packages/shared   Addresses, ABIs, encoding, decoding and chain reads, used by the API and dashboard
packages/sdk      Public TypeScript SDK (not started)
contracts         Foundry project: expiry condition and budget check
```

`packages/shared` is the contract between the three developers. The SDK, API and dashboard must use the *same* payload encoder.
