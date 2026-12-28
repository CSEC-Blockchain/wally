# Wally: Smart Account and Contract Design

## 1. Recommendation

**A Safe v1.4.1 account, with a Zodiac Roles Modifier v2.1.1 enabled as its only module.** The human owns the Safe. The agent's address is a member of one narrowly scoped role. Two small custom contracts fill gaps in Roles: one adds expiry, the other makes limit changes safe.

Wally writes no wallet, signature or custody code.

## 2. Options evaluated

| | Per-tx cap | Periodic limit | Recipient allowlist | Expiry | Extra infrastructure | Status |
|---|---|---|---|---|---|---|
| **Safe + Roles v2.1.1** (chosen) | Yes | Yes | Yes | Via custom condition | None | Production; audited; past exploit in 2.1.0 |
| Safe + Allowance Module v1.0.0 | No | Yes | No | No | None | Used in Safe's own [AI-agent guide](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit) |
| Safe + Safe7579 + Smart Sessions | Yes | Bundled ERC-20 policy has a lifetime total, no reset | Yes | Yes | ERC-4337 bundler, EntryPoint, adapter | README describes it as beta |
| Coinbase Spend Permissions | No | Yes | No | Yes | Built around Coinbase Smart Wallet | Deployed |
| Safe + Roles v3 | Yes | Yes | Yes | Built in | None | [Not released for production](https://github.com/zodiaceco/zodiac-modifier-roles); BUSL-1.1 until 2030 |
| Custom contract or guard | Any | Any | Any | Any | Full audit burden | Rejected |

**Session keys** in the ERC-4337 sense are not used. Functionally the agent key *is* a restricted, revocable, expiring key; Roles simply grants it through module permissions rather than account-abstraction validation. The full reasoning is in [DECISIONS D1 and D2](DECISIONS.md).

**Modules versus guards.** A Safe *guard* can veto transactions but does not let another key initiate one. A *module* can initiate one without owner signatures. An agent needs restricted initiation, so a module fits. A guard that inspects owner transactions would only constrain the human, which is not our goal.

## 3. Contracts and addresses

Base Sepolia, chain ID **84532**. Code presence at each address was checked by RPC on 2026-12-24.

| Contract | Address |
|---|---|
| Safe singleton (SafeL2 1.4.1) | `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762` |
| SafeProxyFactory 1.4.1 | `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67` |
| MultiSendCallOnly 1.4.1 | `0x9641d764fc13c8B624c04430C7356C1C7C8102e2` |
| CompatibilityFallbackHandler 1.4.1 | `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99` |
| **Roles Modifier 2.1.1** mastercopy | `0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5` |
| Zodiac ModuleProxyFactory | `0x000000000000aDdB49795b0f9bA5BC298cDda236` |
| USDC (6 decimals) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Wally expiry condition | `0x988f1f2eF456E06952E91D9217A94CCddE0A7Dc4` ([deployment](https://sepolia.basescan.org/tx/0x97d0b41fde6f2aa5d512d8b3851662b6efe8085d56d07daff0f71a4ddc4c6a8f), 2026-12-26) |
| EURC (6 decimals, [listed by Circle](https://developers.circle.com/stablecoins/eurc-contract-addresses)) | `0x808456652fdb597867f38412077A9182bf77359F` |
| Wally budget check | `0x18852142BD3d28C0Ed2594098c99319707a022bd` ([deployment](https://sepolia.basescan.org/tx/0x01968f5a2d670b552beee2cce3636e2f1071773935e245064431f60f4e9b81ee), 2026-12-26) |

| Wally approval check | `0x374f7A1022820cE06EF3F5B7027Daba700122bC9` ([deployment](https://sepolia.basescan.org/tx/0x01b46f4b1909a659c7aa7ace9277ed225c2decd10bb42ee3ee883707506b3c24), 2026-12-28) |

The code uses these from one place, `packages/shared/src/chain.ts`, together with the expected code hash of each. The API and worker refuse to start if the chain ID or any hash differs. The four Safe hashes match those Safe publishes. The Roles mastercopy's source is not verified on the Base Sepolia explorer, so its hash proves only that the code has not changed since we recorded it.

> **Never use Roles 2.1.0 at `0x9646fDAD06d3e24444381f44362a3B0eB343D337`.** It is also deployed on Base Sepolia, still appears in older material, and has a critical authentication bypass (§9). CI must fail if this address appears in code.

## 4. Ownership and authority

```mermaid
flowchart LR
    H[Human's address] -- "sole owner, threshold 1" --> S[Safe]
    S -- "owner, avatar and target" --> R[Roles instance]
    A[Agent's address] -- "member of current role" --> R
    R -- "only enabled module" --> S
    W[Wally relayer] -. "submits, has no permission" .-> S
    W -. "submits, has no permission" .-> R
```

| Property | Value | Consequence |
|---|---|---|
| Safe owner | The human's externally owned account | Wally is never an owner or co-signer |
| Safe modules | Exactly one: the wallet's Roles instance | Any other module is an incident |
| Roles owner | The Safe itself | Policy changes need the human's signature |
| Roles avatar and target | The Safe | The role acts only on this wallet |
| Members of the agent's role | Exactly one: the agent's address | One agent per wallet |
| Members of the approval role | Exactly one: the Safe itself | Only a transaction the owner signed can use it |
| Transaction unwrappers | None registered | Batched calls are refused rather than parsed |

The agent address must have **no contract code** when registered. The 2.1.0 exploit only affected contract members, so using plain accounts adds a second layer of protection. An EIP-7702 delegation counts as code and is refused.

The **owner** may have an EIP-7702 delegation, because some wallet apps add one and Safe still accepts the account's own signature. Owners that are contracts are refused.

## 5. Permission model

Each policy version has a role for the agent, and a second one for approved transactions if anything in the policy needs approval:

| Role | Member | Token transfers | Contracts |
|---|---|---|---|
| `agent-v<n>` | The agent | Up to the limits without approval, if set, otherwise the normal limits | Those that need no approval |
| `approved-v<n>` | The Safe | Up to the normal limits | Those that need approval |

Both have the same recipients and end date, and use the same daily, weekly and monthly budgets. A role permits `transfer(address,uint256)` on each approved token and the approved methods of approved contracts, with no ETH value and no delegatecall. The rules an owner can set are in [POLICY-ENGINE §3](POLICY-ENGINE.md#3-policy-schema).

**Role key.** `bytes32("agent-v<version>")`. A new policy version always gets a **new role key**, because the key is part of what the agent signs. Rotating it invalidates every earlier signed payload in one step.

**Budget keys.** `bytes32("USDC-daily")`, `USDC-weekly`, `EURC-monthly` and so on, stable across versions so that spending carries over. `USDC-alone` is the daily budget without approval, and only the agent's role uses it. If the owner allows nothing without approval, the agent's role gets a payment limit of zero and no such budget, because Roles treats a budget with a limit of zero as having none.

**Condition tree** for a token transfer:

```
Calldata  Matches
├── And                                  (parameter 0: recipient)
│   ├── Or
│   │   ├── EqualTo <recipient 1>
│   │   └── EqualTo <recipient n>        (1 to 50)
│   └── Custom  <expiry contract ++ uint96 expiry timestamp>
└── And                                  (parameter 1: amount)
    ├── LessThan <perPayment + 1>
    ├── WithinAllowance "USDC-daily"
    ├── WithinAllowance "USDC-weekly"    (if set)
    └── WithinAllowance "USDC-monthly"   (if set)
```

An approved contract method gets `Calldata Matches` with only the expiry condition. We never use Roles' simpler `allowFunction`, because it has no place for an expiry.

Notes for the implementer:
- Conditions are a flat array in breadth-first order; each entry is `(parent, paramType, operator, compValue)`.
- `LessThan` is strict, hence the `+ 1` base unit.
- Operator values used: `And=1, Or=2, Matches=5, EqualTo=16, LessThan=18, Custom=22, WithinAllowance=28`. Parameter types: `None=0, Static=1, Calldata=5`.
- The published `zodiac-roles-sdk` can author conditions, but its documented way to apply them goes through a hosted Zodiac API. We encode calls directly with viem and the Roles ABI.

### Expiry condition

Roles v2 has no expiry, but supports custom conditions: an external `check(...)` that receives 12 bytes of configuration. We store a Unix timestamp there. The contract is stateless, ownerless and has no external calls. Behaviour:

```solidity
// Specification, not production code
function check(address, uint256, bytes calldata, Enum.Operation, uint256, uint256, bytes12 extra)
    external view returns (bool ok, bytes32 reason)
{
    return (block.timestamp < uint96(extra), 0);
}
```

It can only *deny*. If it were broken in the permissive direction, all other limits would still apply.

### Budget check

`setAllowance` overwrites the remaining balance and nothing in Safe or Roles can make that depend on the current value. `BudgetCheck.check(roles, key, expectedBalance, expectedTimestamp)` is a view function that reverts unless the stored allowance is exactly what the owner saw. It is a step in the owner's batch, so either everything applies or nothing does. It has no owner, storage, upgrade path or token access, and is only included when a limit that already exists changes. See [POLICY-ENGINE §5](POLICY-ENGINE.md#5-spending-limit-accounting).

### Approval check

`ApprovalCheck.check(request, agent, policyVersion, deadline)` reverts from the deadline on, and otherwise emits `ApprovalUsed` with the calling wallet. It is the first step of every approval, because a Safe signature has no end date. It has no owner, storage, upgrade path or token access. Anyone can call it, so the event counts only when it comes from the Safe in the same transaction as the payment.

## 6. Wallet setup

1. **Relayer deploys the Safe** with `createProxyWithNonce`: owners `[human]`, threshold 1, no module setup call, no payment.
2. **The dashboard checks the Safe itself**, reading implementation, owners, threshold and modules from the chain rather than trusting the API.
3. **The human signs one Safe transaction**: a delegatecall to `MultiSendCallOnly` batching:

| # | Target | Call |
|---|---|---|
| 1 | ModuleProxyFactory | `deployModule(rolesMastercopy, setUp(safe, safe, safe), salt)` |
| 2 | Safe | `enableModule(roles)` |
| 3 | BudgetCheck | `check(…)` for each existing limit that changes |
| 4 | Roles | `setAllowance(key, limit, limit, balance, period, windowStart)` for each new or changed limit |
| 5 | Roles | `scopeTarget` and `scopeFunction` for each approved token, contract and method |
| 6 | Roles | `assignRoles` to remove earlier roles and add the new one |

The Roles address is known in advance (CREATE2). If someone front-runs step 1 with identical parameters, the result is the same contract owned by the same Safe, but step 1 would then revert. The worker detects existing code and regenerates the batch without step 1.

4. **Read-back.** The wallet becomes `active` only after on-chain state matches the policy.

## 7. Authorization and execution

### Agent payment

The agent signs EIP-712 data; anyone may submit it.

| Element | Value |
|---|---|
| Domain | `{ chainId: 84532, verifyingContract: <Roles instance> }` |
| Type | `ModuleTx(bytes data, bytes32 salt)` |
| `data` | ABI-encoded `execTransactionWithRole(target, 0, call, 0, roleKey, true)`, for example `transfer(to, amount)` on USDC |
| `salt` | `keccak256("wally:transaction:" ++ transactionId)` |
| Final calldata | `data ++ salt ++ r ++ s ++ v` |

The Roles contract recovers the signer, requires it to be an enabled member, and records the hash as consumed. Because the salt comes from the transaction ID, one Wally transaction can execute **at most once**, whatever the backend does.

`shouldRevert = true` makes a failed transfer revert the whole call, so no budget is consumed.

### Human-approved payment

One Safe transaction, signed by the owner as EIP-712 `SafeTx` and submitted by the relayer with `gasPrice = 0`. It is a delegatecall to `MultiSendCallOnly` with two steps that succeed or fail together:

| # | Target | Call |
|---|---|---|
| 1 | ApprovalCheck | `check(keccak256("wally:approval:" ++ approvalId), agent, policyVersion, deadline)` |
| 2 | Roles | `execTransactionWithRole(target, 0, call, 0, "approved-v<n>", true)` |

The call goes through the same conditions as the agent's own payments, so it **reduces the same budgets** and cannot leave the policy. If it fails, the Safe's nonce stays unused, and the same signature can be tried again until the deadline.

### Revert reasons the backend must decode

| Error | Selector | Meaning |
|---|---|---|
| `ConditionViolation(5, …)` | `0xd0a9bf58` | Recipient not approved (`OrViolation`) |
| `ConditionViolation(9, …)` | | Over the per-transaction limit |
| `ConditionViolation(16, …)` | | Policy expired |
| `ConditionViolation(17, key)` | | Over a daily, weekly or monthly limit; `key` says which |
| `ConditionViolation(2 or 3, …)` | | Wrong contract or function |
| `NoMembership()` | `0xfd8e9f28` | Role revoked or rotated |
| `NotAuthorized(address)` | `0x4a0bfec1` | Signer is not a member |
| `HashAlreadyConsumed(bytes32)` | `0x9e1dc0c5` | Already executed or invalidated |

## 8. Policy changes and revocation

**Change policy** (one owner signature): the batch of §6 without the setup steps.

`setAllowance` overwrites the remaining balance. The new balance must be `max(0, newLimit − spentThisPeriod)` with the current period start preserved; otherwise a policy edit would silently refill the budget. The backend computes it from chain state when preparing the transaction, and the dashboard recomputes it from its own read. If a payment lands before the change does, `BudgetCheck` reverts the change and the owner signs again.

**Revoke**, from softest to hardest:

| Method | Effect | Needs Wally |
|---|---|---|
| `assignRoles(agent, [role], [false])` | Agent loses its role | No |
| Safe `disableModule(roles)` | No agent can act through Roles at all | No |
| Owner moves the funds | Nothing left to spend | No |

The owner can do all three from any Safe-compatible interface. The dashboard must always show the Safe, Roles and agent addresses and the role key so this is possible. **Pausing in Wally is not revocation**: see [SECURITY §4](SECURITY.md#4-emergency-revocation).

## 9. Contract risks

| Risk | Detail | Handling |
|---|---|---|
| **Roles had a critical exploit** | 2.1.0 accepted a *failed* ERC-1271 check as valid if it returned the magic bytes. Exploited 1 June 2026 ([post-mortem](https://engineering.gnosisguild.org/posts/zodiac-post-mortem)) | Pin 2.1.1; agent must be a plain account |
| Rebuilding from source can reintroduce it | The Roles v2 repo applies the fix through a build-time patch script; its lockfile still names the unpatched library | Use the deployed mastercopy; never build our own |
| Module bypasses the owner's threshold | True of every Safe module: a bug in Roles is a bug in the wallet | One module only; monitored; test funds only |
| Misconfiguration | A wrong operator or parent index can silently widen access | Shared encoder, fork tests, on-chain read-back |
| Signed payloads have no deadline | See [TRANSACTIONS §5](TRANSACTIONS.md#5-signed-payloads-stay-live) | Sign after decision; role rotation; expiry |
| Periodic limit is a fixed window | Up to twice the limit across a boundary | Documented to users |
| Roles v2 may stop receiving attention | Its team is moving to v3 under a restrictive licence | Open question [Q1](DECISIONS.md#open-questions-register) |

**Upgradeability.** The Safe proxy's implementation can be changed only by a transaction the Safe itself executes, meaning the owner. Roles instances and the expiry contract are not upgradeable; moving to a new version means deploying a new Roles instance, enabling it and disabling the old one, all in one owner-signed batch.

## 10. What has been verified

During Phase 0 the design was run with `eth_simulateV1` against the live Base Sepolia contracts. Nothing was broadcast; keys were throwaway and the USDC balance was a simulation override.

| Behaviour | Result |
|---|---|
| Relayer deploys Safe; one owner signature installs everything | Works; about 259k + 652k gas (one recipient) |
| Relayed agent payment within policy | Works; about 181k gas |
| Over cap, over budget, unapproved recipient, `approve()`, wrong signer, replay | All revert |
| Agent calls Roles **directly**, bypassing Wally, outside policy | Reverts |
| Agent calls Roles directly, *within* policy | **Succeeds**, as designed |
| Agent tries to raise its own budget or enable a module | Reverts |
| Expiry, using hand-written bytecode equivalent to §5 | Reverts at the expiry timestamp |
| Role revoked, or module disabled | Agent reverts |
| Policy update with role rotation | Old signed payload reverts; carried-over budget respected |
| Same exploit call against 2.1.0 and 2.1.1 | 2.1.0 passes authentication; 2.1.1 rejects |
| 10 and 50 recipients | Worst-case payment about 236k and 403k gas; setup about 859k and 1.78M |

**Phase 1** (2026-12-26) ran the link-only role of §11 with the compiled Solidity expiry contract, first on a local fork and then with **real transactions on Base Sepolia**. All 16 live checks passed: deploy, link, prove, replace and revoke were broadcast; the forbidden calls were signed and run against the live contracts without being broadcast.

| Live transaction | Gas |
|---|---|
| [Deploy the Safe](https://sepolia.basescan.org/tx/0x3bbcadf4bdf3b4ea6b907dfbbb20b1575050459c476abb2d161672bd11c2c4b9) | 259,231 |
| [Owner links an agent](https://sepolia.basescan.org/tx/0x2a393bbb14f3f5e2fe43201e7b23eec4d95ce95849206cbdac12f814cbcd0544) | 547,451 |
| [Agent proves its access](https://sepolia.basescan.org/tx/0x5e57cd4cf7b0eb772d09b0ead297104c69209f98aab3a00cbeaabb127c425cae) | 149,932 |
| [Owner replaces the agent](https://sepolia.basescan.org/tx/0xbd9e2ee2de42ea839e086747442e377425e379b49315f1a708535e288e964fd4) | 346,022 |
| [Owner revokes the agent](https://sepolia.basescan.org/tx/0x8e80519a2fc596d2da672bebb8e3d3c4813fa3d4ba328170e0432d793b4d2309) | 75,370 |

**Phase 2** (2026-12-26) ran the full spending policy first on a **local fork** that executes the real Base Sepolia contract code. 36 fork tests call the contracts directly, without Wally's API.

| Behaviour, contracts called directly | Result |
|---|---|
| Each limit at its exact value, and one unit over | Allowed, reverts |
| Daily, weekly and monthly limits together, and their refills | Each blocks on its own |
| Unapproved recipient, token, contract or method; ETH; delegatecall; `approve` | All revert |
| Agent changes its rules, budgets, roles or the Safe's owners | Reverts |
| 20 payments in one block over the daily limit | Only the limit's worth succeeds |
| A payment lands while the owner signs a limit change | The change reverts. Without `BudgetCheck` it succeeds and the payment is forgotten |
| Replay, old version, disabled, revoked, expired | All revert |
| Gas on the fork | Payment about 180k to 220k with one recipient; first setup about 1.1M with two tokens; largest policy about 4.3M |

**Phase 2, live** (2026-12-26): all 24 checks passed on Base Sepolia, with real test USDC and EURC. Calls outside the policy (over the payment limit, over the daily limit, another recipient, `approve`, changing owners or rules, another key, an old version, after switching off, after removal) were signed and run against the live contracts **without being broadcast**, and all were refused.

| Live transaction | Gas |
|---|---|
| [Deploy the Safe](https://sepolia.basescan.org/tx/0x24cb5957e129c66baee7c2e7f34af2a7b9cc5c1702fb4e53f8c69a93b2bfc87a) | 259,243 |
| [Owner installs a policy for USDC and EURC](https://sepolia.basescan.org/tx/0x09144baf9046ef946da047188717bad8e602c45989591148393fb954409b2876) | 1,107,462 |
| [Agent pays 1 USDC](https://sepolia.basescan.org/tx/0x04975ab950565381ac6ff21e8ec7c4076901ed54ce71b653107381372077364f) | 222,890 |
| [Agent pays 0.5 EURC](https://sepolia.basescan.org/tx/0xca2bb52be597c2bfb60edfafa338d03f949ce47394bc3221ae3d939d8ec03dbf) | 182,623 |
| [Agent pays 1 USDC **without Wally's API**](https://sepolia.basescan.org/tx/0xf456c4066dd0fecd8a134e5b07f681561895bcaa3854c4e085e6ba88dbd784cf) | n/a |
| [Owner raises the daily limit, through `BudgetCheck`](https://sepolia.basescan.org/tx/0x16c32baffc90c6f7bc0fcaeac5c084ab738afb317e9beecc20691982894d3ccd) | 688,684 |
| [Owner switches spending off](https://sepolia.basescan.org/tx/0x9145bd7e259e45b242dd2f253aa5a954e2c6a03f78661472d9cce133c0c326b0) | 75,394 |
| [Owner publishes a new version](https://sepolia.basescan.org/tx/0xcd96b409c12861cc4be239fb9bd65ece6d23c6c72fc151586e6ae33722239830) | 648,669 |
| [Owner removes the agent](https://sepolia.basescan.org/tx/0xe50e8872cabd8811a916e2d4527a45d29f9058004d6b47f58d6c7227418db920) | 75,382 |

**Tested on the fork but not live:** limits refilling, a policy reaching its end date, approved contract methods, and a payment landing during a limit change.

**Phase 3** (2026-12-28) ran approvals first on a **local fork**. 16 fork tests call the contracts directly, without Wally's API.

| Behaviour, contracts called directly | Result |
|---|---|
| Owner approves a payment above what the agent may do alone | Paid once, and the shared budgets fall |
| The same approval again; after its deadline; after a new version or a removal | Reverts |
| Amount, recipient, ETH value, call type, version or deadline changed after signing | Reverts |
| Agent pays above its own limit, splits past its daily limit, uses the approval role or signs the approval | Reverts |
| Owner approves over a limit or to an unapproved recipient | Reverts |
| Agent calls a contract that needs approval | Reverts. With approval it runs |
| Gas on the fork | Approved payment about 211k; largest policy about 7.35M, under the relayer's cap of 8M |

**Phase 3, live** (2026-12-28): all 32 checks passed on Base Sepolia, with one approved payment in real test USDC. Forbidden calls were signed and run against the live contracts **without being broadcast**, and all were refused: the agent paying above its own limit, using the approval role or signing for the owner; an approval over a limit, to another recipient, changed after signing, used twice, past its deadline, or signed before the agent was removed.

| Live transaction | Gas |
|---|---|
| [Deploy `ApprovalCheck`](https://sepolia.basescan.org/tx/0x01b46f4b1909a659c7aa7ace9277ed225c2decd10bb42ee3ee883707506b3c24) | 107,192 |
| [Deploy the Safe](https://sepolia.basescan.org/tx/0x72f3e3f52ad3c21fb59ab158cfd1ae9aaf61d57095b500719f916a9ff3c76ce6) | 259,243 |
| [Owner installs a policy with approvals](https://sepolia.basescan.org/tx/0x00e7c18a793c1c9ec4be6fad886e5ef13ce76d1d1cf13431992c099585532e50) | 1,032,757 |
| [Approved payment of 2 USDC](https://sepolia.basescan.org/tx/0xb6feb190154dbbcb24c54745d45a069c76a673ed313bf2e5066c049e7a4269ca) | 193,545 |
| [Owner removes the agent](https://sepolia.basescan.org/tx/0xd8c679002a494ddaacbb73fc87445547695c28a783aa6b26e6d94b09397cba1a) | 94,111 |

**Tested on the fork but not live:** approved contract calls that need approval, and a new policy version ending an approval.

**Still not verified:** wallet-app signing screens (A2), and audit coverage of the exact deployed bytecode.

## 11. The Phase 1 role: link only

> The API still supports this role. The dashboard no longer creates it: an owner now sets a policy directly.

Phase 1 links an agent without letting it spend. The role's key is `link-<n>`, where `n` grows with every link, and it permits exactly one call:

| Condition | Value |
|---|---|
| Target and function | USDC `transfer`, no ETH, no delegatecall |
| Recipient | The wallet's owner |
| Amount | Exactly 0 |
| Time | Before the expiry, through the expiry condition |

The agent proves it holds the delegated key by signing this call. It moves nothing. There is no allowance. Phase 2 can replace the role with the `agent-v<n>` policy role of §5, using one owner signature and the same rotation as a policy change.

Two behaviours to design around:

- Deploying a Safe that already exists reverts and can burn all the gas it is given. The worker checks for code, simulates, and uses a fixed gas limit.
- A call to a Roles address that has no code yet *succeeds* and does nothing. A successful receipt is never treated as proof; the state is read back at the receipt's block.
