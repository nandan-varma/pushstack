---
title: "Database"
description: "Cloudflare D1 via Drizzle: schema rules, migrations and multi-step writes."
---

Cloudflare D1 holds application metadata. Drizzle uses the Worker's `DB`
binding; Git objects live in R2, and refs and HEAD live in
[RepoStore](/docs/internals/git-storage).

## Schema rules

- Generate `schema.ts` from the real Better Auth configuration before migrating
  changes to auth. From `apps/web`:

  ```bash
  pnpm dlx auth@1.7.15 generate --config scripts/auth-cli.config.ts --adapter drizzle --dialect sqlite --output src/db/schema.ts --yes
  ```

  Keep the generated table definitions and drop the CLI's generated relation
  declarations; the app uses Drizzle's `defineRelations` in `src/db/relations.ts`.
- Usernames are required and immutable because they determine storage keys.
  The insert trigger allocates `user.apiId` from a counter in the same write.
  Read the allocated ID after the insert; SQLite's `RETURNING` sees the row
  before the trigger changes it.
- Timestamps are integer milliseconds mapped to `Date`. Date-only fields stay
  ISO dates in text columns. JSON is stored as text. Foreign keys are enforced.
  SQLite does not index child foreign keys automatically.

**A pull request and a discussion are issues**, as in GitHub: one `issues` row
per thread with `kind`, plus a `pull_requests` or `discussions` row keyed by the
issue id. Comments, labels, assignees and timeline events point at `issues.id`,
so one set of helpers serves every kind and deleting a thread cleans up
everything under it. A merged pull request is a closed issue whose `merged_at`
is set. All kinds share one per-repository number sequence, claimed atomically
with `UPDATE … RETURNING` rather than app-level locking; `(repo_id, number)` is
unique.

Thread reads go through `thread-store.ts`: one list query serves the web and
REST lists — a single indexed `SELECT` per page, with the total from
`count(*) over ()` and a separate count only for a page past the end.

## D1 limits that shape the code

| Limit | Effect |
| --- | --- |
| 100 bound parameters per statement | Variable-size inserts go through `insertAll` (`src/db/bulk.ts`), which splits rows into statements that fit and sends one atomic `db.batch()`. Variable `IN` lists use `inJsonArray` (`db-filters.ts`), which packs the values into one JSON parameter. |
| 2 MB per row or value | Large payloads (Git objects, release assets, wiki and gist content) live in R2 and Durable Objects, never in D1 columns. |
| 10 GB per database | Holds metadata only; repository bytes are in R2. |
| No interactive transactions | Atomic multi-step writes are `db.batch()`; cross-step caps use a guarded single statement or the `RepoStore` lease. |

## Migrations

From `apps/web`, generate with `pnpm db:generate`, review the SQL in
`drizzle/<timestamp>_<name>/migration.sql`, and run `pnpm db:migrate:local`
to apply it to the local Workers simulation. The orchestrator applies
remote migrations with `pnpm db:migrate <database-id>` before deploying code
that depends on them. Apply to staging before production.

## Multi-step writes

Use `db.batch()` for unconditional writes that must commit together. D1 does
not support interactive transactions, and each statement can bind at most
100 parameters.

A write that uses compensating operations handles failures according to when
they occur:

- **Before it commits**: persist the root row and delete it in a `catch`, which
  cascades. Cleanup is best-effort — log its failure at error level and rethrow
  the original error — so a duplicate-free retry depends on cleanup succeeding.
- **Rows that must agree** (one latest release): clear the others first, write,
  then restore the cleared rows in the `catch`, logging a failed restore rather
  than throwing. Writes are not serialized, so two concurrent creates with
  `make_latest` can still both leave a latest release.
- **After it commits**: follow-ups (timeline, activity, notifications,
  cross-references, closing linked issues) run through `bestEffort`, logged at
  error level while the request succeeds — an error for a committed change
  would make the retry fail or duplicate it.
