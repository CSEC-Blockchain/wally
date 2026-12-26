# Wally web

The Wally landing page: Next.js, TypeScript and CSS modules. The dashboard will live here too.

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
