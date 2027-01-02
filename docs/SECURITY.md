# Wally: Security and Threat Model

Wally builds on Safe and Zodiac Roles. **That does not make Wally secure.** Safe secures the account; it says nothing about whether our role is configured correctly, our dashboard is honest, or our modules are bug-free. Roles itself had a critical exploit in June 2026. Nothing here has been audited, and the MVP must hold test funds only.

Mitigation types: **On-chain** (contract or signature), **Off-chain** (Wally software), **Operational** (people and process).

> **Status.** Implemented: wallets, spending policies, agent payments, human approvals, disabling and revocation, webhooks and alerts, with the controls and gaps listed in [§7](#7-controls-and-known-gaps). Project keys are still a design, and what is said about them below describes the intention.

## 1. Trust assumptions

| We trust | For | If wrong |
|---|---|---|
| The owner's key and wallet app | Ultimate control | Total loss of the wallet |
| Safe 1.4.1, Roles 2.1.1, USDC contracts | Correct behaviour | Possible total loss |
| Base Sepolia sequencer | Ordering, inclusion | Delay or censorship, not theft |
| Contracts an owner approves | Doing only what the owner expects | Loss outside the limits, see [POLICY-ENGINE §3](POLICY-ENGINE.md#3-policy-schema) |
| Our condition encoder | The on-chain policy means what the UI says | Limits silently wrong |
| The browser and dashboard code | Showing the owner what they sign | Owner could sign something harmful |

We do **not** trust: the agent, its model, its prompts, its host, request contents, recipients, or any single RPC provider. We also do not rely on our own backend for the contract-enforced limits.

## 2. Keys and permission boundaries

| Key | Held by | Power | If stolen | Rotation |
|---|---|---|---|---|
| Owner key | Human's wallet app | Everything | Total loss | Safe owner swap by the owner |
| Agent signer | Developer's environment, ideally a KMS | Spend within policy | Loss up to the limits | Revoke, register new address, new policy version |
| Agent API key | Developer's environment | Create and read one agent's requests | No funds; nuisance and privacy | Delete and reissue |
| Project API key | Developer's server | Register agents, draft wallets | No funds; could draft misleading setups | Delete and reissue |
| Relayer key | Wally worker secret store | Its own gas ETH | Gas ETH; service interruption | Replace; no wallet changes needed |
| Webhook encryption key, database credentials | Wally secret store | Service data | False or leaked data | Rotate |

Wally must never ask for, accept or log an owner or agent private key. Log filters must redact `Authorization` headers, signatures and anything matching a 32-byte hex secret in a request body.

## 3. Threats

### T1. Compromised AI agent

| | |
|---|---|
| **Scenario** | Prompt injection persuades the agent to pay an attacker, or malware on its host takes the signer key |
| **Impact** | Loss up to the periodic limit, up to twice that around a window boundary, and only to approved recipients |
| **Mitigation** | Limits, allowlist, expiry, revocation: **On-chain**. Unknown recipients rejected by default; alerts on external payments: **Off-chain**. Small limits, short expiry: **Operational** |
| **Residual** | Payments inside policy but unwise. Wally cannot detect these |

### T2. Stolen API credentials

| | |
|---|---|
| **Scenario** | An agent or project key leaks through logs or a repository |
| **Impact** | Fake requests, budget reservations that block real ones, approval spam, reading history. **No movement of funds** |
| **Mitigation** | Payment needs the agent's signature, activation the owner's: **On-chain**. Hashed keys, narrow scopes, rate limits, instant revocation, 5-minute reservation expiry: **Off-chain**. Store API key and signer separately: **Operational** |
| **Residual** | If both are stored together, both leak together, which is T1 |

### T3. Unauthorized transaction execution

| | |
|---|---|
| **Scenario** | Someone without a valid key tries to move funds through the API, relayer, Roles or Safe |
| **Impact** | Would be total loss |
| **Mitigation** | Safe accepts only its owner or its one module; Roles accepts only its member: **On-chain**. API rebuilds payloads from stored intent and never relays supplied calldata: **Off-chain** |
| **Residual** | Contract bugs (T8) |

### T4. Policy bypass

| | |
|---|---|
| **Scenario** | The agent skips the API; uses `approve` or `transferFrom`; batches calls; or the policy was encoded wrongly |
| **Impact** | Spending outside policy |
| **Mitigation** | Checks run in the contract; one contract and one function in scope; no delegatecall; no unwrappers: **On-chain**. Shared encoder, read-back before activation, differential tests: **Off-chain** |
| **Residual** | The stop while a removal waits for a signature *is* bypassable ([list](POLICY-ENGINE.md#2-what-enforces-each-policy)) |

### T5. Malicious recipient addresses

| | |
|---|---|
| **Scenario** | A look-alike address is added to the allowlist, or an approved recipient is compromised |
| **Impact** | Loss up to the limits, including payments the owner approves |
| **Mitigation** | Allowlist changes need the owner's signature: **On-chain**. Show full addresses, never shortened, when signing; warn when a new address resembles an existing one: **Off-chain**. Verify addresses through a second channel: **Operational** |
| **Residual** | Wally does not know who controls an address. No sanctions or reputation screening in the MVP |

### T6. Replay attacks

| | |
|---|---|
| **Scenario** | A signed payload is resubmitted: again, on another chain, on another wallet, or after failing |
| **Impact** | A second or late payment |
| **Mitigation** | Hash consumed on success; chain ID and Roles address in the signed domain; Safe nonce for owner actions; role rotation and expiry: **On-chain**. Sign after decision, simulate first, delete unused signatures, watch live hashes: **Off-chain** |
| **Residual** | A payload that *reverted* stays usable until role rotation or expiry ([detail](TRANSACTIONS.md#5-signed-payloads-stay-live)) |

### T7. Duplicate transaction requests

| | |
|---|---|
| **Scenario** | An agent retries after a timeout, or the worker crashes and restarts |
| **Impact** | Paying twice |
| **Mitigation** | One payload hash per transaction, consumed once: **On-chain**. Required idempotency key, database uniqueness, hash stored before broadcast: **Off-chain** |
| **Residual** | An agent using a *new* key for the same purpose creates a genuine second payment |

### T8. Smart contract vulnerabilities

| | |
|---|---|
| **Scenario** | A bug in Roles, Safe, USDC or our expiry condition. Precedent: Roles 2.1.0 accepted forged contract signatures |
| **Impact** | Up to total loss. A module acts without the owner's signature |
| **Mitigation** | Pin 2.1.1; plain-account agents only; one module; two tiny stateless custom contracts that can only deny: **On-chain**. CI blocks the vulnerable address; bytecode hashes checked at startup: **Off-chain**. Subscribe to Safe and Zodiac security notices; rehearse disabling the module; external review before mainnet: **Operational** |
| **Residual** | Unknown bugs. Revocation only helps if someone notices first |

### T9. Backend or dashboard compromise

| | |
|---|---|
| **Scenario** | An attacker controls the API, database, worker, or the JavaScript served to owners |
| **Impact** | Refusal of service, false history, replay of live payloads. **Most serious: tricking the owner into signing a harmful Safe transaction**, such as adding an owner |
| **Mitigation** | Backend holds no key that can spend: **On-chain**. Dashboard decodes the actual bytes and refuses unknown shapes, delegatecalls other than to MultiSendCallOnly, and calls to owner-management functions; strict Content Security Policy; no third-party scripts: **Off-chain**. Encourage hardware wallets and independent checking of the Safe transaction hash; protected deploys and required review: **Operational** |
| **Residual** | **Significant.** If the dashboard's code is replaced, its own checks are too. The wallet app's display is the last defence, and it may be hard to read |

### T10. RPC or provider manipulation

| | |
|---|---|
| **Scenario** | A provider returns false balances, receipts or events, or withholds transactions |
| **Impact** | Wrong status shown; wrong decisions; delay. Cannot forge a payment or loosen a limit |
| **Mitigation** | Limits evaluated by the chain itself: **On-chain**. Two independent providers; compare receipts before `confirmed` for amounts above the per-transaction limit; check chain ID at startup: **Off-chain** |
| **Residual** | Both providers wrong, or one shared upstream |

### T11. Approval workflow abuse

| | |
|---|---|
| **Scenario** | A flood of requests until the owner signs carelessly; a persuasive `memo`; changing details after review; a stolen browser session |
| **Impact** | A harmful payment genuinely signed by the owner, up to the policy's limits and only to its recipients |
| **Mitigation** | The signature covers the exact call, wallet, policy version and deadline, so nothing can change afterwards; it works once; it still has to pass the policy; a stolen session cannot sign: **On-chain**. At most 5 waiting requests per wallet; the agent's reason marked as unverified, away from the amount; the browser rebuilds the transaction and compares; no "approve all"; 24 h expiry: **Off-chain** |
| **Residual** | Human error, and a replaced dashboard (T9) |

### T12. Spending-limit race conditions

| | |
|---|---|
| **Scenario** | Many simultaneous requests, or a direct on-chain payment alongside a relayed one, try to exceed the limit |
| **Impact** | Without protection, overspending |
| **Mitigation** | The contract checks and reduces the budget in one atomic transaction: **On-chain**. Wallet row lock and reservations avoid needless failures: **Off-chain** |
| **Residual** | None for overspending within a window, with or without approval. Edges: window boundary (2×), and a payment during a limit change, which cancels the change ([detail](POLICY-ENGINE.md#5-spending-limit-accounting)) |

### Also considered

| Threat | Response |
|---|---|
| Draining the relayer's gas ETH | Simulate first, rate limit, require a valid signature, daily gas cap per wallet, low relayer balance |
| Webhook forgery or internal network access | Signed payloads; HTTPS only, with every address checked when a message is sent and the connection tied to the checked address ([API §3.8](API.md#38-webhooks)) |
| Dependency compromise | Lockfile, minimal dependencies, no install scripts in CI |
| Loss of the owner key | No recovery in the MVP; stated in the UI before funding |

## 4. Emergency revocation

| Step | Action | Speed | Stops relayed payments | Stops direct on-chain payments |
|---|---|---|---|---|
| 1 | **Ask for removal** or switching off in Wally | At once | Yes | **No** |
| 2 | **Revoke on-chain** through Wally (one signature) | Seconds after signing | Yes | Yes |
| 3 | **Revoke without Wally**: owner calls `assignRoles(…false)` or `disableModule` from another Safe interface | Minutes; owner needs a little ETH | Yes | Yes |
| 4 | **Move the funds out** | Minutes | n/a | n/a |

"Switch off spending" and "Remove agent" do step 1 immediately and then ask for the signature for step 2. Until step 2 confirms, the dashboard says that the agent could still pay on its own, within its limits. Cancelling the request resumes relaying.

Removal through Wally takes away the agent's role and the wallet's approval role together. After a manual `assignRoles` for the agent alone, the approval role remains, but only the owner's signature can use it. `disableModule` ends both.

Step 3 needs the Safe, Roles and agent addresses and the role key, so owners are asked to download these at setup. It must be rehearsed in the building week.

## 5. Logging and audit

**Record:** sign-ins, key creation and deletion, agent changes, every policy version, every decision with its reasons, prepared and signed owner actions, status changes, pauses, external payments, permission changes, reconciliation mismatches.

Each event has actor, time, project, wallet and request ID, written in the same database transaction as the change. **Never record** private keys, full API keys, session tokens or webhook secrets.

**Alert immediately on:** an unexpected module, owner or role member; an external payment through Roles; a successful receipt without the expected transfer; budget mismatch; low relayer balance.

The database log is evidence, not proof: an administrator could alter it. On-chain events are the independent record.

## 6. Security testing requirements

| Area | Required before the demo |
|---|---|
| Contract limits | Fork tests for every contract-enforced row in [POLICY-ENGINE §2](POLICY-ENGINE.md#2-what-enforces-each-policy), including exact boundaries |
| Expiry condition | Unit and fuzz tests; second-person review |
| Escalation | Agent key attempts every Safe and Roles admin function; all revert |
| Known exploit | Failing-signature call reverts on the deployed Roles address |
| Evaluator agreement | Shared cases run against service and contract |
| Replay | Same payload twice; after revert; after rotation; on another wallet |
| Races | 50 parallel requests never exceed the limit |
| Crash safety | Kill the worker at each step in [TRANSACTIONS §6](TRANSACTIONS.md#6-broadcasting); never pays twice |
| Authorisation | Each endpoint with each wrong credential and another project's IDs |
| Dashboard decoder | Tampered setup and approval data is refused |
| Break-glass | Revoke with Wally switched off |

**Before any real funds:** an independent review of the configuration, encoder and expiry contract; a review of the dashboard's signing flow; an incident response plan; monitored alerts; and a fresh look at the state of Roles v2.

## 7. Controls and known gaps

| Control | Enforced by |
|---|---|
| Only the owner's signature changes owners, modules or roles | **On-chain** |
| The agent can act only within its policy, and not at all after its end, disabling or removal | **On-chain** |
| The agent cannot go above what it may do alone, however it submits or splits a payment | **On-chain** |
| Only an owner-signed Safe transaction can use the approval role. A status in the database cannot | **On-chain** |
| An approval covers one exact call, works once and ends at its deadline | **On-chain** (Safe signature and nonce, `ApprovalCheck`) |
| An approved payment stays within the policy and uses its budgets | **On-chain** |
| A new policy version or a removal ends every approval signed before it | **On-chain** (nonce and role) |
| Requests cannot be edited, and their status cannot skip a step | Off-chain, database permissions and trigger |
| A limit change cannot refill a budget by accident | **On-chain** (`BudgetCheck`) |
| Two requests cannot reserve the same money | Off-chain, wallet row lock |
| A payment counts as paid only if its exact transfer is in the receipt | Off-chain, worker |
| The browser compares the policy to sign with the one on screen, and checks remaining budgets against its own chain read | Off-chain, in the browser |
| One API request cannot create two wallets or send two deployments | Off-chain, database constraints and stored transactions |
| The API process never receives the relayer key; only the worker does | Operational: they are separate processes. The hosted preview runs both in one container, which weakens this ([D24](DECISIONS.md#d24-a-free-hosted-preview)) |
| The dashboard rebuilds each transaction from its own bytes and refuses anything that is not an exact match. It also recomputes the wallet address and reads owner and balance through its own RPC | Off-chain, in the browser |
| Session tokens and agent keys are stored as hashes; state changes by cookie need the dashboard's `Origin` | Off-chain |

**Known gaps**

- **Fixed windows.** Up to twice a limit can be spent around a refill. This includes what the agent may spend a day without approval.
- **Rejecting is final only above what the agent may do alone.** If it asked about a payment it could make by itself, it still can.
- **A signed approval cannot be taken back at once.** Wally stops sending it, but anyone who already has the signature could use it for up to 30 minutes, for that one payment. Any other transaction of the Safe voids it. The dashboard says so.
- **An agent can use up the budget first.** The approved payment then fails. Nothing is overspent.
- **An approval shows which agent asked, not who.** The chain records the agent and request, but the request came in with an API key. Someone who steals the key can ask in the agent's name, and cannot approve or pay.
- **Disabling an agent in Wally is not on-chain.** It cancels its requests and stops relaying. Only switching off or removing ends its access.
- **There is another way to use the approval role.** Roles also accepts a message signed by the owner for the Safe, and that has no deadline. It needs the owner's key and stays within the policy. Wally never asks for one, so an owner should refuse any request to sign such a message.
- **Approved contracts are outside the limits.** The policy decides which method runs, not what it does.
- **Signed payments have no deadline.** A failed one can still go through while its policy version is in force, within the limits. A new version, disabling or removal ends it. The dashboard marks these.
- **Direct payments appear late.** The scanner reads the public RPC in ranges of 200 blocks. If the worker is off, history and warnings wait until it catches up. The limits do not depend on it.
- **A single RPC answer is trusted** for decisions and status. A lying provider can cause wrong decisions or a wrong status, but not a payment outside the policy.
- **Circle can freeze** USDC and EURC, for any address.
- **Webhooks and alerts are a convenience, not a control.** They can be late, repeated or missing, for example while a free server sleeps. Nothing on-chain depends on them.
- **Webhook secrets can be recovered** by anyone with both the database and `WEBHOOK_KEY`. With one they could forge messages to that receiver, and not move funds. In the hosted preview the API and worker both have the key.

- **A replaced dashboard remains the most serious risk** (T9). Its checks are code we serve. `/app` cannot be framed, but there is no full Content Security Policy yet.
- **Gas abuse.** Anyone can sign in with new accounts and ask the relayer to deploy wallets. Per-account and per-IP limits slow this; they do not stop it. A hosted service must therefore list who may sign in (`ALLOWED_ADDRESSES`). Add a global budget before opening it to anyone.
- **Stuck transactions.** There is no fee replacement. The relayer offers three times the current price instead, and later transactions wait behind a stuck one.
- **A failed but signed owner action can still be executed** by anyone holding the signature, until the Safe uses that nonce. It can do only what the owner reviewed. The worker looks for such access every 5 minutes and shows it.
- **Reorganisations.** Results are read at the latest block. A reorganisation is noticed at the next 5-minute check, not at once.
- **Agent registration does not prove possession of the key.** Someone could register an address they do not control. The access check proves possession.
- **No recovery.** An owner who loses their key loses the wallet.
