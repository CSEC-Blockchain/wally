# Example agent

A small agent that pays through Wally's API on Base Sepolia, in test money. There is no SDK package yet, so this is the place to start. `src/wally.ts` is the part to copy into your own agent.

## Set up

Run everything from the repository root, after `pnpm install`, with the [wallet service](../../README.md#run-the-wallet-service) running.

1. `pnpm --filter @wally/example-agent new-key` makes the agent's own key, saves it in `examples/agent-payment/.env` and prints its address.
2. In the dashboard, set a spending policy for that address on a wallet that holds test USDC.
3. On the agent's page, create an API key and add the lines it shows to the same `.env`. `.env.example` lists them.

| Command | Purpose |
|---|---|
| `pnpm --filter @wally/example-agent check` | Checks every setting and prints what the agent may do. Pays nothing |
| `pnpm --filter @wally/example-agent pay --to 0x… --amount 1.50 --key invoice-1042` | Pays, and waits up to a minute for the result. Also takes `--token EURC`, `--reason "…"` for the owner, and `--wait` in seconds |

`pay` ends with exit code 0 only if the payment is confirmed.

## What to keep when you copy it

- **Two secrets, two jobs.** The API key says which agent is calling. The signer key authorises each payment and never leaves the agent's computer. Neither belongs in a prompt.
- **It checks before it signs.** The payload is built from what the agent wants to pay and the wallet address in its own settings. If Wally's answer differs, nothing is signed.
- **The key makes retries safe.** `--key` comes from the task, such as an invoice number, and has 8 to 100 letters, digits, hyphens or underscores. The same key never pays twice. A random key would turn a retry into a second payment.
- **A refusal is an answer, not an error.** Read `status` and `decision.reasons`. `awaiting_approval` means the owner has to decide, which can take hours: keep the payment ID and ask again later.
- **`signatureLive: true`** on a failed payment means its signature could still be used. Do not ask for the same payment under a new key.

The statuses, limits and errors are in the [API specification](../../docs/API.md#5-implemented).
