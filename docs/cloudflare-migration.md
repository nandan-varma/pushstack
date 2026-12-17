# PushStack main app — Workers-native migration design (revised)

Status: **design only; STOP for approval before code.** Branch `cloudflare` (docs-site
migration commits `ef7d0d59`, `8b810eda`; Stage A CI fix is PR #466 on `fix-ci`,
commits `a32d7671`, `03165e2b`). Scope: `apps/web` and the packages it uses
(`git-fs-s3`, `git-edge`, `api-contract`).

Owner constraints applied throughout: **zero incremental cost** on the existing $5
Workers Paid plan, no always-on processes, no paid add-ons; no
production data to preserve (new `BETTER_AUTH_SECRET`, webhooks/sessions can be
recreated); Neon stays via **Hyperdrive** `HYPERDRIVE` (id
`80e403e77bff48d1a4775b78dc67b1bf`, **query caching remains disabled**); Sentry is
dropped for Workers observability; S3 API keys are removed at runtime.

## 1. Target architecture

One Worker `pushstack` at `git.nandan.fyi`, TanStack Start on Vite through
`@cloudflare/vite-plugin`; custom `src/server.ts` entry (keeps gist `.git` routing at
`src/server.ts:10-25`, custom exports/Durable Object classes). Remove Nitro and its
`vercel` preset (`vite.config.ts:7,38-83`), `ssr.target: "node"`
(`vite.config.ts:127-130`), `vercel.json`, `@vercel/functions`, and `VERCEL_*`
branches (`lib/auth.ts:20-31,130`; `instrument.server.mjs:9`).

`compatibilityDate: "2026-12-17"`: Node compatibility and `process.env` population
are on by default (no `nodejs_compat` flag). Add
`compatibilityFlags: ["global_fetch_strictly_public"]` for webhook outbound fetch
(§4). No Workers Cache; `observability: { enabled: true }`; no Sentry dependency,
config, DSN or CSP origin.

Bindings/config in `apps/web/cloudflare.config.ts` (sketch):

```ts
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "pushstack",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint,
    domains: mode === "production" ? ["git.nandan.fyi"] : [],
    observability: { enabled: true },
    exports: { RepoStore: exports.durableObject({ storage: "sqlite" }) },
    env: {
      HYPERDRIVE: bindings.hyperdrive({ id: "80e403e77bff48d1a4775b78dc67b1bf" }),
      STORAGE: bindings.r2({
        name: mode === "production" ? "pushstack" : "pushstack-staging",
      }),
      BETTER_AUTH_SECRET: bindings.secret(),
      RESEND_API_KEY: bindings.secret(),
      BETTER_AUTH_URL: bindings.text("https://git.nandan.fyi"),
      RESEND_EMAIL_FROM: bindings.text("pushstack@nandanvarma.com"),
      // One Workers Rate Limiting binding per configured resource (schema §5)
      RL_GIT: bindings.rateLimit({ namespace: "4101", simple: { limit: 20, period: 60 } }),
      // ...RL_API, RL_API_WRITE, RL_AUTH, etc.
    },
  },
}));
```

The Worker owns all routes: UI/SSR, REST `/api/v3`, GraphQL `/api/graphql`, auth,
gists, wiki URLs, and git smart HTTP (`git-http.ts:82-108,332-407`; `src/server.ts`
for gist `.git`). Static assets are served by the asset layer; no
`runWorkerFirst: true` (no dynamic route collides with asset paths).

### 1.1 Per-repo Durable Object — single source of truth for mutable refs

- One SQLite-backed Durable Object per repository (`RepoStore`, id derived from
  `ownerKey/repoName`; same class keyed by gist id for gists). It stores refs for
  **both** the repository and its wiki (keyed by `kind: "repo" | "wiki"`), HEAD,
  initialisation state, pack manifest and maintenance state in SQLite. The wiki is a
  sibling bare repo today (`git-storage-naming.ts:50-63`, `wiki-git.ts:64-88,217-266`);
  `parseGitUrl` already tags wiki clone URLs (`git-http.ts:82-108`,
  tests `git-http.test.ts:49-72`), and all wiki refs move into the same repo DO.
- Suggested SQLite tables: `refs(kind, name, oid, PRIMARY KEY(kind,name))` (covers
  branches, tags, `refs/pull/<n>/head`), `head(kind PRIMARY KEY, ref, oid)`,
  `packs(sha PRIMARY KEY, kind, key, size, object_count, keep_until, state)`,
  `repo_limits(kind, bytes, objects)`, `publish(kind PRIMARY KEY, fence, holder,
  expires_at)`, `maintenance(state, next_at, attempts)`.
- **Only the DO writes refs/HEAD.** Every read obtains a DO RPC snapshot (refs + HEAD +
  monotonic `generation`); every write goes through a DO RPC transaction. Remove
  refs/HEAD/config/packed-refs and `.keep` files from R2 for new repositories; R2
  holds only immutable git objects/packs/indexes and release objects. No per-isolate
  mutable ref/list cache remains (`git-fs.ts:53-68,165-176` mutable TTL cache and
  `git-cache.ts:8-11`/`git-edge/cache.ts:56-59` mutable entries are removed). Only
  immutable objects may be cached, with a small bounded budget (default 16 MiB raw +
  4 MiB parsed; current defaults are 1 GiB and 256 MiB, respectively).
- **Serialized receive-pack publication and CAS:** `beginPublish(kind)` returns a
  monotonic fence/token and rejects or queues a second receive-pack for the same
  repo/wiki; a DO alarm expires an abandoned fence. The Worker uploads/indexes the
  pack to R2 (unreferenced, content-addressed), runs branch protection and fsck
  against the DO snapshot, then calls ONE `commitPublish(token, snapshotGeneration,
  updates, packDescriptor)` RPC. In one SQLite transaction the DO verifies the fence
  is current, every `oldOid` equals the current stored ref (CAS), and applies all
  ref updates + records the pack atomically. Any stale writer (including one whose
  fence expired or whose snapshot changed) is rejected; its unreferenced pack is
  deleted by the worker/DO reaper. This directly fixes the reviewer's blocking bug:
  the current `withRepositoryLock` Postgres lease (`git-repo-lock.ts:1-8,29-54,
  74-109`; `repo_locks` at `db/app-schema.ts:1438`) can lapse while a writer is
  alive, and the per-isolate mutable caches (`git-fs.ts:53-68`) let a stale
  `checkRefCas` read pass (`receive-pack.ts:162-190`). Authorization (`git-auth.ts`),
  branch protection (`vetPush`/`isForcePush`, `branch-protection.ts:124-176`) and
  all ref-name validation (`isSafeFullRefName`) still run before commit, and the
  commit transaction re-checks CAS so validation can never authorize an update that
  moved underneath it.
- **Maintenance via DO alarms:** a successful commit increments pack count/bytes/
  object count in SQLite. When pack count ≥ threshold (currently 4,
  `http/repack.ts:79`) or maintenance is requested, the DO schedules its own alarm.
  The `alarm()` handler performs streaming repack/recovery in bounded steps (read
  pack chunks via R2 ranges, write R2 multipart, update pack manifest + delete stale
  packs only after the new pack is durable and indexed) and re-arms itself if a step
  budget is reached. Alarm also reaps unreferenced/abandoned packs and expired
  `keep_until` entries. No `setInterval` lease heartbeat, no Postgres lock table, no
  always-on process.
- **Other git writes:** web commits, merges, wiki page saves, pull-head updates,
  fork/import/rename/delete go through the same DO RPC boundary (per-repo DO plus a
  DB transaction for repository-row changes). `withRepositoryLock`/`withLockKey`
  git uses are removed; remaining DB-only capacity locks (`repository-capacity.ts:30-
  34`, `project-store.ts:225`) become transactions + `pg_advisory_xact_lock` on the
  new `pg` connection, not a Workers lease. `repo_locks` table and `git-repo-lock.ts`
  can be dropped after migration (schema change via `db:push`; see §5 warning about its
  backfill wrapper).
- **GitFs split:** add an explicit `RefStore` boundary in `git-fs-s3`: object reads
  (`objects/pack/*`, index/range reads) use the R2 binding store; refs/HEAD reads and
  ref writes use the DO RPC API instead of pretending refs are files in R2. Update
  `info-refs.ts`, `upload-pack.ts`, `refs.ts`, `ops/branch.ts`, and `git-read.ts`
  callers to pass a ref snapshot. Gist refs use the same DO class keyed by gist id
  (`gist-git.ts:64-123` uses `withGistLock` today).

### 1.2 R2 binding-only object store

New store in `packages/git-fs-s3/src/stores/r2-binding.ts` implementing `ObjectStore`
(`types.ts:8-38`) over `env.STORAGE` (R2 binding): `get`/`getRange` via
`STORAGE.get(key, { range })`, `put`, `delete`, `head`, `list` (map `objects`,
`delimitedPrefixes`, `truncated`, `cursor`; no XML parser), and streamed copy for
fork/rename (R2 binding has no `CopyObject`). Delete the Worker's S3 client path:
`apps/web/src/lib/r2.ts:27-82` uses `aws4fetch` + S3 API today; remove `aws4fetch`
runtime usage and `@aws-sdk/client-s3` usage from the Worker bundle. Keep the retry
classification (5xx/429/timeouts) and bounded immutable-only cache around the
binding.

### 1.3 Parity checklist (reviewer findings)

- **Wiki URLs:** `/owner/repo.wiki[.git]/{info/refs,git-upload-pack,git-receive-pack}`
  must route through the same code path and use the same repo DO with `kind="wiki"`
  (`git-http.ts:82-108`; `git-http.test.ts:49-72`); add Worker-runtime tests for both
  `.wiki` and `.wiki.git` clone URLs and wiki push protection (`authorizeWikiGitRequest`,
  `git-auth.ts:88-94`).
- **PAT/repo authorization:** keep `git-auth.ts:1-131` exactly: Basic auth PATs only
  (no passwords, no cookies), `getAccessForRepository`/collaborator/archived checks,
  read/write scopes and wiki edit rules.
- **Branch protection:** keep `vetPush` and `isForcePush`/`behindBase`
  (`branch-protection.ts:124-176,293-310`) before DO commit; the CAS transaction
  rejects if refs moved after validation.
- **Rate limiting / client IP:** app limiter reads **only** `CF-Connecting-IP` (see §2);
  no `x-forwarded-for`/`x-real-ip`/`x-vercel-forwarded-for` fallbacks.
- **Post-push effects:** after a successful DO commit, retain `afterRepositoryPush`
  cache invalidation, `recordPushReferences`, draft releases of deleted tags,
  `recordDeletedHeads`, `emitPushEvents`, `emitPullRequestSynchronizations`
  (`git-http.ts:185-269`), and wiki's reduced post-push path
  (`git-http.ts:201-202`; `wiki-git.ts:237,263`). Run after-response work through
  `waitUntil` from `cloudflare:workers` (`after-response.ts:6-30`); delete
  `@vercel/functions`.

## 2. Auth, database, observability

- **Better Auth:** email/password, Postgres Drizzle adapter, username plugin,
  sessions + cookie cache (`lib/auth.ts:54-168`); same origin `git.nandan.fyi`, same
  cookie prefix/secure settings. Generate a **new `BETTER_AUTH_SECRET`** (owner
  approved logout of all sessions). Drop old webhook rows/`secretSealed` values (secret
  change makes them undecryptable); existing webhooks can be recreated.
- **IP resolver:** Better Auth's default reads `x-forwarded-for` (`@better-auth/core`
  `utils/ip.mjs` `DEFAULT_IP_HEADERS`); configure
  `advanced.ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] }` in `auth.ts:141-
  156` so only Cloudflare's single-value header is trusted (Better Auth's `getIP`
  accepts a single header value; Cloudflare strips client-supplied
  `CF-Connecting-IP`). App `clientIp()` (`server/rate-limit.ts:176-189`) must also
  read **only** `CF-Connecting-IP`, else `"unknown"`; no XFF/`x-real-ip` fallback.
  Update tests that set `x-forwarded-for`/`x-vercel-forwarded-for`
  (`api-rate-limit.test.ts:50,245,268`, `device-flow-metering.test.ts:13,62`,
  `archive-rate-limit.test.ts:33`, `auth-immutable-fields.test.ts:42`, etc.).
- **Workers Rate Limiting binding:** replace Postgres `rate_limits` counters
  (`server/rate-limit.ts:1-138,286-442`) and Better Auth's custom storage with a
  binding-backed limiter (`cloudflare.config.ts` `bindings.rateLimit({ namespace,
  simple: { limit, period } })`). Bindings only support periods `10` or `60` seconds,
  are per-Cloudflare-location and approximate (counts can momentarily exceed the
  limit), and do not expose count/reset. Map each `RateLimitResource` to a binding
  with a 60 s ceiling (e.g. API authenticated 84/min, anonymous 2/min, write 20/min,
  git read authenticated 34/min, anonymous 2/min, git write 9/min, auth-failure
  1/min, OAuth/device buckets per existing ratios) and use `delta` for GraphQL query
  cost; `/rate_limit` and `X-RateLimit-*` headers report the configured 60 s
  limit/window (approximate, no exact used/reset from the binding). No separate
  billing dimension for the binding; invocations are billed at normal Worker rates.
  Keep fail-open logging (`logWarn`) for binding errors like the old DB limiter.
- **Hyperdrive + `pg`:** switch runtime from Neon HTTP (`db/index.ts:1-4,37-42`) to
  `pg` + `drizzle-orm/node-postgres` using `env.HYPERDRIVE.connectionString` with a
  per-request client/pool; Hyperdrive query caching stays **disabled** on config
  `80e403e77bff48d1a4775b78dc67b1bf` (do not add a caching option that re-enables it).
  `pg` already exists (`apps/web/package.json:67`). Keep `DATABASE_URL` only for
  scripts/drizzle-kit/local Node tests; no runtime `DATABASE_URL` secret.
  **Caution:** `pnpm db:push` wraps drizzle-kit push followed by
  `scripts/backfill-logins.ts` (`scripts/db-push.ts:13-14`); for inspections use
  read-only SQL/`--explain` per AGENTS and only the orchestrator runs pushes, schema
  first, then deploy.
- **Observability:** drop Sentry entirely: remove `@sentry/tanstackstart-react`,
  `instrument.server.mjs`, Sentry init/wrappers (`server.ts:29-38`,
  `start.ts:37-53`, `perf-log.ts:244-285`, `router.tsx:72-81`,
  `__root.tsx:135-146`), the Vite Sentry plugin/source-map gate
  (`vite.config.ts:85-96`), `VITE_SENTRY_DSN`/`SENTRY_*`, and the Sentry origin from
  CSP (`csp.ts:79`; `csp.test.ts:79-103`). Keep structured `logError`/`logWarn`
  (JSON lines via console) and `X-Request-Id`; enable Workers Logs. No error-tracking
  vendor cost.

## 3. Streaming, measured workerd memory test, and explicit limits

### 3.1 Measured workerd memory result

Method (scratch test outside the repo, not committed): `workerd 1.2026-12-10` with
`compatibilityDate: "2026-12-17"`, one fresh process per sample on macOS arm64;
warmup request then a request allocates/touches N MiB of `Uint8Array` (global
retention for hold/copy/triple), or consumes N MiB in 256 KiB chunks for `stream`;
RSS measured with `ps -o rss=` before/after (baseline ~33 MiB process RSS excluded
from deltas). Local workerd did **not** enforce the 128 MB isolate OOM cap (a
cumulative ~1 GB allocation succeeded), so limits below apply the platform 128 MB cap
to measured RSS deltas; the hard OOM boundary must be confirmed on a deployed preview
with budget probes.

| Scenario | Pack size(s) | Measured RSS delta | Per-MiB |
| --- | --- | --- | --- |
| Retained single pack buffer (`hold`) | 8/16/24/32/48 MiB | 8.7/16.7/24.7/33.3/49.3 MiB | **1.03–1.09×** (avg ~1.04) |
| Pack + full copy (`copy`, simulates old request/body copy) | 8/16/24/32/48 MiB | 16.8/33.3/49.2/65.3/97.3 MiB | **2.0–2.1×** |
| Pack + copy + frame copy (`triple`, old upload framing) | 8/16/24/32/48 MiB | 24.7/49.3/73.4/97.3/**145.4** MiB | **3.0–3.1×** (48 MiB pack alone exceeds 128 MB) |
| Streaming consume in 256 KiB chunks | 16/64/96 MiB | 0.9/4.1/4.1 MiB | **constant, not per-MiB** |
| Index + Map metadata | 10k/25k/50k/100k entries | 9.2/15.4/19.6/31.0 MiB | **~0.31 MiB/1k objects; budget 0.5 MiB/1k** |

Conclusion: buffering whole packs is untenable (a 48 MiB pack copied three times is
already ~145 MiB); streaming keeps memory flat at a few MiB; per-object metadata is
the remaining scaling cost.

### 3.2 Limits derived from the measurements

Hard platform limits: 128 MiB memory; 30 s default CPU per HTTP invocation (5 min
max configurable, but **set Worker `limits.cpuMs` to 30_000** rather than 5 min so a
runaway request cannot burn CPU budget); zone request-body cap 100 MB on Free/Pro.
Budget calculation: 128 MiB minus a conservative **48 MiB fixed reserve** (runtime,
app bundle, JS heap, transient) leaves **80 MiB**. Use measured 1.04× per chunked
buffer and 0.5 MiB per 1k objects.

| Limit | Proposed value | Basis |
| --- | --- | --- |
| `MAX_PUSH_BODY` (receive-pack body) | **32 MiB** | Streamed to R2 multipart in 8 MiB parts; streaming working set ~4–16 MiB; even an accidental single copy measures ~2.1× = 67 MiB + 48 reserve < 128. Replace 50 MiB default (`config.ts:18-21`) |
| `MAX_REPO_BYTES` (packed bytes per repo, incl. wiki) | **100 MiB** | Repo never held whole: clone streams R2 ranges, receive-pack streams, repack streams in alarm steps; cap bounds R2 ops/CPU/walk time. An accidental whole buffer would exceed budget, so all whole-pack buffering paths are deleted or rejected |
| `MAX_OBJECTS_PER_REPO` | **20,000** | Index/maps budget 20k × 0.5 MiB/1k = ~10 MiB + raw `.idx` ~0.6 MiB; fits in 80 MiB alongside 8 MiB multipart part and transient inflate; bounds CPU of reachability/fsck/repack. Legacy `MAX_IMPORT_OBJECTS` 100k (`limits.ts:301`) reduced accordingly |
| `MAX_OBJECT_BYTES` / `MAX_RAW_BYTES` | **32 MiB** | Single blob buffer ≈33 MiB measured + 48 reserve; `MAX_RAW_BYTES` currently 50 MiB (`limits.ts:152`); raw/diff reads inflate whole object via isomorphic-git |
| Diff budgets | keep 10 MiB / 3,000 files (`packages/git-fs-s3/src/ops/diff.ts:11-20`) | already bounded; fits |
| Release asset part size | **8 MiB** upload part (max asset 2 GiB via R2 multipart, `api-contract/src/limits.ts:59`) | Each Worker upload part buffers ≤8 MiB (~8.5 MiB measured) + 48 reserve, safely under 128 MiB |
| Cache | `GIT_CACHE_MAX_SIZE` default **16 MiB** raw; parsed cache **4 MiB** | Currently 1 GiB (`config.ts:13`) and 256 MiB (`git-cache.ts:8-11`), both exceed the isolate; only immutable objects cached |

Over-limit pushes: abort the R2 multipart upload and respond with a clean
git-protocol receive-pack result (`receivePackResponse`, `receive-pack.ts:394-437`)
carrying an `unpack` error + sideband progress text such as `push exceeds 32 MiB
limit` (or `repository exceeds 100 MiB / 20,000 objects`), so `git push` prints
`remote: ...` and rejects refs; if the cap is exceeded before the pkt-line command
prefix is read, return HTTP 413 with the same message. Clone/fetch of an existing
repo is only possible within the caps; over-cap legacy repos are not imported
without owner approval. UI shows the limits via shared constants (e.g. release
form near `ReleaseForm.tsx:118,259-263`, push/clone guide, repository settings).

### 3.3 Streaming data path (replace buffering)

- **Receive-pack:** read only the bounded pkt-line command prefix; stream the pack
  section directly into R2 multipart (`STORAGE.createMultipartUpload`, 8 MiB parts,
  `uploadPart`) while an incremental parser indexes entries and hashes the stream
  (no whole-body `Uint8Array`: delete `git-http.ts:149-169`). Index/verify objects
  from bounded chunks; abort multipart on error/limit. The pack becomes visible only
  when the DO commit records it; fsck/reachability read needed objects through R2
  ranges with bounded concurrency and the 32 MiB object cap. Auto-repack is the DO
  alarm streaming path, not synchronous post-push buffering (`repack.ts:293-340`
  must not load whole packs).
- **Upload-pack / clone:** single-pack fast path streams the R2 object body through a
  pkt-line side-band TransformStream (no `readFile` of pack+idx, no framing copy:
  remove `upload-pack.ts:128-143,175-178`). Multi-pack/incremental fetch streams pack
  entries from R2 ranges/multipart output with incremental SHA-1 trailer and bounded
  in-flight ranges; no `buildPackFromExistingPacks` whole-pack concat
  (`pack-reuse.ts:129-141,152-199`) and no `git.packObjects` full-memory fallback;
  if an object isn't packed/reachable within limits, return a git-protocol error
  rather than OOM. Side-band framing is chunked transforms, never one `concat`.
- **Fork/import/archive:** fork copies object packs via streamed R2 get→put in
  bounded chunks; DELETE `MAX_IMPORT_BYTES` 128 MiB in-memory `copyMissingObjects`
  approach (`copy-objects.ts:185-227`; `limits.ts:295-302`) and replace with a
  streaming import under the same object/size caps (or reject imports over limits).
  Archive downloads keep the existing range/chunk streams (`release-assets.ts:239-
  258`); raw/diff are capped by `MAX_OBJECT_BYTES`.

## 4. Webhooks, release uploads, CSP

### 4.1 Webhooks (SSRF model)

- Replace `webhook-deliver.ts:10,162-226` `node:https.request({ lookup })` (Workers
  `https.request` wraps `fetch` and does not support `lookup`/socket pinning) with
  global `fetch` and `redirect: "manual"` (never follow redirects; a 3xx is recorded
  as the received status like today, no redirect target is fetched). Keep the
  existing URL validation: HTTPS only, reject non-global literals, resolve with
  `node:dns/promises` (supported, one subrequest per host) and reject any non-global
  address (`webhook-deliver.ts:83-121`); set `compatibilityFlags:
  ["global_fetch_strictly_public"]` in `cloudflare.config.ts`. Workers' edge also
  blocks `fetch` to private/loopback/link-local/internal addresses regardless of the
  flag. Never proxy, never follow redirects, keep 10 s per-attempt
  `AbortSignal.timeout`, cap response bytes while reading the stream (64 KiB /
  `MAX_WEBHOOK_RESPONSE_BYTES`), keep HMAC signing and two attempts + 2 s delay
  (`webhook-deliver.ts:228-304`). **SSRF limitation documented:** Worker `fetch`
  cannot pin a socket to a pre-resolved IP, so DNS rebinding between validation and
  connect is mitigated only by `global_fetch_strictly_public` + edge private-IP
  blocking + no redirects; no raw socket escape in the runtime.
- Delivery runs in `waitUntil(() => ...)` from `cloudflare:workers`; if the inline
  2 s retry needs durability beyond `waitUntil`, use a DO alarm retry (no Queue:
  Queues are unnecessary here; Workers Paid includes 1M operations/month so a small
  queue would be $0, but adds complexity). 429/5xx from a hook is a recorded failure,
  not retried, preserving current semantics. No crons exist (`vercel.json` has none);
  no Cron Triggers needed.

### 4.2 Release uploads via R2 multipart (no S3 presign)

- Remove presigned S3 PUT: delete `presignR2Put` (`lib/r2.ts:48-82`), S3 keys,
  `startAssetUpload`'s presigned URL flow (`server/release-assets.ts:160-217`),
  `upload-assets.ts:18-53` direct `fetch(uploadUrl)`, and presign branches in
  `server/releases.ts:251-269` / `api/releases.ts:422-463`.
- New Worker-side multipart flow: `start` creates the DB open row and
  `STORAGE.createMultipartUpload(...)` (store `uploadId`/key), returns part size
  (8 MiB) and upload endpoint; browser uploads each slice via same-origin Worker
  endpoint (`fetch` with `Blob.slice`, authenticated session + same-origin/CSRF
  check + repo write access), Worker buffers at most 8 MiB and calls
  `uploadPart`; `complete` calls `completeMultipartUpload`, verifies object size
  equals declared size (≤2 GiB) before marking `state: "uploaded"`, and rejects
  replays once uploaded; abort/delete on mismatch like current `finishAssetUpload`
  (`release-assets.ts:193-217`). Existing small inline base64 path can stay for
  ≤3 MB (`MAX_RELEASE_ASSET_INLINE_BYTES`) or use the same endpoints. The REST
  asset-upload API keeps a same-origin upload URL/target; document the changed
  upload transport (no external S3 URL) in the API contract/docs.
- CSP: after removing Sentry, `connect-src` is simply `'self'` (uploads now go to
  the same origin); remove Sentry origin tests/DSN handling in `csp.ts:69-107` and
  `csp.test.ts:79-103`; keep nonce/theme hash/style rules (`form-action 'self'`).
  Current presigned R2 host was never in `connect-src`, so this also fixes browser
  uploads under CSP. Add a real Playwright browser test: create release, upload a
  >3 MB file in slices from the browser, finish, download and verify bytes/CSP
  headers.

## 5. Data, environment, existing repos

- **Secrets/runtime env:** `BETTER_AUTH_SECRET` (new generated secret; sessions and
  old sealed webhook secrets intentionally reset), `RESEND_API_KEY` (user supplies
  or regenerates), text `BETTER_AUTH_URL=https://git.nandan.fyi`,
  `RESEND_EMAIL_FROM` (default `pushstack@nandanvarma.com`); tuning text vars
  `GIT_CACHE_MAX_SIZE` (16 MiB), `GIT_HTTP_MAX_BODY_BYTES` (32 MiB),
  `GIT_CACHE_TTL`, `PUSHSTACK_PERF_LOG`, `SLOW_REQUEST_MS`. `DATABASE_URL` remains
  only for local scripts/tests/drizzle-kit; Worker uses `HYPERDRIVE`. Dead/removed:
  `R2_*`, `VITE_SENTRY_DSN`, `SENTRY_AUTH_TOKEN/ORG/PROJECT`, `VERCEL_URL`,
  `VERCEL_ENV`, `RATE_LIMIT_*` per-request envs (binding config instead). No
  `.env*` values in git; secrets via `cf`/cloudflare config `bindings.secret()`.
- **Existing data:** keep the Neon database (rows/meta/issues/PRs/releases; schema
  changes only additive/compatible; run `db:push` through the orchestrator, watching
  the `backfill-logins.ts` wrapper at `scripts/db-push.ts:13-14`). Keep R2 bucket
  `pushstack` objects in place; remove old refs/HEAD/config files from the *read*
  contract. Because the DO is a new source of truth, existing owner repositories need
  a ref import. **Recommendation: one-shot import** of existing `repos/…` (and wiki
  refs; gists if present) because objects/packs already live under
  `repos/{owner}/{repo}/git/objects/pack/…` and only refs/HEAD need seeding into
  each repo DO; a one-shot admin script reads old `HEAD`/refs via the R2 binding,
  verifies referenced packs/indexes exist, seeds DO tables, and records pack
  manifests/limits; skip any repo over 100 MiB/20k objects and report it. If the
  repo count/verification isn't trivial, acceptable fallback is a clean start
  (empty DO state, old bucket objects left untouched). Drop `webhooks` and
  `webhook_deliveries` rows (or clear secretSealed rows) because of the new auth
  secret; existing release objects remain addressable under their keys.
- **Staging:** separate Worker name/mode `pushstack.<account>.workers.dev` using
  `pushstack-staging` bucket and a separate Neon branch (owner creates the Neon
  branch via console; also create a staging Hyperdrive config over that branch and
  supply its id + staging `DATABASE_URL` for local drizzle/e2e). Staging needs its
  own `BETTER_AUTH_SECRET` and Resend setting; production uses `pushstack` bucket
  and Hyperdrive `80e403e77bff48d1a4775b78dc67b1bf`.
- **Docs/AGENTS:** update `AGENTS.md:12,21,25` (Worker/Hyperdrive/DO refs/binding
  limits, remove Vercel/4.5 MB/Nitro pin wording), `apps/docs/content/docs/internals/
  deployment.md:1-61` (new architecture/staging/cutover/limits/cost), `git-storage.md`
  (DO refs, R2 binding, streaming/limits, remove lease/presign text), `performance.md`
  (remove Sentry breadcrumbs, document bounded cache), `security.md` (CF-Connecting-IP,
  rate limiting binding, webhook SSRF, upload path), `testing.md` (workerd memory
  tests/browser upload), `index.md` (architecture), `libraries/git-fs-s3/*` guides
  (R2 binding store, DO ref driver, streaming), `apps/web/.env.example`, README.

## 6. Cost model (owner a few times/week + ~50 recruiter visits/month)

Assumptions: ~62 visits/month (50 recruiter + ~12 owner), ~8–12 dynamic Worker
requests/visit (SSR + server functions; static asset requests are free/unlimited),
~1,000–2,000 Worker requests/month budget; ~100 git/API smoke hits; assume one repo
page does ~20 R2 reads and clone/push a few times/month.

| Resource | Estimated usage/month | Included on $5 Workers Paid / free tier | Marginal bill |
| --- | --- | --- | --- |
| Workers requests (dynamic) | ~1–2k | 10M/month | $0 |
| Workers CPU | ~30–150k CPU-ms (avg 20–100 ms/req) | 30M CPU-ms/month | $0 |
| Durable Object requests | ~3–10k | 1M/month + $0.15/M after | $0 |
| DO duration | ~4–30 GB-s (10 ms × 128 MB × requests) | 400,000 GB-s/month | $0 |
| DO SQLite storage/rows | <1 MB, ~20k rows read | 5 GB-month included; rows read/writes included (first 25B/50M/month) | $0 |
| R2 storage | owner repos + releases ≈ ≤1 GB (verify inventory; budget up to 5 GB) | 10 GB-month free | $0 unless >10 GB ($0.015–0.0185/GB-mo) |
| R2 Class A ops (writes, multipart, list) | <5k | 1M/month free | $0 |
| R2 Class B ops (reads, heads) | <100k | 10M/month free | $0 |
| R2 egress | small | Free | $0 |
| Rate Limiting bindings | calls in Worker invocations | no separate charge (binding is Workers runtime) | $0 |
| Queues | 0 (not used) | 1M ops/month included if ever needed | $0 |
| Workers Logs/observability | a few MB/month | Workers Paid: 50 GB/month ingestion, 10 GB-month storage (5 TB/day hard cap) | $0 |
| Hyperdrive | queries in Worker invocations | Included in Workers Paid; query caching disabled | $0 |
| **Total** | | | **$5/month existing plan, $0 incremental** |

What could create a bill: crawlers/bots hitting anonymous git/smart-HTTP or many
SSR pages (Worker requests/CPU, DO requests/duration, R2 ops), an attacker pushing
large repos (CPU/R2 Class A/R2 storage >10 GB), huge logs/observability, or enabling
Workers Cache/billable features/Sentry/Queues/paid add-ons. Guards: keep
`public/robots.txt` Disallow and `X-Robots-Tag` headers from `vercel.json` on every
response; use the Rate Limiting binding per-IP/per-user on git, auth, API and webhook
routes; require PAT auth for writes; enforce push/repo/object/part limits; keep
public repos small; add the free-plan zone WAF rule/rate limit if the zone plan
allows (verify current zone plan), or rely on binding limits; set Workers/DO
spending limits/alerts and don't enable Workers Cache; no Queues or Sentry.

## 7. Staged implementation plan (each stage its own PR)

Process: one branch/PR per stage, squash merge, never `--delete-branch`, PR body via
`--body-file`, no AI/tool attribution; each stage updates any AGENTS/docs line it
makes false and reports honest test counts. CI keeps `pnpm audit/test/typecheck/
check/build`, adds `cf build` + `cf deploy --dry-run` and the workerd memory test.

1. **PR 1 — Worker runtime baseline.** `cloudflare.config.ts` (bindings:
   HYPERDRIVE, STORAGE staging/prod, exports RepoStore, rate-limit bindings,
   secrets/text, observability, global_fetch_strictly_public); add
   `@cloudflare/vite-plugin` first; remove Nitro/vercel preset, `vercel.json`,
   `@vercel/functions`, Sentry package/config/CSP origin, VERCEL_* branches;
   custom `src/server.ts` entries; switch DB to `pg`/`drizzle-orm/node-postgres` per
   request with Hyperdrive; Better Auth IP resolver CF-Connecting-IP, new secret,
   binding rate limiter; structured logs only. **Verify:** typecheck/check/unit tests
   updated/pass; `cf build`/`cf deploy --dry-run`; preview in workerd for home,
   signup/login/verify (Resend mocked/local), API/GraphQL, CSP headers, no Sentry/
   Vercel/S3 strings in bundle; `vitest.config.ts` stays separate.
2. **PR 2 — R2 binding store + RepoStore DO refs.** Implement `git-fs-s3/r2` binding
   store and DO `RefStore`; DO SQLite refs/HEAD/packs/publish fence + alarms; remove
   mutable ref caches and `git-repo-lock` git leases; convert capacity locks to
   `pg` transactions; update `git-http.ts`, `git-auth.ts`, `branch-protection.ts`,
   wiki/gist paths, repo init/fork/rename/delete, `git-write/git-objects` to DO RPC;
   add stale-writer/CAS/concurrent-publish tests, wiki URL tests, gist refs tests.
   **Verify:** unit/integration + race tests; `smoke:git` and `gh` smoke with real
   git/gh against preview using R2 local binding; clone existing/import fixture repo,
   wiki clone/push URLs, branch protection rejection, post-push bookkeeping rows.
3. **PR 3 — Streaming smart HTTP + limits.** Replace receive-pack body buffer with R2
   multipart streaming/indexer; stream upload-pack single-pack and incremental packs;
   remove whole-pack copies and `git.packObjects`/import full-memory paths; enforce
   MAX_PUSH_BODY 32 MiB, MAX_REPO_BYTES 100 MiB, MAX_OBJECTS 20,000, MAX_OBJECT_BYTES
   32 MiB, cache 16+4 MiB; lower Worker CPU limit 30 s; clear git-protocol errors and
   UI limits. **Verify:** workerd memory benchmark test in CI (assert streaming delta
   and limits), `pnpm test`/typecheck/build; real git clone/push/fetch small repo and
   over-limit push shows remote message; large-repo clone streams; R2 multipart
   abort/cleanup; memory/CPU logs within 128 MB/30 s; Unit tests for limit boundary
   messages and UI.
4. **PR 4 — Webhooks + release multipart uploads + CSP.** `fetch` transport with
   redirect manual/global_fetch_strictly_public/timeouts/size cap; `waitUntil` from
   cloudflare:workers; DO alarm retry only if needed; Worker R2 multipart release
   upload endpoints + DB state; remove presign/S3 code/deps; CSP to `'self'`; update
   tests/docs. **Verify:** webhook tests (redirect not followed, private-IP
   rejection, size/timeout, signature); real Playwright browser multipart upload
   >3 MB and large asset download/bytes; CSP tests; no `aws4fetch`/S3 keys in Worker.
5. **PR 5 — Staging + one-shot import + docs.** Deploy to
   `pushstack.<account>.workers.dev` with `pushstack-staging` bucket + staging Neon
   branch/Hyperdrive; run one-shot import tool on staging copy or dry-run against
   bucket; run full `pnpm test`, `smoke:git`, Playwright e2e, real `gh`/`git`, browser
   upload, webhooks, cost/log checks; update AGENTS.md/docs (`deployment.md`,
   `git-storage.md`, `performance.md`, `security.md`, `testing.md`, `index.md`,
   library guides, README/.env.example). **Verify:** staging smoke sheet, memory
   probes on deployed Worker (confirm 128 MB OOM boundaries), no extra billing, all
   docs tests pass; rehearsal on a separate hostname before production cutover.
6. **PR 6 — Production cutover.** Pre-cutover: record R2 inventory, Neon branch
   snapshot (read-only check), DNS CNAME backup, import existing owner repos (or clean
   start decision), clear old webhook/session state, ensure new secrets set, rehearse
   on separate hostname. Attach custom domain `git.nandan.fyi` (Worker custom domain
   replaces Vercel CNAME; Cloudflare manages record changes—capture old target first);
   verify full production smoke (login/signup/reset, real git clone/push/wiki/gist,
   `gh` REST/GraphQL, webhooks, release browser upload/download, CSP/headers/robots,
   limits/rate limits, Workers logs/DO state). **Rollback:** detach the Worker custom
   domain and restore the backed-up Vercel CNAME; old Vercel project/deployment stays
   alive for the bake period. Because refs live in DO and the new auth secret is
   generated, writes/accounts created on the Worker are not visible to the old app;
   rollback restores the pre-cutover state (acceptable given no real production
   data). Keep Vercel project/domain backup until bake completes; then remove Vercel
   project/old artifacts and update final docs.

## 8. Open questions for approval

1. **Existing repos:** approve one-shot DO-ref import of owner repos in `pushstack`
   (recommended) vs clean start; do any existing repos exceed 100 MiB packed or
   20,000 objects (if yes, raise cap or reject/keep separately)?
2. **Limits:** approve MAX_PUSH_BODY 32 MiB, MAX_REPO_BYTES 100 MiB,
   MAX_OBJECTS_PER_REPO 20,000, MAX_OBJECT_BYTES/MAX_RAW_BYTES 32 MiB, cache 16+4 MiB.
3. **Rate limiting:** Workers binding is per-location/approximate and limited to
   10/60 s periods; it cannot provide exact hourly GitHub counters/resets. Approve
   mapping quotas to 60 s binding limits with approximate `X-RateLimit-*`/`/rate_limit`
   values (recommended), or require exact DB counters in addition?
4. **Staging prerequisites:** owner to create the separate Neon branch and staging
   Hyperdrive config (id) via console; staging `RESEND_API_KEY` behavior (reuse
   staging/log emails, no production sends).
5. **Release upload API shape:** approve replacing presigned S3 URL in
   `repos/create-release-asset-upload` with same-origin Worker multipart endpoints
   (browser chunked; API single-request streamed within zone body limit). Max asset
   remains 2 GiB.
6. **Webhook SSRF:** accept no socket pinning; rely on `global_fetch_strictly_public`
   + edge private-IP block + DNS validation + `redirect: "manual"` (documented
   limitation).
7. **Observability:** confirm Sentry removal is final (structured logs + Workers Logs
   only; no error grouping/alerts).