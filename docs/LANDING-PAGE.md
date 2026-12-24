# Wally: Landing Page Brief

Content and direction only. **Do not build in Phase 0.** Wally is a specification today, and the page must say so.

## 1. Positioning

**For** developers building AI agents that need to pay for things, **Wally is** programmable wallet infrastructure **that** gives an agent a wallet with limits a human sets and a contract enforces. **Unlike** limits kept in a prompt or application code, they are designed to hold even if the agent is compromised.

Avoid comparing by name with Coinbase, Privy or Turnkey until assumption [A7](DECISIONS.md#unvalidated-assumptions) is checked.

## 2. Audience

| Audience | Worry | What convinces them |
|---|---|---|
| Agent developers (primary) | "I can't give this thing a private key" | Short code sample, clear outcomes |
| Technical founders | "What happens when it goes wrong?" | Enforcement table, revocation |
| Web3 engineers | "What are you actually trusting?" | Architecture diagram, threat model, named contracts |

## 3. Messaging hierarchy

1. **Headline:** The wallet layer for AI agents.
2. **Subhead:** Give your agent a wallet it can use, with limits it can't change.
3. **Proof idea:** The limits live in the wallet, not in the prompt.
4. **Status, always visible near the headline:** *In development. Testnet MVP planned for Base Sepolia.*

Tone: plain, precise, calm. No "revolutionary", "bank-grade", "unhackable" or "trustless".

## 4. Page sections

| # | Section | Content |
|---|---|---|
| 1 | Hero | Headline, subhead, status label, primary CTA, one diagram |
| 2 | The problem | "An agent with a private key has no limits. An agent with limits in its prompt has suggestions." |
| 3 | How it will work | Three steps: set limits → agent pays → you approve exceptions |
| 4 | What enforces what | The four labels, with a short table from [POLICY-ENGINE §2](POLICY-ENGINE.md#2-what-enforces-each-policy) |
| 5 | For developers | Code sample labelled **"Proposed API"** |
| 6 | Architecture | Simplified system diagram; link to docs |
| 7 | Security approach | What we protect against, and what we do not |
| 8 | Status and roadmap | Designed / Building / Later |
| 9 | Closing CTA and footer | Repeat CTA, GitHub, docs |

## 5. Feature descriptions

All in the future tense until shipped.

| Feature | Copy | Label |
|---|---|---|
| Dedicated wallets | Each agent will get its own wallet, owned by you. | Planned for MVP |
| Spending limits | Set a maximum per payment and per day. The contract will reject anything above it. | Planned for MVP |
| Approved recipients | Agents will only be able to pay addresses you have approved. | Planned for MVP |
| Human approval | Larger payments will wait for your signature. | Planned for MVP |
| Revocation | Remove an agent's access on-chain, even if Wally is offline. | Planned for MVP |
| Activity history | See every payment, the decision and the reason. | Planned for MVP |
| TypeScript SDK | Request a payment in a few lines. | Planned for MVP |
| More tokens, networks, contract calls | | Vision |

## 6. CTA strategy

- **Primary:** *Join the developer preview*. An email field and one optional question: "What will your agent pay for?" The answers feed open question Q7.
- **Secondary:** *Read the architecture*, linking to the public docs.
- Do not use "Get started", "Launch app" or "Create wallet" until those exist.
- Collecting emails needs a privacy notice.

## 7. Claims

**Can be said honestly today**

- "Wally is being designed on Safe smart accounts and the Zodiac Roles Modifier."
- "Our architecture, threat model and open questions are public." *(Once the docs are merged to the public repository.)*
- "In simulation against the contracts deployed on Base Sepolia, payments outside policy reverted, including when the agent bypassed our API."
- "The design never gives Wally your key or your agent's key."
- "We document which limits are enforced on-chain and which are not."

**Only after the MVP passes its acceptance criteria**

- "Limits enforced on-chain", in the present tense.
- "Live on Base Sepolia."
- Any speed, usage or reliability figure.

**Never without further work**

| Claim | Why not |
|---|---|
| "Secure", "audited", "battle-tested" | Wally has had no audit. Its dependencies' audits are not ours |
| "Secured by Safe" | Safe does not secure our configuration or dashboard, and has not endorsed us |
| "Your agent can't lose your money" | It can, up to the limits |
| "Works with every AI framework" | Untested |
| Partner logos, user counts, testimonials | None exist |

## 8. Visual direction

| Element | Direction |
|---|---|
| Mood | Premium, minimal, developer-first, dark by default |
| Background | Near-black, about `#0A0A0B`; raised surfaces about `#111113` |
| Text | Off-white about `#EDEDEF`; secondary about `#A0A0AB` |
| Accent | One restrained blue-violet, about `#6E7BFF`, for links, focus and the "allowed" path |
| Gradients | One faint glow behind the hero at most |
| Type | Geist Sans and Geist Mono; mono for addresses, amounts and code |
| Layout | Generous spacing, 1-pixel hairline borders, narrow text column |
| Imagery | Technical line diagrams and product UI. No coins, chains, robots or 3D objects |
| Motion | One purposeful animation: a payment meeting its limit. Respect reduced-motion settings |
| Accessibility | WCAG AA contrast; never rely on colour alone for allowed or rejected |

Product UI shown before launch must be labelled **"Concept"**.

**Hero diagram:** agent → *limits* → wallet → recipient, with a second path that skips Wally and stops at the same limits. It tells the whole story in one picture.
