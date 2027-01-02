# Wally: Landing Page Brief

Content and direction for the page in `apps/web`. Wally itself is still a specification, and the page must say so.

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

1. **Headline:** Money for agents. Rules for humans.
2. **Subhead:** Programmable wallets that let AI agents move money autonomously, within limits you control.
3. **Proof idea:** The limits live in the wallet, not in the prompt.
4. **Status, always visible near the headline:** *In development. Testnet preview planned for Base Sepolia.*

Tone: plain, precise, calm. No "revolutionary", "bank-grade", "unhackable" or "trustless".

## 4. Page sections

| # | Section | Content |
|---|---|---|
| 1 | Hero | Headline, subhead, CTAs, status line, interactive concept preview standing in a landscape under a blue sky with drifting clouds |
| 2 | The problem | A private key, rules in the prompt, rules in the wallet |
| 3 | Product | Wallets, policies, approvals, monitoring; link to [POLICY-ENGINE §2](POLICY-ENGINE.md#2-what-enforces-each-policy) |
| 4 | How it works | Create, fund, define permissions, transact |
| 5 | Developers | Code sample labelled **"Proposed syntax"**; links to the API, architecture and threat model |
| 6 | Pricing | States that pricing is not set |
| 7 | Closing CTA and footer | Early access, documentation, social placeholders |

## 5. Feature descriptions

The page must state near these that they are in development.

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

- **Primary:** *Get early access*. It leads to a form in the closing section that asks for an email address and, optionally, "What will your agent pay for?". The answers feed open question Q7. Signups go to a private Neon database through a login that can only insert, so the site cannot read the list (`apps/web/db/signups.sql`).
- **Secondary:** *Explore the product*, and *Explore developer docs*, linking to the public docs.
- *Log in* explains that accounts are not open yet. It must not show a form.
- Do not use "Get started", "Launch app" or "Create wallet" until those exist.
- `/privacy` says what is stored, why and where, and takes removal requests. Keep it accurate when any of that changes. Removal is done by hand, as described in `apps/web/README.md`.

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
| Mood | Calm, spacious, premium; fintech meets developer infrastructure. Light theme |
| Background | Hero and closing section: deep blue sky `#1249A3` to `#2868C5` behind the copy, paling to the horizon, with white text. Elsewhere: warm off-white `#FDFDFB`; tinted surfaces `#F4F5F0`; one deep green section `#10241B` |
| Text | Near-black `#131714`; secondary `#545C56` |
| Accent | Muted green `#1D4D38` and `#4A7D5F`; blue `#3D6493` used sparingly |
| Status colours | Green approved, amber needs approval, red rejected, always with an icon and a word |
| Type | Geist Sans; Geist Mono for addresses, times and code |
| Imagery | Original painted landscape, drawn in code (`apps/web/art/landscape.html`). Clouds are computer-rendered images in `apps/web/public/clouds`, mirrored so their light matches the landscape; they never pass behind the copy. Product UI built in CSS. The official USDC and Base marks identify the token and network, unmodified. No generic crypto coins, chains, robots or rockets |
| Link preview | `apps/web/app/opengraph-image.jpg`, 1200 × 630: the headline over the sky and landscape, with "In development". Exported from `apps/web/art/og-image.html`; export it again when the headline or status changes |
| Motion | Headline icons act out one payment in an eight-second loop: coin, agent task, limit passed, approved. Clouds drift slowly. One button pauses both. Gentle settle on scroll. Respect reduced-motion settings |
| Accessibility | WCAG AA contrast; never rely on colour alone for approved or rejected |

Product UI shown before launch must be labelled **"Concept preview"**. Its sample data must follow the rules in [POLICY-ENGINE](POLICY-ENGINE.md).
