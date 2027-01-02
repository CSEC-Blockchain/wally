# Wally: Backend and API Specification

Base path `/v1`, JSON over HTTPS. **Section 5 lists what is implemented.** Sections 3 and 4 also describe later phases, and section 5 takes precedence where they differ.

## 1. Conventions

| Topic | Rule |
|---|---|
| Amounts | Decimal strings in USDC (`"3.50"`), never numbers |
| Addresses | Accepted in any case, returned checksummed |
| Times | ISO 8601 UTC |
| IDs | Prefixed: `agt_`, `wal_`, `pol_`, `txn_`, `apr_`, `act_`, `whk_`, `key_`, `evt_` |
| Lists | `?limit=` (default 20, max 100) and `?cursor=`; response `{ data, nextCursor }` |
| Access to another project's resource | 404, never 403, so existence is not revealed |

**Error shape**

```json
{ "error": { "code": "idempotency_conflict", "message": "Key was used with a different body.", "requestId": "req_…", "details": {} } }
```

**Errors any endpoint can return:** 400 `invalid_request`, 401 `unauthenticated`, 403 `insufficient_scope`, 404 `not_found`, 429 `rate_limited`, 500 `internal_error`, 503 `chain_unavailable`. Tables below list only additional ones.

A policy rejection is **not** an HTTP error. It is a successful evaluation: 201 with `status: "rejected"`.

## 2. Authentication

| Credential | Held by | Proves | Allows |
|---|---|---|---|
| **Session** cookie | Human | Control of a wallet address, via Sign-In with Ethereum ([EIP-4361](https://eips.ethereum.org/EIPS/eip-4361)) | Everything in the project except what needs an owner signature |
| **Project key** `wly_proj_…` | Developer's server | Project membership | Register agents, draft wallets and policies, read |
| **Agent key** `wly_agt_…` | One agent | Which agent is calling | Request and read that agent's own transactions |
| **Agent signature** | Agent's signer key | Authorisation of one exact payment | Execution through Roles |
| **Owner signature** | Human's wallet app | Authorisation of one exact Safe transaction | Setup, policy change, approval, revocation |

Credentials identify; **signatures authorise**. An agent key links a caller to one agent, and through it to one wallet. Stealing it does not allow a payment, because the matching signature is still missing.

- Keys are 256-bit random, shown once, stored as SHA-256 hashes with a visible prefix, and sent as `Authorization: Bearer`.
- Sessions: `HttpOnly`, `Secure`, `SameSite=Lax`, 12-hour life; state-changing requests also check `Origin`.
- An agent key can never approve, change policy, pause, or create keys.

## 3. Endpoints

Auth column: **S** session, **P** project key, **A** agent key.

### 3.1 Sign-in

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /auth/nonce` | none | `{}` | `{ nonce, expiresAt }` | |
| `POST /auth/verify` | none | `{ message, signature }` | `{ user }` and session cookie | 401 `invalid_signature`, `nonce_expired`, 403 `not_invited` |
| `POST /auth/logout` | S | | 204 | |

Validation: domain and chain ID must match; nonce is single-use for 5 minutes. A first sign-in creates a user and a default project.

### 3.2 Agents and keys

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /agents` | S, P | `{ slug, name, signerAddress }` | 201 `Agent` | 409 `slug_taken`, 409 `signer_in_use`, 422 `signer_is_contract` |
| `GET /agents`, `GET /agents/{id}` | S, P | | `Agent` | |
| `POST /agents/{id}/disable` | S | | `Agent` | |
| `POST /agents/{id}/api-keys` | S, P | `{ name }` | 201 `{ id, prefix, secret }` | |
| `POST /api-keys` | S | `{ name }` | 201, a project key | |
| `DELETE /api-keys/{id}` | S | | 204, immediate | |

```ts
type Agent = { id: string; slug: string; name: string; signerAddress: string;
               status: "active" | "disabled"; walletId: string | null; createdAt: string };
```

Validation: `slug` is `^[a-z0-9-]{3,40}$`; `signerAddress` must have no code on Base Sepolia and must not be the owner's address. Disabling an agent stops API use only; the response includes `onChainAccess: true` until its role is revoked.

### 3.3 Wallets

**`POST /wallets`** (S, P)

```ts
// Request
{ agentId: string;          // "agt_…" or the agent's slug
  ownerAddress?: string;    // defaults to the signed-in user; required with a project key
  policy?: PolicyInput }    // may be added before activation

// Response 201
type Wallet = {
  id: string; agentId: string; chainId: 84532;
  status: "deploying" | "awaiting_owner_signature" | "activating"
        | "active" | "paused" | "revoked" | "setup_failed";
  address: string | null; rolesAddress: string | null; roleKey: string | null;
  ownerAddress: string; activePolicyVersion: number | null;
  setupUrl: string | null;  // where the owner reviews and signs
  balance: { usdc: string; asOf: string } | null; createdAt: string };
```

Validation: `ownerAddress` must belong to a project member who has signed in, and have no contract code (the MVP supports plain-account owners only). Errors: 409 `agent_has_wallet`, 422 `invalid_owner`, 422 `invalid_policy`.

A project key can *draft* a wallet; it cannot activate one. Only the owner's signature does that.

| Endpoint | Auth | Purpose | Errors |
|---|---|---|---|
| `GET /wallets`, `GET /wallets/{id}` | S, P, A (own wallet) | Retrieve | |
| `POST /wallets/{id}/activate` | S | Create the setup owner action | 409 `policy_required`, `wallet_wrong_status` |
| `POST /wallets/{id}/pause` | S | Stop relaying now. Service-enforced | 409 `wallet_wrong_status` |
| `POST /wallets/{id}/resume` | S | Undo pause | 409 `wallet_wrong_status` |
| `POST /wallets/{id}/revoke` | S | Pause, then create an on-chain revocation owner action | 409 `wallet_wrong_status` |

`pause` returns `{ wallet, warning: "on_chain_access_remains" }` so no client can mistake it for revocation.

### 3.4 Policies

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /wallets/{id}/policies` | S, P | `PolicyInput` | 201 `PolicyVersion` in `draft` | 422 `invalid_policy`, 422 `unsupported_policy` |
| `POST /wallets/{id}/policies/{version}/activate` | S | | `{ ownerActionId }` | 409 `policy_wrong_status`, `owner_action_in_progress` |
| `GET /wallets/{id}/policies` | S, P | | All versions | |
| `GET /wallets/{id}/policy` | S, P, A | | Active version and `budget` | 404 if none |

`PolicyInput` is the `Policy` type in [POLICY-ENGINE §3](POLICY-ENGINE.md#3-policy-schema) without `version`. `budget` is `{ limit, spent, reserved, available, refillsAt, asOf }`. There is no `PATCH`: a change is a new version.

### 3.5 Owner actions

Anything the owner must sign on-chain follows one pattern.

```ts
type OwnerAction = {
  id: string; walletId: string;
  kind: "activate_wallet" | "update_policy" | "revoke_agent" | "approve_payment";
  status: "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "cancelled";
  summary: { title: string; lines: string[] };  // convenience only, see note
  txHash: string | null };
```

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /owner-actions/{id}` | S | | `OwnerAction` | |
| `POST /owner-actions/{id}/prepare` | S | | `{ safeTx, typedData, safeTxHash }` with the current Safe nonce | 409 `owner_action_in_progress` |
| `POST /owner-actions/{id}/signature` | S | `{ safeTxHash, signature }` | 202 `OwnerAction` | 409 `safe_nonce_stale`, 422 `invalid_signature` |
| `POST /owner-actions/{id}/cancel` | S | | `OwnerAction` | 409 if already signed |

**The dashboard must decode `safeTx.data` itself** and show that, not `summary`. The API verifies that the signature recovers to the wallet's on-chain owner.

### 3.6 Transactions

**`POST /transactions`** (A only). Header `Idempotency-Key` required, 1 to 128 characters.

```ts
// Request
{ walletId: string; to: string; token: "USDC"; amount: string;
  memo?: string }           // up to 280 characters; untrusted text, off-chain only

// Response 201 (200 on idempotent replay)
type Transaction = {
  id: string; walletId: string; agentId: string | null;
  path: "agent" | "owner" | "external";
  to: string; token: "USDC"; amount: string; memo: string | null;
  status: "rejected" | "awaiting_signature" | "pending_approval" | "queued"
        | "submitted" | "confirmed" | "failed" | "declined" | "expired";
  decision: { outcome: "allow" | "require_approval" | "reject";
              reasons: { code: string; message: string }[]; policyVersion: number } | null;
  signing: { chainId: number; rolesAddress: string; roleKey: string;
             salt: string } | null;     // only in awaiting_signature
  approvalId: string | null; txHash: string | null;
  failureCode: string | null; signatureLive: boolean;
  createdAt: string; confirmedAt: string | null; finalizedAt: string | null };
```

Errors: 400 `idempotency_key_required`, 409 `idempotency_conflict`, 404 if the wallet is not this agent's.

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /transactions/{id}/signature` | A | `{ signature }` | 202 `Transaction` in `queued` | 409 `transaction_wrong_status`, 422 `invalid_signature` |
| `GET /transactions/{id}` | S, P, A (own) | `?waitSeconds=0..25` long-polls for a status change | `Transaction` | |
| `GET /transactions` | S, P, A (own) | `?walletId&status&path&from&to` | List | |

Validation for signatures: the server rebuilds the payload from its *stored* transaction and requires the signer to be the registered agent address. It never accepts calldata from the client.

### 3.7 Approvals

Implemented. An agent key is refused on `prepare`, `approve` and `reject`.

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /approvals` | S, A (own) | `?walletId&open=true&limit&cursor` | `{ data, nextCursor }`, newest first | |
| `GET /approvals/{id}` | S, A (own) | | `Approval` | |
| `POST /approvals/{id}/prepare` | S (wallet owner) | | `{ safeTx, safeTxHash, chainId, safeAddress, validUntil }` | 409 `approval_wrong_status`, `approval_expired`, `approval_not_possible`, `policy_changed` |
| `POST /approvals/{id}/approve` | S (wallet owner) | `{ safeTxHash, signature }` | 202 `Approval` | The same, and 409 `approval_changed`, `safe_nonce_stale`, `owner_action_in_progress`, 422 `invalid_signature` |
| `POST /approvals/{id}/reject` | S (wallet owner) | `{ note? }` | `Approval` | 409 `approval_wrong_status`, `approval_expired` |
| `POST /approvals/{id}/cancel` | S (wallet owner), A (own, while `PENDING`) | | `Approval` | 409 `approval_wrong_status`, `approval_expired` |

```ts
type Approval = {
  id: string; walletId: string; walletName: string; transactionId: string;
  agentId: string; agentName: string; agentAddress: Address; policyVersion: number;
  request: { type: string; token: string | null; to: string | null; amount: string | null };
  call: { to: Address; data: Hex; value: "0" };          // the exact call, built by the API
  decision: { outcome: "REQUIRES_APPROVAL"; reasons: { code: string; message: string }[] };
  reason: string | null;                                 // the agent's own words, unverified
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "EXECUTING" | "EXECUTED" | "FAILED" | "CANCELLED";
  expiresAt: string; createdAt: string; decidedAt: string | null; note: string | null;
  signedUntil: string | null; safeTxHash: Hex | null; signatureLive: boolean;
  failureCode: string | null; txHash: Hex | null; settledAt: string | null;
};
```

`approve` **is** the owner's signature on that Safe transaction. There is no endpoint that approves without one, and nothing the API stores can replace it. The dashboard rebuilds the transaction from the request and refuses to sign anything else.

### 3.8 Webhooks

Built, for the signed-in owner only. The secret of a webhook lets its holder forge messages, so an agent's key cannot manage webhooks.

| Endpoint | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `POST /webhooks` | S | `{ url, events[] }` | 201 with `secret`, shown once | 422 `invalid_url`, 409 `too_many_webhooks` (10), 503 `webhooks_off` |
| `GET /webhooks` | S | | `{ data: [{ id, url, events, createdAt }] }` | |
| `DELETE /webhooks/{id}` | S | | 204. Waiting messages are cancelled | |
| `POST /webhooks/{id}/test` | S | | 202. Sends `webhook.test` | |
| `GET /webhooks/{id}/deliveries` | S | `?limit&cursor` | `{ id, eventId, type, status, attempts, nextAttemptAt, responseCode, error, deliveredAt, createdAt }`, newest first | |
| `POST /webhook-deliveries/{id}/resend` | S | | 202. The same message again, with the same `id` | 409 `delivery_pending` |

| Event | Sent when | `data` |
|---|---|---|
| `transaction.updated` | A payment is created or changes status | `transaction: { id, walletId, approvalId, status, source, failureCode, reasons, txHash }` |
| `approval.created`, `approval.decided` | An agent asks; the owner decides, or the time runs out | `approval: { id, transactionId, walletId, status, … }` |
| `wallet.updated` | A wallet or an agent's access changes | `wallet: { id, change, code, txHash }` |
| `policy.activated` | A policy comes into force | `policy: { walletId, version, txHash }` |
| `wallet.alert` | Something needs the owner's attention ([3.10](#310-status-and-alerts)) | `alert: { code, walletId, transactionId, approvalId, txHash }` |
| `service.alert` | Wally itself has a problem. The only code is `gas_low` | `alert: { code }` |

```json
{ "id": "evt_…", "type": "transaction.updated", "createdAt": "…", "data": { "transaction": { } } }
```

- **Content:** IDs, statuses and reasons. Amounts, recipients and notes are left out. Read them from the API.
- **Signature:** `Wally-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>`. Receivers reject anything older than 5 minutes. The [example receiver](../examples/webhook-receiver/README.md) does this.
- **Delivery:** at least once, unordered. Receivers de-duplicate on `id`. Success is any 2xx within 10 s. Retries after 10 s, 1 min, 5 min, 30 min, 2 h and 12 h, then marked `failed`. Deliveries are kept for 30 days.
- **Saved with the change:** a message is stored in the same database transaction as the change it reports, so neither exists without the other.
- **URL safety:** HTTPS only; private, loopback and link-local addresses refused at registration *and* at connection time; redirects not followed.

### 3.9 Audit

`GET /audit-events?walletId&type&cursor` (S): list of `{ id, type, actor, walletId, transactionId, data, createdAt }`.

### 3.10 Status and alerts

Built, for the signed-in owner only.

| Endpoint | Response |
|---|---|
| `GET /status` | `worker: { running, seenAt }`, `chain: { blocksBehind, readAt }`, `gas: { balance, low }`, `stuckPayments`, `webhooks: { on, waiting, failed }`. Payments and webhooks are the owner's own |
| `GET /alerts` | `{ data: [{ id, code, walletId, walletName, transactionId, approvalId, txHash, createdAt }] }`. Open alerts, newest first |
| `POST /alerts/{id}/dismiss` | 204. Nothing else changes |

| Alert code | Meaning |
|---|---|
| `paid_without_wally` | The agent paid directly on the chain. The policy still applied |
| `rules_changed` | The wallet's rules changed outside Wally |
| `wallet_changed` | The Safe's owners or modules changed |
| `unexpected_access` | An agent has access that Wally did not expect |
| `unexpected_result` | A transaction succeeded without doing what was asked |

## 4. Backend responsibilities

| Does | Does not |
|---|---|
| Authenticate, validate, evaluate, reserve, relay, reconcile, notify | Hold owner or agent keys |
| Rebuild every payload from stored intent | Relay arbitrary calldata |
| Verify every signature before spending gas | Treat its own policy check as a guarantee |

**Rate limits (initial):** 60 transaction requests per minute per agent; 600 requests per minute per project; 10 per minute per IP on `/auth/*`. At most 20 transactions per wallet in non-final states.

## 5. Implemented

**S** signed-in owner, **A** agent key. Everything else in sections 3 and 4 is still a design, including project keys, pausing and long-polling. Approvals are in [section 3.7](#37-approvals), webhooks in [3.8](#38-webhooks), status and alerts in [3.10](#310-status-and-alerts).

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /auth/nonce`, `/auth/verify`, `/auth/logout` | none, none, S | Sign-In with Ethereum. The message must name this site, this chain and a single-use nonce |
| `GET /me` | S | The signed-in owner |
| `POST /agents`, `GET /agents`, `GET /agents/{id}` | S | Register and read agents |
| `POST /agents/{id}/disable` | S | Stops the agent's API keys. `onChainAccess` stays true until revocation |
| `POST /agents/{id}/api-keys`, `DELETE /api-keys/{id}` | S | Issue (shown once) and revoke agent keys |
| `GET /agents/{id}/api-keys` | S | The newest 100 keys, revoked ones included: `{ id, name, prefix, createdAt, lastUsedAt, revokedAt }`. Never the secret |
| `POST /wallets` | S | `{ name, chainId? }` with an `Idempotency-Key` header. Reserves an address, sends nothing. 201, or 200 for a repeat |
| `GET /wallets`, `GET /wallets/{id}` | S; the second also A | Metadata and deployment status |
| `POST /wallets/{id}/deploy` | S | 202. Repeating it is harmless |
| `GET /wallets/{id}/balance` | S, A | `{ usdc, blockNumber, asOf }`, read from the chain on every call |
| `GET /wallets/{id}/events` | S | `?limit&cursor`. The wallet's audit events, newest first |
| `POST /wallets/{id}/delegation` | S | `{ agentId, expiresAt }`. Creates a link and the owner action to sign |
| `GET /wallets/{id}/delegation` | S, A | Stored record plus `onChain`: whether the chain authorises the agent now |
| `POST /wallets/{id}/delegation/revoke` | S | Creates the revocation for the owner to sign |
| `POST /wallets/{id}/delegation/check` | A | Returns the one call the agent must sign to prove its access |
| `GET /delegation-checks/{id}`, `POST …/signature` | A | Submit that signature once; the worker relays it |
| `GET /owner-actions/{id}`, `POST …/prepare`, `/signature`, `/cancel` | S | As in section 3.5. Kinds: `link_agent`, `install_policy`, `disable_policy`, `revoke_agent`. Approvals have their own endpoints, and are refused here with 409 `use_approval` |
| `POST /wallets/{id}/policies` | S | `{ agentId, policy }` with [`PolicyRules`](POLICY-ENGINE.md#3-policy-schema). Creates a version and the owner action to sign. 201 `{ policy, ownerAction }`. 422 `invalid_policy` lists each wrong field in `details.fields` |
| `GET /wallets/{id}/policies`, `/policies/{version}` | S | Every version. There is no update or delete |
| `GET /wallets/{id}/policy` | S, A | The version in force, or the one switched off, with live `budgets`: `limit`, `spent`, `reserved`, `available`, `resetsAt`. A token that needs approval above some amount also has `withoutApproval` |
| `POST /wallets/{id}/policy/disable` | S | Stops relaying now, and creates the on-chain removal for the owner to sign |
| `POST /wallets/{id}/transactions/evaluate` | S, A | A dry run: `{ outcome, reasons, policyVersion }`. Nothing is stored or reserved |
| `POST /wallets/{id}/transactions` | A | Needs `Idempotency-Key`. Evaluates, records and reserves. 201, or 200 for a repeat. If allowed, returns `typedData` to sign. If the owner has to approve, returns `approvalId`. 409 `approval_exists`, `too_many_approvals`; 422 `invalid_expiry` |
| `POST /transactions/{id}/signature` | A | `{ signature }`, within 5 minutes. 202 |
| `GET /wallets/{id}/transactions`, `GET /transactions/{id}` | S, A (own) | Payments with their decision, failure and transaction hash. The list takes `?limit&cursor`, and the filters below |

```ts
type WalletStatus = "undeployed" | "deploying" | "deployed" | "deploy_failed";
type DelegationStatus = "awaiting_signature" | "submitted" | "active" | "disabled" | "revoked" | "failed" | "cancelled";

type TransactionRequest =
  | { type: "transfer"; token: "USDC" | "EURC" | Address; to: Address; amount: string }
  | { type: "call"; to: Address; data: Hex };       // an approved contract method
// Either can also have:
type ApprovalOptions = {
  requireApproval?: boolean;                        // ask the owner, even if the agent could do it alone
  reason?: string;                                  // one line for the owner, at most 500 characters
  approvalExpiresAt?: string };                     // 10 minutes to 7 days ahead, 24 hours if left out
type TransactionStatus = "rejected" | "awaiting_approval" | "cancelled" | "awaiting_signature" | "queued" | "submitted" | "confirmed" | "failed" | "expired";
```

- **Filters for the list of payments.** `status` is one or more statuses separated by commas, and matches the status the API shows, including those that come from an approval. `search` is up to 50 payment IDs, addresses or transaction hashes separated by commas, and finds payments that match any of them. Names are not searched, because they belong to the policy: the dashboard turns a name into its addresses first.
- A request that breaks the policy is **not** an HTTP error. It is recorded with `status: "rejected"` and every reason ([codes](POLICY-ENGINE.md#4-evaluation)). An unknown `type` is answered the same way.
- `awaiting_approval` means the agent has nothing to sign. It reads the transaction again until its status changes. The amount is not reserved until the owner has signed.
- For an approved contract method, the call data comes from the agent. The API checks the contract and method, stores it, and shows it to the owner unchanged.
- The server never accepts a payload. It rebuilds the one to sign, and the one to send, from its stored request.
- `signatureLive: true` on a failed payment means its signature could still be used on-chain while that policy version is in force. For an approved transaction it could be used until `signedUntil`. Do not simply ask again with a new key.
- `source: "direct"` marks a payment made without the API.

- `undeployed`: the address is known and can receive funds, but holds no code. `deployed` and `active` are set only after reading the chain back.
- An expired delegation stays `active` in the database. `onChain.reason` is `expired`, because the chain's clock decides.
- An agent sees only the wallet it is linked to. Any other wallet is a 404.
- If the chain cannot be read, the answer is 503 `chain_unavailable`, never an old value.
- **Limits:** 20 per minute per IP on `/auth/*`; 300 requests per minute per caller; 40 changes per minute for a person and 120 for an agent; 120 payments an hour per agent; 20 unfinished payments per wallet; 10 checks per hour per agent; 10 wallets per project; access for 5 minutes to 90 days. Counters are held in memory, so they apply per API process.
