# Example webhook receiver

A small server that receives Wally's webhook messages, checks that they are real, and prints them.

1. Make the server reachable from the internet over HTTPS. Wally does not send to private addresses, so `localhost` will not work. A tunnel to port 4100 is enough for a test.
2. In the dashboard, open **Webhooks**, add the public address and copy the secret.
3. Copy `.env.example` to `.env`, paste the secret, then start the server:

   ```bash
   pnpm --filter @wally/example-receiver start
   ```

4. Press **Send a test** in the dashboard. The message appears in the terminal.

What to keep when you write your own:

- **Check the signature** against the raw body, before reading it ([`verify.ts`](src/verify.ts)). It needs no packages.
- **Ignore repeats.** The same `id` can arrive more than once.
- **Do not rely on the order.** Use `createdAt`.
- **Answer within 10 seconds** with any 2xx status. Otherwise Wally tries again.

Messages carry IDs, statuses and reasons, not amounts or recipients. Events are listed in the [API reference](../../docs/API.md#38-webhooks).
