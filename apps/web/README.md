# Wally web

The Wally landing page and the dashboard at `/app`: Next.js, TypeScript and CSS modules.

Run from the repository root:

```bash
pnpm install
pnpm dev
```

`pnpm lint`, `pnpm typecheck` and `pnpm build` are the checks. Links and calls to action are set in `lib/links.ts`. Content rules are in `docs/LANDING-PAGE.md`.

## Early access signups

The form saves to the `signups` table in the `wally` Neon project, and `/privacy` saves removal requests to `removal_requests`. The tables and permissions are in `db/signups.sql`. The site needs `SIGNUPS_DATABASE_URL` (see `.env.example`); without it, the forms report an error and save nothing.

Read the list in the Neon SQL editor:

```sql
SELECT email, use_case, created_at FROM signups ORDER BY created_at DESC;
```

Check removal requests regularly, because the page promises they are handled. This deletes everyone who asked, then clears the requests:

```sql
BEGIN;
DELETE FROM signups WHERE email IN (SELECT email FROM removal_requests);
DELETE FROM removal_requests;
COMMIT;
```

## How the dashboard looks

- Every colour is a token at the top of `components/dashboard/dashboard.module.css`, with a day and a night value in one `light-dark()`. Blue is for moving around and for figures. Green is for the decisive action and for what went well.
- The address keeps what is on screen: `view` for a section, `wallet` or `agent` for an item, `tab` for a tab of a wallet.
- Any request that waits for the owner shows at the top of every tab until it is decided.
