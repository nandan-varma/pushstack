---
title: "Deployment"
description: "Cloudflare Workers runtime constraints that are easy to break."
---

## Target: one Cloudflare Worker

The `pushstack` Worker (`apps/web/cloudflare.config.ts`) builds through
`@cloudflare/vite-plugin`. Its production configuration names `git.nandan.fyi`;
staging has its own domain, R2 bucket and D1 database. Cloudflare also provides
Workers Rate Limiting bindings and Workers Logs.
The deployment stays on the Workers Paid plan only: no Containers, always-on
processes, Workers Cache or Sentry. Browser release uploads stay on the app
origin (`connect-src 'self'`) and use the same `STORAGE` binding, in 8 MiB parts.
Git packs stream through the Worker to stay within its isolate memory budget;
see [Git storage](/docs/internals/git-storage) for request and repository caps.

The Worker runs on workerd with compatibility date `2026-12-17` (Node
compatibility and `process.env` population are on by default, so there is no
`nodejs_compat` flag), `global_fetch_strictly_public`, `observability.enabled`,
and `limits.cpuMs = 30000`.

- `src/server.ts` is the Worker entry. It routes gist `.git` URLs and applies
  the security/`X-Robots-Tag` headers.
- `RepoStore` (`src/server/repo-store.ts`) is the per-repository SQLite Durable
  Object exported from the Worker entry and declared in `cloudflare.config.ts`;
  it owns refs/HEAD for the repository and wiki, the pack manifest, publish
  fence, limits and maintenance state.
- Non-string bindings live on `env` from `cloudflare:workers` (`DB`,
  `STORAGE`, the rate-limit bindings); text and secret bindings are also
  populated in `process.env`. `EMAIL_MODE` is an explicit text binding
  (`send` in production, `log` elsewhere); an unset or unknown value throws.
  Non-production modes have no fallbacks for `BETTER_AUTH_URL` or
  `RESEND_EMAIL_FROM`: both must be set in the environment (production uses
  `https://git.nandan.fyi` and `pushstack@nandanvarma.com`).
- `vitest.config.ts` stays a separate Node Vitest config and aliases
  `cloudflare:workers` to `src/test/cloudflare-workers.ts`; the smoke/perf
  Vitest configs use the same alias.

`pnpm typecheck` runs `cf workers types` before `tsc` to generate the
gitignored `.cloudflare/types` declarations from `cloudflare.config.ts`.

## Build and deploy

`pnpm exec cf build` runs the Vite + Cloudflare build and writes Build Output
to `.cloudflare/output/v1`. Check a Worker change locally with
`pnpm exec cf build` and `pnpm exec cf deploy --dry-run`; never deploy from a
worker branch.

`pnpm dev` / `vite preview` run in workerd; apply the local D1 migrations
before use and supply the bindings documented in `apps/web/.env.example`.
`pnpm dev:local` instead runs Vite in Node with on-disk SQLite and Git under
`.pushstack-local/`, and logs email. Both use the same Worker entry and D1
driver. See [database migrations](/docs/internals/database) for deployment order.

### Production deploys

Cloudflare Workers Builds deploys the `pushstack` Worker on every push to
`main`, as it does for `pushstack-docs`: it builds from the repository root
with `pnpm exec turbo run build --filter=@pushstack/web` and deploys with
`pnpm --filter @pushstack/web exec cf deploy --prebuilt`. A deploy keeps the
Worker's existing secrets (`BETTER_AUTH_SECRET`, `RESEND_API_KEY`), so only
the first deploy or a rotation passes `--secrets-file`. Apply D1 migrations
(`pnpm db:migrate <database-id>`) before merging a change that needs them:
Workers Builds does not run migrations.

Staging is the `pushstack-staging` Worker at pushstack-staging.nandan.fyi with
its own D1 database and R2 bucket; build with `vite build --mode staging` and
deploy with `cf deploy --prebuilt --mode staging`.

## Crawler traffic

Repo views render in the Worker per request (per-request CSP nonce,
session-dependent content), so their HTML is not CDN-cacheable. `robots.txt`,
`public/_headers` and the Worker response header send `X-Robots-Tag noindex`
for well-behaved crawlers; Workers Rate Limiting bindings cap anonymous git,
API, archive and device-flow traffic (ceilings in
`src/server/rate-limit-config.ts`). Generic HTTP-client agents are deliberately
allowed: scripts use them against the REST API. `raw` and `archive` set their
own `Cache-Control` (immutable for commit-pinned URLs, 60-second `s-maxage`
for branches).

## Docs site

The docs site is the Cloudflare Worker `pushstack-docs` at docs.git.nandan.fyi,
configured by `apps/docs/cloudflare.config.ts`. Every docs page is prerendered
at build time and served as a static asset; the Worker runs only for
`/api/search` (pinned with `runWorkerFirst`), the `/` redirect, and misses such
as 404s. Cloudflare Workers Builds builds from the repository root and deploys
from `apps/docs` with `pnpm exec cf deploy --prebuilt`.
