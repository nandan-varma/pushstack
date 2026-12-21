---
title: "Git storage"
description: "Git objects in Cloudflare R2 and refs in SQLite Durable Objects."
---

Serverless Worker isolates have no persistent disk and cannot bundle a native
`git` binary, so the git object model runs in JS (isomorphic-git) against an `fs`
backed by the `env.STORAGE` R2 binding (`git-fs-s3`). There is no `/tmp` working
copy and no hydrate step: immutable objects and packs hit R2 through the binding.
Each repository shares one SQLite Durable Object, `RepoStore` (`repo-store.ts`),
with its wiki. Gists have separate instances. All ref and HEAD reads and writes
use RepoStore RPC. `pnpm dev` uses on-disk object storage; tests can use
an in-memory store. The production Worker uses `env.STORAGE`.

## Keys and names

A repository's Git objects live at `repos/{ownerKey}/{repoName}/git/…`.
`apps/web/src/server/git-storage-naming.ts` is the **only** place that builds
these keys. Every segment is checked against `STORAGE_NAME_RE` and throws
instead of building a key: a segment becomes a gitFs path, which normalizes
`..` before mapping onto a key, so an unchecked one would reach another
repository's prefix (see [security.md](/docs/internals/security)).

A wiki is a second bare repository, `repos/{ownerKey}/{repoName}/wiki/git`,
beside `git/` and `releases/`, on branch `master`. Rename, transfer and delete
carry the whole `wiki/` directory with the repository; a **fork does not** copy
it (GitHub's rule), so a fork starts with no wiki bytes at all. A repository
name may not end in `.wiki`, so `/{repo}.wiki.git` can never be ambiguous.

Release assets sit beside the git data, keyed by immutable asset ID. The Worker
accepts same-origin 8 MiB parts and writes them through the R2 binding and exposes an asset only after
the completed object's size matches the declared size. Listing or starting
uploads for a release aborts its unfinished uploads after one hour and removes
their pending rows. R2's incomplete-upload lifecycle covers uploads whose rows
are no longer reachable.

A fork's git prefix is a streamed copy of its parent's objects through the R2
binding (capped by `MAX_FORK_COPY_BYTES`; a larger parent is refused with `422`),
and the fork's RepoStore gets a copy of the parent's ref/HEAD snapshot.
Nothing is shared afterwards, and release assets are not copied. The fork's row
is inserted only after the copy and HEAD exist, so a row always names complete
storage; a failed or killed copy leaves a prefix that the next fork or create
under that name clears.

## The storage stack

Network-outward to gitdir-facing: R2 binding store → `createRetryStore` →
`perfR2` → `createCachedStore` → `createGitFs`. `repoFor(ownerKey, repoName)`
adds the RepoStore ref view and a packed-object adapter. The adapter uses `.idx`
files and byte ranges to present packed objects as loose files to isomorphic-git,
so its filesystem view never loads a whole pack. Pack maintenance uses `rawFs(repo)`.

- **Retry** sits directly above the network so the cache can never store a
  transient failure, and coalesced callers share one retried attempt.
  `git-fs.ts` owns the app's single instance; never build a second.
- **Cache** is a bounded in-process LRU of immutable object bytes (default
  16 MiB raw, 4 MiB parsed results), with coalescing. Absence is never cached:
  any isolate may write the key next. Mutable refs/HEAD live in
  RepoStore, and object listings are not cached (see
  [performance.md](/docs/internals/performance#caching-tiers-front-to-back)).
- **GitFs** registers each gitdir with `absentFiles: ["packed-refs",
  "shallow"]` — nothing here writes either, so isomorphic-git's per-command
  stat and ref probes cost zero R2 calls, even on a cold instance. It also
  answers "no loose objects" from one bounded LIST, because a fully packed
  repo would otherwise pay one guaranteed 404 per commit in a walk.

**Never write a loose object.** Everything goes through `withPackedWrites`, one
pack per operation flushed before the ref moves. A warm instance caches the
loose-object answer and is never told another instance wrote one, so the answer
stays correct only if no writer ever creates a loose object.

## Writes and publication

Writes build objects and move refs directly. Objects always land before a ref
names them, so a killed function at worst leaves unreachable objects for the
next repack.

Smart HTTP pushes acquire a kind-specific lease with `beginPublish` and publish
refs with `commitPublish`, which checks the lease token, snapshot generation and
expected ref values. `withRepositoryLock` (`git-repo-lock.ts`) takes the wildcard
lease (`*`) for web writes and lifecycle operations. It excludes other wildcard
leases and pushes to either the repository or its wiki while held. The wrapper
releases the lease in `finally` via `abortPublish`; the RepoStore alarm clears
expired holders. The lock is not reentrant.

Storage keys and RepoStore names derive from the owner and repository name.
A rename holds the source lock while it moves the R2 objects and RepoStore
state and updates the row. A transfer locks both names. If the row update
fails, the operation moves storage back.

Deleting a repository deletes the row first, then the prefix under the lock; `createRepository` inserts its row first and clears the prefix
before `initBareRepo`, so leftovers cannot leak into a new repository of the
same name.

## Repacks

`repackRepository` consolidates only at `REPACK_PACK_COUNT_THRESHOLD` and
above: it is O(total objects), so doing it on every push would make push
latency grow with repository size forever. A complete reachability walk
determines which objects to keep. Repack streams their entries into a replacement
pack and writes its index before deleting old packs. Automatic repacks are
best-effort; the owner's explicit repack action reports failures.

Repack keeps only objects reachable from a branch, a tag or a pull head, so a
pack holding objects no ref names yet (REST git-database writes) carries a
`.keep` for a day: the pack is left alone and does not count towards the
threshold until it expires.

Branch and tag lists read the ref directory once and then only the requested
page's tips, so thousands of refs cost a listing plus one page of reads.

## Pull request heads

A pull request whose head is in a fork is pinned in the base repository as
`refs/pull/<n>/head`, so the base can diff and merge it. Repacks use those refs
as roots, or a consolidation would drop the PR's commits. `info/refs` never
advertises them; the single-pack fast path is skipped while any pull head or
`.keep` exists, and a delta is reused only when its base is among the wanted
objects. `deletePullHead` removes the ref and repacks at once, so no pack
outlives the delete holding an object only that head named. Pushes cannot write
the namespace: `isSafeFullRefName` accepts only `refs/heads/` and `refs/tags/`.

A fork syncs through `importCommit` (`copyMissingObjects` with the
`MAX_IMPORT_OBJECTS`/`MAX_IMPORT_BYTES` caps: up to 20,000 missing objects
and 100 MiB of their uncompressed contents, otherwise `422`), which walks
from the wanted commit and stops at every object the destination already has,
sizing packed objects before inflation and streaming a pack of missing objects
to the destination. The caller holds the destination's lock across the
copy **and** the ref move so a concurrent repack cannot drop the copied objects.

## Smart HTTP (`git-http.ts`, `git-fs-s3/http`)

`serveGitRequest` parses the clone URL, authenticates, and reports timings.
Upload-pack caps negotiation bytes at 8 MiB before and after HTTP decompression.
A qualifying single-pack clone streams the stored pack; other clones and fetches
stream a pack built from stored entries.

Receive-pack reads a bounded ref-command prefix and streams the remaining pack
into R2 multipart storage while hashing and indexing it. The pack is capped at
32 MiB on input (after any HTTP decompression) and 256 MiB inflated, with a
32 MiB per-object cap. A push may leave at most 100 MiB of packed data and
20,000 objects in the repository. Over-limit pushes refuse every ref update
and report the reason through git's `remote: error: …` output. Valid pushes
verify the incoming graph before publishing refs; repacking is best-effort.

Both services advertise `side-band-64k`; pack responses are framed when the
client negotiates side-band.

Every client `refName` is validated with `isSafeFullRefName` **before** the
isomorphic-git call, because `resolveRef`/`deleteRef` validate nothing and
resolve straight through `fs`, so a `../`-laden name would reach another
repository. The same validator, in its bare-name variant, guards every branch
name taken from the API and the web UI.

**RepoStore's pack manifest is the pack listing readers use.** `createRefGitFs`
adds a pack when its `.idx` is written (as in git, the `.pack` is stored
first) and drops it when either file is unlinked, so every pack write and
delete goes through the repository's fs, never straight to the bucket. Only
repack lists `objects/pack/` in R2.

A lock-free clone can read the pack list just before a concurrent repack
deletes a pack, so a missing object is retried once, against a fresh list,
before being called missing. That is sound only because the new pack is
always written before the old ones are removed.

## Tuning

```bash
GIT_CACHE_MAX_SIZE=16777216        # default 16 MiB; parsed results get a separate 4 MiB
GIT_CACHE_TTL=3600                 # default 1h for cached object data
```
