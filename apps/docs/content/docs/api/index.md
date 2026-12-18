---
title: "REST API compatibility"
description: "The GitHub-compatible REST API at /api/v3: auth, pagination, the endpoint matrix and differences from GitHub."
---

PushStack serves a GitHub-compatible REST API, so scripts, Octokit and
`gh`-style tools can work against it by changing the base URL. It mirrors
GitHub Enterprise's layout.

- **Base URL**: `https://git.nandan.fyi/api/v3`
- **Code**: `apps/web/src/routes/api/v3.$.ts` (the single route) → `apps/web/src/server/api/index.ts`
  (dispatcher and route table) → one module per resource in `apps/web/src/server/api/`.
  Handlers call the same plain server modules the server functions use
  (`repository-lookup.ts`, `repo-access.ts`, `git-read.ts`,
  `repository-create.ts`), never the `createServerFn`s.

To add an endpoint: write a handler `(ctx: ApiContext) => Promise<Response>` in
the resource's module, add the operation's route and schemas to
`packages/api-contract` and its handler to the map in `index.ts`, add a behavior
test in `apps/web/src/server/__tests__/api.test.ts`, write its note in
`packages/api-contract/src/compat.ts` and regenerate the matrix below with
`pnpm --filter @pushstack/api-contract docs:matrix` (the package's test fails
while the matrix and the contract disagree).

## Authentication

Personal access tokens (`pst_…`, created in Settings) in the `Authorization`
header, exactly as on GitHub:

```
Authorization: token pst_…
Authorization: Bearer pst_…
```

- Anonymous requests may read public repositories.
- A malformed, unknown or expired token is `401 Bad credentials` on **every**
  route, even where an anonymous request would succeed.
- A private repository the caller can't read answers `404 Not Found`, never
  403, so it doesn't reveal that it exists.
- A token missing a needed scope gets `403 Resource not accessible by personal
  access token` (writes need `repo:write`).
- Session cookies and `Basic` credentials are not accepted here.
- A `repo:write` token's responses carry `X-OAuth-Scopes: read:org, repo`
  (GitHub's classic scopes; see [GraphQL API and gh](/docs/api/graphql)).

## Responses and errors

JSON in snake_case, timestamps ISO-8601 UTC (`2026-10-19T12:00:00Z`). Every
response carries `Content-Type: application/json; charset=utf-8` and
`X-GitHub-Media-Type: github.v3; format=json`.
Every response (errors included) carries `X-GitHub-Request-Id`, the same id
that tags the request in Workers Logs.

Repository objects include `open_issues_count`: the number of open issues and
open pull requests combined, as on GitHub. Closed and merged threads are excluded.

Errors follow GitHub's body:

```json
{ "message": "Not Found", "documentation_url": "https://docs.github.com/rest", "status": "404" }
```

Validation failures are `422` with `errors: [{ resource, field, code }]`
(`missing_field`, `invalid`, `custom` with a `message`). A request body that
isn't a JSON object is `400 Problems parsing JSON`; a body over 1 MiB is `413`.

## Rate limits

As on GitHub, every response (errors included) carries `X-RateLimit-Limit`,
`X-RateLimit-Remaining`, `X-RateLimit-Reset` (epoch seconds), `X-RateLimit-Used`
and `X-RateLimit-Resource`. Counters are fixed windows (default one hour) shared
by every server instance.

| Caller | Budget (default per hour) |
| --- | --- |
| Authenticated reads, per user (all of a user's tokens share it) | 5000 |
| Anonymous, per client IP | 60 |
| Authenticated mutating calls (`POST`/`PATCH`/`PUT`/`DELETE`), per user | 1000, a separate bucket |

Over the limit the answer is `403` with `Retry-After` and GitHub's body
(`"API rate limit exceeded for user ID …."`, or for the IP address when
anonymous). `GET /rate_limit` returns `{ resources: { core, git, core_write },
rate }` (`limit`, `used`, `remaining`, `reset`) and is never counted. Git over
HTTPS has its own buckets (see the internals security notes) and answers `403`
with a plain-text message. Limits are env knobs (`RATE_LIMIT_*`,
`apps/web/src/server/config.ts`). If the limiter's database is unreachable,
requests are served unmetered. Failed credentials are limited per client IP: after
30 bad tokens in a window, requests from that IP carrying credentials get `403`.

## Pagination

List endpoints take `per_page` (default 30, max 100) and `page` (from 1);
invalid values fall back to the defaults. The `Link` header carries
`rel="prev"`, `"next"`, `"last"` and `"first"` (other query parameters are
kept) and is absent when everything fits on one page. Items deeper than
10,000 are unreachable: such a page is an empty list.

## Compatibility matrix

Generated from `packages/api-contract` (`src/routes.ts` and the notes in `src/compat.ts`); don't edit it by hand.

| Endpoint | GitHub operation | Notes |
| --- | --- | --- |
| `GET /` | [`meta/root`](https://docs.github.com/rest/meta/meta#github-api-root) | URL templates for the served endpoints only; gh reads `X-OAuth-Scopes` here |
| `GET /meta` | [`meta/get`](https://docs.github.com/rest/meta/meta#get-github-meta-information) | `installed_version` is the app's own version from `apps/web/package.json` (PushStack is not a GitHub Enterprise release; gh needs a semver for a non-github.com host to choose its search syntax) |
| `GET /rate_limit` | [`rate-limit/get`](https://docs.github.com/rest/rate-limit/rate-limit#get-rate-limit-status-for-the-authenticated-user) | `resources.core`, `git` and (authenticated) `core_write` and `graphql`; not counted; no `search` |
| `GET /user` | [`users/get-authenticated`](https://docs.github.com/rest/users/users#get-the-authenticated-user) | |
| `GET /user/repos` | [`repos/list-for-authenticated-user`](https://docs.github.com/rest/repos/repos#list-repositories-for-the-authenticated-user) | `visibility`, `affiliation` (`owner`, `collaborator`), `type`, `sort`, `direction`, `since` and `before` (bound the last update) |
| `POST /user/repos` | [`repos/create-for-authenticated-user`](https://docs.github.com/rest/repos/repos#create-a-repository-for-the-authenticated-user) | `name`, `description`, `homepage`, `private`, `auto_init`, `gitignore_template`, `license_template` (templates apply only with `auto_init`, an unknown template is `422`), `has_issues`, `has_projects`, `has_wiki`, `is_template`; other GitHub fields, such as `allow_squash_merge` or `team_id`, are `422` |
| `GET /user/followers` | [`users/list-followers-for-authenticated-user`](https://docs.github.com/rest/users/followers#list-followers-of-the-authenticated-user) | pagination |
| `GET /user/following` | [`users/list-followed-by-authenticated-user`](https://docs.github.com/rest/users/followers#list-the-people-the-authenticated-user-follows) | pagination |
| `GET /user/following/{username}` | [`users/check-person-is-followed-by-authenticated`](https://docs.github.com/rest/users/followers#check-if-a-person-is-followed-by-the-authenticated-user) | `204` or `404` |
| `PUT /user/following/{username}` | [`users/follow`](https://docs.github.com/rest/users/followers#follow-a-user) | needs a `repo:write` token (there is no `user:follow` scope); `204`, idempotent; known difference: following yourself is `422` |
| `DELETE /user/following/{username}` | [`users/unfollow`](https://docs.github.com/rest/users/followers#unfollow-a-user) | needs a `repo:write` token (there is no `user:follow` scope); `204`, idempotent |
| `GET /orgs/{org}` | [`orgs/get`](https://docs.github.com/rest/orgs/orgs#get-an-organization) | GitHub's organization keys, with values PushStack does not track fixed (no company, gists or projects); no avatar image |
| `GET /user/orgs` | [`orgs/list-for-authenticated-user`](https://docs.github.com/rest/orgs/orgs#list-organizations-for-the-authenticated-user) | the organizations the caller is an active member of; pagination |
| `GET /users/{username}/orgs` | [`orgs/list-for-user`](https://docs.github.com/rest/orgs/orgs#list-organizations-for-a-user) | the organizations the user is an active member of; pagination |
| `GET /user/memberships/orgs` | [`orgs/list-memberships-for-authenticated-user`](https://docs.github.com/rest/orgs/members#list-organization-memberships-for-the-authenticated-user) | every organization the caller belongs to, `pending` included; `state` (`active`, `pending`); pagination |
| `GET /user/memberships/orgs/{org}` | [`orgs/get-membership-for-authenticated-user`](https://docs.github.com/rest/orgs/members#get-an-organization-membership-for-the-authenticated-user) | `404` when the caller is not a member |
| `GET /orgs/{org}/members` | [`orgs/list-members`](https://docs.github.com/rest/orgs/members#list-organization-members) | active members only; `filter` and `role` are `422`; pagination |
| `GET /orgs/{org}/members/{username}` | [`orgs/check-membership-for-user`](https://docs.github.com/rest/orgs/members#check-organization-membership-for-a-user) | `204` or `404` |
| `DELETE /orgs/{org}/members/{username}` | [`orgs/remove-member`](https://docs.github.com/rest/orgs/members#remove-organization-member) | needs an organization owner; removes the membership, not a direct repository grant (that user becomes an outside collaborator); `204` |
| `GET /orgs/{org}/memberships/{username}` | [`orgs/get-membership-for-user`](https://docs.github.com/rest/orgs/members#get-organization-membership-for-a-user) | needs an organization owner |
| `PUT /orgs/{org}/memberships/{username}` | [`orgs/set-membership-for-user`](https://docs.github.com/rest/orgs/members#set-organization-membership-for-a-user) | needs an organization owner; `role` is `admin` or `member` (default `member`); invites are not sent, the membership is active at once |
| `DELETE /orgs/{org}/memberships/{username}` | [`orgs/remove-membership-for-user`](https://docs.github.com/rest/orgs/members#remove-organization-membership-for-a-user) | needs an organization owner; `204`, also when there was no membership |
| `GET /orgs/{org}/outside_collaborators` | [`orgs/list-outside-collaborators`](https://docs.github.com/rest/orgs/outside-collaborators#list-outside-collaborators-for-an-organization) | needs an organization owner: users with a direct grant on an organization repository who are not active members; `filter` is `422`; pagination |
| `GET /orgs/{org}/teams` | [`teams/list`](https://docs.github.com/rest/teams/teams#list-teams) | the organization's teams visible to the caller (`secret` teams only to their members); `team_type` is `all` or `organization`; pagination |
| `POST /orgs/{org}/teams` | [`teams/create`](https://docs.github.com/rest/teams/teams#create-a-team) | needs an organization owner; the slug is derived from the name and unique per organization; nesting is bounded by depth and cycles; `maintainers`, `notification_setting`, `permission` and `repo_names` are `422` |
| `GET /orgs/{org}/teams/{team_slug}` | [`teams/get-by-name`](https://docs.github.com/rest/teams/teams#get-a-team-by-name) | `404` for a team the caller cannot see; a `secret` team is visible to its members and organization owners |
| `PATCH /orgs/{org}/teams/{team_slug}` | [`teams/update-in-org`](https://docs.github.com/rest/teams/teams#update-a-team) | needs an organization owner; renaming moves the slug; a parent in another organization or a descendant is `422` |
| `DELETE /orgs/{org}/teams/{team_slug}` | [`teams/delete-in-org`](https://docs.github.com/rest/teams/teams#delete-a-team) | needs an organization owner; child teams are re-parented to this team's parent; `204` |
| `GET /orgs/{org}/teams/{team_slug}/teams` | [`teams/list-child-in-org`](https://docs.github.com/rest/teams/teams#list-child-teams) | immediate children; pagination |
| `GET /orgs/{org}/teams/{team_slug}/members` | [`teams/list-members-in-org`](https://docs.github.com/rest/teams/members#list-team-members) | `role` (`all`, `member`, `maintainer`); pagination |
| `GET /orgs/{org}/teams/{team_slug}/memberships/{username}` | [`teams/get-membership-for-user-in-org`](https://docs.github.com/rest/teams/members#get-team-membership-for-a-user) | `404` when the user is not a member; a user who is not a member never sees it |
| `PUT /orgs/{org}/teams/{team_slug}/memberships/{username}` | [`teams/add-or-update-membership-for-user-in-org`](https://docs.github.com/rest/teams/members#add-or-update-team-membership-for-a-user) | needs an organization owner or a team maintainer; `role` is `member` or `maintainer` (default `member`); the user must be an active organization member |
| `DELETE /orgs/{org}/teams/{team_slug}/memberships/{username}` | [`teams/remove-membership-for-user-in-org`](https://docs.github.com/rest/teams/members#remove-team-membership-for-a-user) | needs an organization owner or a team maintainer; `204`, also when there was no membership |
| `GET /orgs/{org}/teams/{team_slug}/repos` | [`teams/list-repos-in-org`](https://docs.github.com/rest/teams/teams#list-team-repositories) | repositories the caller can read; pagination |
| `GET /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}` | [`teams/check-permissions-for-repo-in-org`](https://docs.github.com/rest/teams/teams#check-team-permissions-for-a-repository) | the repository with the team's `role_name` and `permissions` |
| `PUT /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}` | [`teams/add-or-update-repo-permissions-in-org`](https://docs.github.com/rest/teams/teams#add-or-update-team-repository-permissions) | needs an organization owner or a team maintainer; `permission` is `pull`, `triage`, `push`, `maintain` or `admin` (default `push`); `204` |
| `DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}` | [`teams/remove-repo-in-org`](https://docs.github.com/rest/teams/teams#remove-a-repository-from-a-team) | needs an organization owner or a team maintainer; `204`, also when the team had no grant |
| `GET /user/subscriptions` | [`activity/list-watched-repos-for-authenticated-user`](https://docs.github.com/rest/activity/watching#list-repositories-watched-by-the-authenticated-user) | repositories you watch (not ignore) and can still read; pagination |
| `GET /user/gpg_keys` | [`users/list-gpg-keys-for-authenticated-user`](https://docs.github.com/rest/users/gpg-keys#list-gpg-keys-for-the-authenticated-user) | only the caller's public keys; `public_key` is the base64 key packet and `raw_key` the armor |
| `POST /user/gpg_keys` | [`users/create-gpg-key-for-authenticated-user`](https://docs.github.com/rest/users/gpg-keys#create-a-gpg-key-for-the-authenticated-user) | needs a `repo:write` token (there is no `write:gpg_key` scope); `armored_public_key` only; private keys and keys that cannot sign are `422` |
| `GET /user/gpg_keys/{gpg_key_id}` | [`users/get-gpg-key-for-authenticated-user`](https://docs.github.com/rest/users/gpg-keys#get-a-gpg-key-for-the-authenticated-user) | `404` for another user's key |
| `DELETE /user/gpg_keys/{gpg_key_id}` | [`users/delete-gpg-key-for-authenticated-user`](https://docs.github.com/rest/users/gpg-keys#delete-a-gpg-key-for-the-authenticated-user) | needs a `repo:write` token; `204`; `404` for another user's key |
| `GET /user/keys` | [`users/list-public-ssh-keys-for-authenticated-user`](https://docs.github.com/rest/users/keys#list-public-ssh-keys-for-the-authenticated-user) | always `[]`: there is no SSH git access, so no authentication keys |
| `GET /users/{username}/keys` | [`users/list-public-keys-for-user`](https://docs.github.com/rest/users/keys#list-public-keys-for-a-user) | always `[]` for an existing user: there is no SSH git access, so no authentication keys |
| `GET /user/ssh_signing_keys` | [`users/list-ssh-signing-keys-for-authenticated-user`](https://docs.github.com/rest/users/ssh-signing-keys#list-ssh-signing-keys-for-the-authenticated-user) | only the caller's keys; `ssh-ed25519`, `ssh-rsa` and ECDSA keys |
| `POST /user/ssh_signing_keys` | [`users/create-ssh-signing-key-for-authenticated-user`](https://docs.github.com/rest/users/ssh-signing-keys#create-a-ssh-signing-key-for-the-authenticated-user) | needs a `repo:write` token (there is no `write:ssh_signing_key` scope); `key` and `title` (default `Signing key`); anything but a public key line is `422` |
| `GET /user/ssh_signing_keys/{ssh_signing_key_id}` | [`users/get-ssh-signing-key-for-authenticated-user`](https://docs.github.com/rest/users/ssh-signing-keys#get-a-ssh-signing-key-for-the-authenticated-user) | `404` for another user's key |
| `DELETE /user/ssh_signing_keys/{ssh_signing_key_id}` | [`users/delete-ssh-signing-key-for-authenticated-user`](https://docs.github.com/rest/users/ssh-signing-keys#delete-a-ssh-signing-key-for-the-authenticated-user) | needs a `repo:write` token; `204`; `404` for another user's key |
| `GET /user/{account_id}` | [`users/get-by-id`](https://docs.github.com/rest/users/users#get-a-user-using-their-id) | public profile by integer id; `404` for an unknown or malformed id |
| `GET /users/{username}` | [`users/get-by-username`](https://docs.github.com/rest/users/users#get-a-user) | |
| `GET /users/{username}/repos` | [`repos/list-for-user`](https://docs.github.com/rest/repos/repos#list-repositories-for-a-user) | public repositories only; `type` (`owner` by default, `member`, `all`), `sort`, `direction` |
| `GET /orgs/{org}/repos` | [`repos/list-for-org`](https://docs.github.com/rest/repos/repos#list-organization-repositories) | `type`, `sort` (`created`, `updated`, `pushed`, `full_name`) and `direction`; a non-member sees the public repositories; pagination |
| `POST /orgs/{org}/repos` | [`repos/create-in-org`](https://docs.github.com/rest/repos/repos#create-an-organization-repository) | needs an active member (a non-member gets `404`); `403` when members may not create repositories; `team_id` names a team the caller belongs to; the same body and `422`s as `repos/create-for-authenticated-user` |
| `GET /search/repositories` | [`search/repos`](https://docs.github.com/rest/search/search#search-repositories) | words match the name or description; `user:` (one), `is:public`/`is:private`, `topic:` (repeats AND); `org:` and other qualifiers are `422`; `sort` is only `updated` (no best-match ranking: newest first); only repositories the caller can read; the first 100 per page, pages past 10,000 items are empty |
| `GET /search/issues` | [`search/issues-and-pull-requests`](https://docs.github.com/rest/search/search#search-issues-and-pull-requests) | GitHub's issue and pull request syntax over every repository the caller can read (or public ones, anonymously); `repo:` and `user:` (one each), `is:`, `type:`, `state:`, `author:`, `label:`, `assignee:`, `mentions:`, `review-requested:`, `reviewed-by:`, `milestone:`, `no:`, `draft:`; any other qualifier, a negated one or an unquoted `scheme:` is `422`; `advanced_search` and `search_type` (GitHub's advanced and semantic search) are `422`; `sort` is `created`, `updated` or `comments`; pages past 10,000 items are empty |
| `GET /users/{username}/followers` | [`users/list-followers-for-user`](https://docs.github.com/rest/users/followers#list-followers-of-a-user) | pagination |
| `GET /users/{username}/following` | [`users/list-following-for-user`](https://docs.github.com/rest/users/followers#list-the-people-a-user-follows) | pagination |
| `GET /users/{username}/following/{target_user}` | [`users/check-following-for-user`](https://docs.github.com/rest/users/followers#check-if-a-user-follows-another-user) | `204` or `404` |
| `GET /users/{username}/subscriptions` | [`activity/list-repos-watched-by-user`](https://docs.github.com/rest/activity/watching#list-repositories-watched-by-a-user) | only repositories both the user and the caller can read; pagination |
| `GET /notifications` | [`activity/list-notifications-for-authenticated-user`](https://docs.github.com/rest/activity/notifications#list-notifications-for-the-authenticated-user) | any token; unread unless `all=true`; `participating`, `since`, `before`, `per_page` (up to 50); threads in repositories you can no longer read are hidden |
| `PUT /notifications` | [`activity/mark-notifications-as-read`](https://docs.github.com/rest/activity/notifications#mark-notifications-as-read) | marks threads updated at or before `last_read_at` (default now) read and answers `205`; `read` is accepted only as `true` |
| `GET /notifications/threads/{thread_id}/subscription` | [`activity/get-thread-subscription-for-authenticated-user`](https://docs.github.com/rest/activity/notifications#get-a-thread-subscription-for-the-authenticated-user) | `reason` is always `null` |
| `PUT /notifications/threads/{thread_id}/subscription` | [`activity/set-thread-subscription`](https://docs.github.com/rest/activity/notifications#set-a-thread-subscription) | `ignored: true` mutes the thread |
| `DELETE /notifications/threads/{thread_id}/subscription` | [`activity/delete-thread-subscription`](https://docs.github.com/rest/activity/notifications#delete-a-thread-subscription) | unsubscribes until you are involved again |
| `GET /notifications/threads/{thread_id}` | [`activity/get-thread`](https://docs.github.com/rest/activity/notifications#get-a-thread) | |
| `PATCH /notifications/threads/{thread_id}` | [`activity/mark-thread-as-read`](https://docs.github.com/rest/activity/notifications#mark-a-thread-as-read) | `205` |
| `DELETE /notifications/threads/{thread_id}` | [`activity/mark-thread-as-done`](https://docs.github.com/rest/activity/notifications#mark-a-thread-as-done) | `204`: the thread leaves the inbox until new activity |
| `GET /repos/{owner}/{repo}` | [`repos/get`](https://docs.github.com/rest/repos/repos#get-a-repository) | |
| `PATCH /repos/{owner}/{repo}` | [`repos/update`](https://docs.github.com/rest/repos/repos#update-a-repository) | owner or admin collaborator (`403` otherwise); `name`, `description`, `homepage`, `private`, `visibility`, `has_issues`, `has_projects`, `has_wiki`, `is_template`, `default_branch`, `archived`, `allow_merge_commit`, `allow_squash_merge`, `allow_rebase_merge` (the merge methods pull requests may use; all on by default, and at least one must stay on, else `422`); other GitHub fields, such as `allow_auto_merge`, are `422`. Renaming moves the storage; unarchiving is the only change an archived repository accepts |
| `DELETE /repos/{owner}/{repo}` | [`repos/delete`](https://docs.github.com/rest/repos/repos#delete-a-repository) | owner only (`403` otherwise); `204` |
| `GET /repos/{owner}/{repo}/topics` | [`repos/get-all-topics`](https://docs.github.com/rest/repos/repos#get-all-repository-topics) | paginated |
| `PUT /repos/{owner}/{repo}/topics` | [`repos/replace-all-topics`](https://docs.github.com/rest/repos/repos#replace-all-repository-topics) | `names` (at most 20, lowercase letters, digits and hyphens, at most 50 characters each; invalid is `422`) |
| `POST /repos/{owner}/{repo}/transfer` | [`repos/transfer`](https://docs.github.com/rest/repos/repos#transfer-a-repository) | `new_owner` must be a user; the transfer is immediate (no pending invitation) and answers `202`; `new_name` renames; `team_ids` is `422` (there are no teams); the old URL does not redirect |
| `POST /repos/{template_owner}/{template_repo}/generate` | [`repos/create-using-template`](https://docs.github.com/rest/repos/repos#create-a-repository-using-a-template) | the template must be readable and `is_template`; copies the template's default branch as one `Initial commit` (files only: no history, symlinks, submodules or file modes); `owner` must be the caller (no organizations); `include_all_branches` must be `false` (`true` is `422`); issues, labels, topics and settings are not copied |
| `GET /repos/{owner}/{repo}/forks` | [`repos/list-forks`](https://docs.github.com/rest/repos/forks#list-forks) | only the forks the caller can read (a private fork is not listed to someone who cannot read it; a private parent is `404` to them); `sort` `newest` (default), `oldest`, `stargazers` or `watchers` (stars); pagination |
| `POST /repos/{owner}/{repo}/forks` | [`repos/create-fork`](https://docs.github.com/rest/repos/forks#create-a-fork) | `202` with the fork (`fork`, `parent` and `source`); the fork is a copy of the parent's git data, so it carries every branch and tag (`default_branch_only` is ignored) and the parent's visibility, description and default branch, but not its issues, labels, topics, settings, releases or stars; `organization` must be the caller (no organizations); forking a repository you already forked under that name answers that fork; another repository of that name is `422`; a parent over 100 MiB of git data is `422`; forks per user are rate limited (`403` when exceeded); an archived parent can be forked |
| `POST /repos/{owner}/{repo}/merge-upstream` | [`repos/merge-upstream`](https://docs.github.com/rest/repos/branches#sync-a-fork-branch-with-the-upstream-repository) | `repo:write` token and write access to the fork; `branch` is a branch of the fork, synced with the parent's branch of the same name: `fast-forward` when only the parent moved, `merge` (a merge commit by the caller) when both did, `none` when already up to date; a conflict is `409`, a repository that is not a fork or a parent without the branch is `422`, a missing fork branch `404`; the parent must be readable by the caller; a sync over the per-request copy caps is `422` |
| `GET /gists` | [`gists/list`](https://docs.github.com/rest/gists/gists#list-gists-for-the-authenticated-user) | the caller's public and secret gists, newest update first; `since`; pagination |
| `GET /gists/public` | [`gists/list-public`](https://docs.github.com/rest/gists/gists#list-public-gists) | public gists only, newest update first; `since`; pagination |
| `GET /gists/starred` | [`gists/list-starred`](https://docs.github.com/rest/gists/gists#list-starred-gists) | gists the caller starred (secret ones included when starred); `since`; pagination |
| `GET /users/{username}/gists` | [`gists/list-for-user`](https://docs.github.com/rest/gists/gists#list-gists-for-a-user) | a user's public gists only; `404` for an unknown user; `since`; pagination |
| `POST /gists` | [`gists/create`](https://docs.github.com/rest/gists/gists#create-a-gist) | needs a `gist` token; `files` (1–300, content inline), `description`, `public` (default `false`, as gh); `201` with `Location`; `422` at 1,000 gists or an unsafe path |
| `GET /gists/{gist_id}` | [`gists/get`](https://docs.github.com/rest/gists/gists#get-a-gist) | anyone holding the id reads it: secret means unlisted, not private |
| `GET /gists/{gist_id}/star` | [`gists/check-is-starred`](https://docs.github.com/rest/gists/gists#check-if-a-gist-is-starred) | needs authentication; `204` when starred, `404` when not |
| `PUT /gists/{gist_id}/star` | [`gists/star`](https://docs.github.com/rest/gists/gists#star-a-gist) | needs a `gist` token; `204`, idempotent |
| `DELETE /gists/{gist_id}/star` | [`gists/unstar`](https://docs.github.com/rest/gists/gists#unstar-a-gist) | needs a `gist` token; `204`, idempotent |
| `GET /gists/{gist_id}/forks` | [`gists/list-forks`](https://docs.github.com/rest/gists/gists#list-gist-forks) | the gists forked from this one, newest update first; pagination |
| `POST /gists/{gist_id}/forks` | [`gists/fork`](https://docs.github.com/rest/gists/gists#fork-a-gist) | needs a `gist` token; `201` with the fork, whose files and visibility are the parent's; `422` at 1,000 gists or when the parent is over the fork copy cap |
| `GET /gists/{gist_id}/commits` | [`gists/list-commits`](https://docs.github.com/rest/gists/gists#list-gist-commits) | newest first; `version` is the commit sha and `change_status` its lines against the first parent; pagination |
| `GET /gists/{gist_id}/comments` | [`gists/list-comments`](https://docs.github.com/rest/gists/comments#list-gist-comments) | oldest first; pagination |
| `POST /gists/{gist_id}/comments` | [`gists/create-comment`](https://docs.github.com/rest/gists/comments#create-a-gist-comment) | needs a `gist` token; `body` (at most 65,535 characters, else `422`); `201` with `Location` |
| `GET /gists/{gist_id}/comments/{comment_id}` | [`gists/get-comment`](https://docs.github.com/rest/gists/comments#get-a-gist-comment) | `404` for another gist's comment |
| `PATCH /gists/{gist_id}/comments/{comment_id}` | [`gists/update-comment`](https://docs.github.com/rest/gists/comments#update-a-gist-comment) | the comment's author only (`404` otherwise); `body` (at most 65,535 characters) |
| `DELETE /gists/{gist_id}/comments/{comment_id}` | [`gists/delete-comment`](https://docs.github.com/rest/gists/comments#delete-a-gist-comment) | the comment's author only (`404` otherwise); `204` |
| `GET /gists/{gist_id}/{sha}` | [`gists/get-revision`](https://docs.github.com/rest/gists/gists#get-a-gist-revision) | the gist's files at a commit sha; an unknown or malformed revision is `404` |
| `PATCH /gists/{gist_id}` | [`gists/update`](https://docs.github.com/rest/gists/gists#update-a-gist) | `PATCH` (and `POST`, as gh sends it); the owner and a `gist` token only (`404` otherwise); file keys are current names: `content` replaces, `filename` renames (keeping content when omitted), a null entry or an object with neither deletes; one commit per change |
| `DELETE /gists/{gist_id}` | [`gists/delete`](https://docs.github.com/rest/gists/gists#delete-a-gist) | the owner and a `gist` token only (`404` otherwise); `204`; the git storage is removed |
| `GET /repos/{owner}/{repo}/subscribers` | [`activity/list-watchers-for-repo`](https://docs.github.com/rest/activity/watching#list-watchers) | people watching (not ignoring) who can still read the repository; pagination |
| `GET /repos/{owner}/{repo}/subscription` | [`activity/get-repo-subscription`](https://docs.github.com/rest/activity/watching#get-a-repository-subscription) | `404` when you are not subscribed; `reason` is always `null` |
| `PUT /repos/{owner}/{repo}/subscription` | [`activity/set-repo-subscription`](https://docs.github.com/rest/activity/watching#set-a-repository-subscription) | `repo:write` token; `ignored: true` ignores the repository, otherwise you watch all activity; `subscribed: false` without `ignored` removes the subscription |
| `DELETE /repos/{owner}/{repo}/subscription` | [`activity/delete-repo-subscription`](https://docs.github.com/rest/activity/watching#delete-a-repository-subscription) | `repo:write` token; back to participating-only notifications |
| `GET /repos/{owner}/{repo}/notifications` | [`activity/list-repo-notifications-for-authenticated-user`](https://docs.github.com/rest/activity/notifications#list-repository-notifications-for-the-authenticated-user) | as `GET /notifications`, for one repository |
| `PUT /repos/{owner}/{repo}/notifications` | [`activity/mark-repo-notifications-as-read`](https://docs.github.com/rest/activity/notifications#mark-repository-notifications-as-read) | as `PUT /notifications`, for one repository |
| `GET /repos/{owner}/{repo}/branches` | [`repos/list-branches`](https://docs.github.com/rest/branches/branches#list-branches) | sorted by name; the `protected` filter is `422`; each branch's `protected` is the rule that matches its name |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection` | [`repos/get-branch-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | read access; classic rules only, and `404 Branch not protected` when no rule matches; `required_signatures`, `required_linear_history`, `block_creations`, `required_conversation_resolution`, `lock_branch` and `allow_fork_syncing` are always disabled, and `dismissal_restrictions`/`bypass_pull_request_allowances` are always empty |
| `PUT /repos/{owner}/{repo}/branches/{branch}/protection` | [`repos/update-branch-protection`](https://docs.github.com/rest/branches/branch-protection#update-branch-protection) | admin or owner only (`403 Must have admin rights to Repository.`); a full replace of the rule whose pattern is exactly the branch path (creating it when absent), unlike the reads, which match branch names; fields GitHub declares required here (`enforce_admins`, `required_pull_request_reviews`, `restrictions`) are optional so a minimal `PUT` works; `restrictions`, linear history, block creations, conversation resolution, lock branch and fork syncing are `422` |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection` | [`repos/delete-branch-protection`](https://docs.github.com/rest/branches/branch-protection#delete-branch-protection) | admin or owner only; `204`; deletes the rule whose pattern is exactly the branch path, `404` when there is none |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks` | [`repos/get-status-checks-protection`](https://docs.github.com/rest/branches/branch-protection#get-status-checks-protection) | `404 Required status checks not enabled` unless the rule requires status checks; `contexts` and `checks` are the same contexts in name order |
| `PATCH /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks` | [`repos/update-status-check-protection`](https://docs.github.com/rest/branches/branch-protection#update-status-check-protection) | admin or owner only; addresses the rule whose pattern is exactly the branch path; `strict` defaults to `false` and `contexts`/`checks` (checks wins) replace the rule's contexts; `404` when unprotected |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks` | [`repos/remove-status-check-protection`](https://docs.github.com/rest/branches/branch-protection#remove-status-check-protection) | admin or owner only; `204`; disables required status checks and clears their contexts; `404` when unprotected |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts` | [`repos/get-all-status-check-contexts`](https://docs.github.com/rest/branches/branch-protection#get-all-status-check-contexts) | the rule's contexts in name order; `404` unless the rule requires status checks |
| `POST /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts` | [`repos/add-status-check-contexts`](https://docs.github.com/rest/branches/branch-protection#add-status-check-contexts) | admin or owner only; `{contexts}`; adding a context twice keeps one; returns every context in name order; `404` unless the rule requires status checks |
| `PUT /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts` | [`repos/set-status-check-contexts`](https://docs.github.com/rest/branches/branch-protection#set-status-check-contexts) | admin or owner only; replaces the contexts whole; `404` unless the rule requires status checks |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/required_status_checks/contexts` | [`repos/remove-status-check-contexts`](https://docs.github.com/rest/branches/branch-protection#remove-status-check-contexts) | admin or owner only; the body travels on the `DELETE`, as GitHub's does; returns the remaining contexts; `404` unless the rule requires status checks |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/required_pull_request_reviews` | [`repos/get-pull-request-review-protection`](https://docs.github.com/rest/branches/branch-protection#get-pull-request-review-protection) | `404 Required pull request reviews not enabled` unless the rule requires reviews |
| `PATCH /repos/{owner}/{repo}/branches/{branch}/protection/required_pull_request_reviews` | [`repos/update-pull-request-review-protection`](https://docs.github.com/rest/branches/branch-protection#update-pull-request-review-protection) | admin or owner only; enables required reviews if they were off; `required_approving_review_count` is 0–6 and above is `422`; `dismissal_restrictions`, `require_last_push_approval` and `bypass_pull_request_allowances` are `422`; `404` when unprotected |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/required_pull_request_reviews` | [`repos/delete-pull-request-review-protection`](https://docs.github.com/rest/branches/branch-protection#delete-pull-request-review-protection) | admin or owner only; `204`; disables required reviews; `404` when unprotected |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins` | [`repos/get-admin-branch-protection`](https://docs.github.com/rest/branches/branch-protection#get-admin-branch-protection) | the `enforce_admins` toggle of the matching rule; `404` when unprotected |
| `POST /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins` | [`repos/set-admin-branch-protection`](https://docs.github.com/rest/branches/branch-protection#set-admin-branch-protection) | admin or owner only; enables `enforce_admins` and returns the toggle; `404` when unprotected |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/enforce_admins` | [`repos/delete-admin-branch-protection`](https://docs.github.com/rest/branches/branch-protection#delete-admin-branch-protection) | admin or owner only; `204`; disables `enforce_admins`; `404` when unprotected |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/allow_force_pushes` | [`repos/get-force-push-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today (GitHub carries it only in the protection object); the same `{url, enabled}` toggle; `404` when unprotected |
| `POST /repos/{owner}/{repo}/branches/{branch}/protection/allow_force_pushes` | [`repos/set-force-push-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today (the toggle is set through `PUT …/protection`); admin or owner only; enables force pushes and returns the toggle; `404` when unprotected |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/allow_force_pushes` | [`repos/delete-force-push-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today; admin or owner only; `204`; blocks force pushes; `404` when unprotected |
| `GET /repos/{owner}/{repo}/branches/{branch}/protection/allow_deletions` | [`repos/get-deletion-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today (GitHub carries it only in the protection object); the same `{url, enabled}` toggle; `404` when unprotected |
| `POST /repos/{owner}/{repo}/branches/{branch}/protection/allow_deletions` | [`repos/set-deletion-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today; admin or owner only; enables branch deletion and returns the toggle; `404` when unprotected |
| `DELETE /repos/{owner}/{repo}/branches/{branch}/protection/allow_deletions` | [`repos/delete-deletion-protection`](https://docs.github.com/rest/branches/branch-protection#get-branch-protection) | no GitHub REST operation today; admin or owner only; `204`; blocks branch deletion; `404` when unprotected |
| `GET /repos/{owner}/{repo}/branches/{branch}` | [`repos/get-branch`](https://docs.github.com/rest/branches/branches#get-a-branch) | branch names may contain `/` |
| `GET /repos/{owner}/{repo}/tags` | [`repos/list-tags`](https://docs.github.com/rest/repos/repos#list-repository-tags) | version order |
| `GET /repos/{owner}/{repo}/hooks` | [`repos/list-webhooks`](https://docs.github.com/rest/repos/webhooks#list-repository-webhooks) | needs a `repo:write` token (there is no `admin:repo_hook` scope) and ownership or admin; pagination; `config.secret` reads as `********`, never the secret |
| `POST /repos/{owner}/{repo}/hooks` | [`repos/create-webhook`](https://docs.github.com/rest/repos/webhooks#create-a-repository-webhook) | needs a `repo:write` token and ownership or admin (`403 Must have admin rights to Repository.`); `name` must be `web`, `active` defaults to `true`, `events` to `['push']`, `config.content_type` to `form`; an `https` `config.url`, a known event name and at most 20 hooks per event type are required (`422`), and `insecure_ssl: 1` is `422`; an empty `secret` stores none |
| `GET /repos/{owner}/{repo}/hooks/{hook_id}` | [`repos/get-webhook`](https://docs.github.com/rest/repos/webhooks#get-a-repository-webhook) | needs a `repo:write` token and ownership or admin; `404` for a hook of another repository |
| `PATCH /repos/{owner}/{repo}/hooks/{hook_id}` | [`repos/update-webhook`](https://docs.github.com/rest/repos/webhooks#update-a-repository-webhook) | `active`, `events` (replaces), `add_events`, `remove_events` (merged) and `config`; a `config` without `secret` clears the stored secret, and no `config` leaves it; same access and `422` rules as create |
| `DELETE /repos/{owner}/{repo}/hooks/{hook_id}` | [`repos/delete-webhook`](https://docs.github.com/rest/repos/webhooks#delete-a-repository-webhook) | needs a `repo:write` token and ownership or admin; `204` |
| `GET /repos/{owner}/{repo}/hooks/{hook_id}/config` | [`repos/get-webhook-config-for-repo`](https://docs.github.com/rest/repos/webhooks#get-a-webhook-configuration-for-a-repository) | `secret` reads as `********` or `""`; never the secret itself |
| `PATCH /repos/{owner}/{repo}/hooks/{hook_id}/config` | [`repos/update-webhook-config-for-repo`](https://docs.github.com/rest/repos/webhooks#update-a-webhook-configuration-for-a-repository) | any subset of `url`, `content_type`, `secret` and `insecure_ssl: "0"`; a body without `secret` clears the stored secret |
| `POST /repos/{owner}/{repo}/hooks/{hook_id}/pings` | [`repos/ping-webhook`](https://docs.github.com/rest/repos/webhooks#ping-a-repository-webhook) | needs a `repo:write` token and ownership or admin; `204` immediately, the `ping` delivery happens after the response and appears in the hook's delivery log |
| `GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries` | [`repos/list-webhook-deliveries`](https://docs.github.com/rest/repos/webhooks#list-deliveries-for-a-repository-webhook) | ownership or admin; newest first; pages by `cursor` (a delivery id) with a `Link` `rel="next"`, default 30 and at most 100 per page; `status=success` is 2xx–3xx and `status=failure` 4xx–5xx, anything else or a non-numeric cursor is `422` |
| `GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries/{delivery_id}` | [`repos/get-webhook-delivery`](https://docs.github.com/rest/repos/webhooks#get-a-delivery-for-a-repository-webhook) | ownership or admin; `request.payload` and `response.payload` are the exact bytes sent and received as text, `null` when not retained; a delivery of another hook or repository is `404` |
| `POST /repos/{owner}/{repo}/hooks/{hook_id}/deliveries/{delivery_id}/attempts` | [`repos/redeliver-webhook-delivery`](https://docs.github.com/rest/repos/webhooks#redeliver-a-delivery-for-a-repository-webhook) | ownership or admin; `202` immediately, a new delivery row (with a fresh `X-GitHub-Delivery`) is sent after the response from the stored bytes; `422` when the payload was not retained |
| `GET /repos/{owner}/{repo}/releases` | [`repos/list-releases`](https://docs.github.com/rest/releases/releases#list-releases) | newest first; drafts only for write access; `assets` lists uploaded files; pagination |
| `POST /repos/{owner}/{repo}/releases` | [`repos/create-release`](https://docs.github.com/rest/releases/releases#create-a-release) | write access (`repo:write`); `tag_name`, `target_commitish` (default branch; a missing tag is created there as a lightweight tag unless `draft`), `name`, `body`, `draft`, `prerelease`, `make_latest`, `generate_release_notes`; a published tag already used by a release is `422 already_exists`; `discussion_category_name` is `422`; at 1,000 releases in the repository it is `422` |
| `POST /repos/{owner}/{repo}/releases/generate-notes` | [`repos/generate-release-notes`](https://docs.github.com/rest/releases/releases#generate-release-notes-content-for-a-release) | write access; a bulleted list of the commits since `previous_tag_name` (default: the tag before `tag_name`) and a `Full Changelog` compare link; no pull request grouping, `.github/release.yml` (`configuration_file_path` is `422`) or new-contributor section |
| `GET /repos/{owner}/{repo}/releases/latest` | [`repos/get-latest-release`](https://docs.github.com/rest/releases/releases#get-the-latest-release) | the published, non-prerelease release marked `make_latest: true`, else the newest not marked `false`; `404` when there is none |
| `GET /repos/{owner}/{repo}/releases/tags/{tag}` | [`repos/get-release-by-tag`](https://docs.github.com/rest/releases/releases#get-a-release-by-tag-name) | published releases only (a draft has no public tag) |
| `GET /repos/{owner}/{repo}/releases/assets/{asset_id}` | [`repos/get-release-asset`](https://docs.github.com/rest/releases/assets#get-a-release-asset) | `Accept: application/octet-stream` streams the file with `200` (GitHub redirects with `302`) and counts a download |
| `PATCH /repos/{owner}/{repo}/releases/assets/{asset_id}` | [`repos/update-release-asset`](https://docs.github.com/rest/releases/assets#update-a-release-asset) | write access; `name`, `label` |
| `DELETE /repos/{owner}/{repo}/releases/assets/{asset_id}` | [`repos/delete-release-asset`](https://docs.github.com/rest/releases/assets#delete-a-release-asset) | write access; removes the stored file |
| `PUT /repos/{owner}/{repo}/releases/assets/{asset_id}/parts/{part_number}` | [`repos/upload-release-asset-part`](https://docs.github.com/rest/releases/assets) | PushStack extension: PUT each raw part to the same-origin upload URL, substituting its 1-based part number; returns `partNumber` and `etag`. Requires repo write access |
| `POST /repos/{owner}/{repo}/releases/assets/{asset_id}/finish` | [`repos/finish-release-asset-upload`](https://docs.github.com/rest/releases/assets) | PushStack extension: accepts the `parts` returned by the part PUTs; completes the upload and checks the stored size against the declaration before publishing it |
| `GET /repos/{owner}/{repo}/releases/{release_id}` | [`repos/get-release`](https://docs.github.com/rest/releases/releases#get-a-release) | drafts for write access only (`404` otherwise) |
| `PATCH /repos/{owner}/{repo}/releases/{release_id}` | [`repos/update-release`](https://docs.github.com/rest/releases/releases#update-a-release) | write access; as create (`discussion_category_name` is `422`); publishing a draft sets `published_at` and creates a missing tag; `make_latest: true` moves the badge |
| `DELETE /repos/{owner}/{repo}/releases/{release_id}` | [`repos/delete-release`](https://docs.github.com/rest/releases/releases#delete-a-release) | write access; the tag stays, the assets are removed from storage; `204` |
| `GET /repos/{owner}/{repo}/releases/{release_id}/assets` | [`repos/list-release-assets`](https://docs.github.com/rest/releases/assets#list-release-assets) | uploaded assets only; pagination |
| `POST /repos/{owner}/{repo}/releases/{release_id}/assets` | [`repos/upload-release-asset`](https://docs.github.com/rest/releases/assets#upload-a-release-asset) | write access; `?name=` (required) and `?label=`; the raw bytes as the body with their `Content-Type`; streams to R2 up to the 2 GiB asset limit, subject to Cloudflare's per-request limit. The release's `upload_url` points here. A duplicate name is `422 already_exists` |
| `POST /repos/{owner}/{repo}/releases/{release_id}/assets/uploads` | [`repos/create-release-asset-upload`](https://docs.github.com/rest/releases/assets) | PushStack extension: declares `name`, `label`, `content_type` and `size` (up to 2 GiB); returns an open asset, `part_size` and a same-origin `upload_url` template with `{part_number}`. PUT slices, then POST the part list to the finish endpoint |
| `GET /repos/{owner}/{repo}/contents/{path}` | [`repos/get-content`](https://docs.github.com/rest/repos/contents#get-repository-content) | `ref` (branch, tag or sha; default branch); a file is base64 `content`, a directory an array, `{path}` empty for the root. Media types: `raw` (a file's bytes, up to 32 MiB, `application/octet-stream`), `object` (a directory as one object with `entries`); `html` is served as JSON |
| `PUT /repos/{owner}/{repo}/contents/{path}` | [`repos/create-or-update-file-contents`](https://docs.github.com/rest/repos/contents#create-or-update-file-contents) | write access; base64 `content` (bounded by the 1 MB API body cap), `message`, `branch` (default branch), `sha` (required to replace; `409` when stale), `author`/`committer` (`date` ignored); `201` creates, `200` replaces; in an empty repository the first write creates the branch it names and makes it the default |
| `DELETE /repos/{owner}/{repo}/contents/{path}` | [`repos/delete-file`](https://docs.github.com/rest/repos/contents#delete-a-file) | write access; `message`, `branch`, `sha` (required; `409` when stale) |
| `GET /repos/{owner}/{repo}/tarball/{ref}` | [`repos/download-tarball-archive`](https://docs.github.com/rest/repos/contents#download-a-repository-archive-tar) | `302` to `/{owner}/{repo}/legacy.tar.gz/{refs/heads/branch\|refs/tags/tag\|sha}` on this origin, which streams the archive (GitHub redirects to codeload's `legacy.tar.gz`); `ref` is a branch, tag or full commit sha (default branch when omitted), `404` otherwise; entries sit under `{owner}-{repo}-{short sha}/`; submodules are empty directories; `.gitattributes` `export-ignore` and `export-subst` are not applied; up to 50,000 entries and 256 MiB, above that `413` |
| `GET /repos/{owner}/{repo}/zipball/{ref}` | [`repos/download-zipball-archive`](https://docs.github.com/rest/repos/contents#download-a-repository-archive-zip) | as `tarball`, redirecting to `legacy.zip` |
| `GET /repos/{owner}/{repo}/commits` | [`repos/list-commits`](https://docs.github.com/rest/commits/commits#list-commits) | `sha`, `path` (a file), `author`/`committer` (an email, or a login matching that account's email), `since`/`until` (committer date), pagination; newest first; `409` for an empty repository; filters search the newest 10,100 commits; `Link` has `next` but no `last` |
| `GET /repos/{owner}/{repo}/comments` | [`repos/list-commit-comments-for-repo`](https://docs.github.com/rest/commits/comments#list-commit-comments-for-a-repository) | oldest first; pagination |
| `GET /repos/{owner}/{repo}/comments/{comment_id}` | [`repos/get-commit-comment`](https://docs.github.com/rest/commits/comments#get-a-commit-comment) | no `node_id` or `author_association`; `reactions` is always empty (commit comment reactions aren't served) |
| `PATCH /repos/{owner}/{repo}/comments/{comment_id}` | [`repos/update-commit-comment`](https://docs.github.com/rest/commits/comments#update-a-commit-comment) | `body`; the author (while they can still comment) or a write collaborator, else `403` |
| `DELETE /repos/{owner}/{repo}/comments/{comment_id}` | [`repos/delete-commit-comment`](https://docs.github.com/rest/commits/comments#delete-a-commit-comment) | the author (while they can still comment) or a write collaborator, else `403`; `204` |
| `GET /repos/{owner}/{repo}/commits/{commit_sha}/comments` | [`repos/list-comments-for-commit`](https://docs.github.com/rest/commits/comments#list-commit-comments) | `commit_sha` a full or abbreviated sha; unknown is `422`; oldest first; pagination |
| `POST /repos/{owner}/{repo}/commits/{commit_sha}/comments` | [`repos/create-commit-comment`](https://docs.github.com/rest/commits/comments#create-a-commit-comment) | any signed-in reader (`repo:write` token scope); `body`, optional `path` (a file the commit changes, else `422`) with `position` (1-based line of that file's diff) and deprecated `line` (stored and echoed) |
| `POST /repos/{owner}/{repo}/statuses/{sha}` | [`repos/create-commit-status`](https://docs.github.com/rest/commits/statuses#create-a-commit-status) | write access (`repo:write` token scope); `sha` a full or abbreviated sha of a commit in the repository, else `422`; `state`, `target_url` (http or https), `description` (up to 140 characters), `context` (default `default`); up to 1,000 statuses per commit and context (`422` beyond); no `node_id` |
| `GET /repos/{owner}/{repo}/commits/{ref}/statuses` | [`repos/list-commit-statuses-for-ref`](https://docs.github.com/rest/commits/statuses#list-commit-statuses-for-a-reference) | `ref` a branch, tag or sha (a branch name with `/` percent-encoded); newest first, every status of every context; pagination; no `node_id` |
| `GET /repos/{owner}/{repo}/commits/{ref}/status` | [`repos/get-combined-status-for-ref`](https://docs.github.com/rest/commits/statuses#get-the-combined-status-for-a-specific-reference) | the newest status of each context; `state` is `failure` when any is `failure` or `error`, `pending` when any is pending or there are none, else `success`; `required` is `null` (required checks aren't enforced); `statuses` are paginated; no `node_id`; `repository` is the minimal shape |
| `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` | [`checks/list-for-ref`](https://docs.github.com/rest/checks/runs#list-check-runs-for-a-git-reference) | `check_name`, `status`, `filter` (`latest` default: the newest run per name; `all`), pagination; `app_id` is `422`; `{ total_count, check_runs }` |
| `GET /repos/{owner}/{repo}/commits/{ref}/check-suites` | [`checks/list-suites-for-ref`](https://docs.github.com/rest/checks/suites#list-check-suites-for-a-git-reference) | a commit has at most one suite (there are no GitHub Apps); `app_id` and `check_name` are `422`; `{ total_count, check_suites }` |
| `GET /repos/{owner}/{repo}/commits/{ref}` | [`repos/get-commit`](https://docs.github.com/rest/commits/commits#get-a-commit) | with `stats` and up to 300 `files` (`page`/`per_page` page through up to 3,000); unknown ref is `422`; media types `diff`, `patch` (`format-patch`) and `sha`; `diff` and `patch` past the 4 MB media cap are `406` |
| `GET /repos/{owner}/{repo}/compare/{basehead}` | [`repos/compare-commits`](https://docs.github.com/rest/commits/commits#compare-two-commits) | `base...head` or `base..head` (`owner:ref` sides: another owner names a fork in the repository's fork network, for a signed-in caller who can read it, else `404`; its commit is copied in and kept for a day); `status`, `ahead_by`, `behind_by`, `merge_base_commit`, up to 250 `commits` (paginated with `page`/`per_page`), up to 300 `files`; media types `diff` (merge base to head for `...`, tip to tip for `..`) and `patch` (one message per commit); `diff` and `patch` past the 4 MB media cap are `406` |
| `POST /repos/{owner}/{repo}/check-runs` | [`checks/create`](https://docs.github.com/rest/checks/runs#create-a-check-run) | write access (`repo:write` token scope; GitHub requires a GitHub App); `name`, `head_sha` (a commit of the repository, else `422`), `status` (default `queued`; `conclusion` implies `completed`), `started_at`, `completed_at`, `details_url`, `external_id`, `output` (`title`, `summary`, `text`); `completed` needs a `conclusion`; `actions` is `422`; `output.annotations` and `output.images` are `422` unless empty (a no-op); `annotations_count` is `0` (no `annotations_url`); up to 1,000 runs per commit; `app`, `pull_requests`, `node_id` and `deployment` are omitted |
| `GET /repos/{owner}/{repo}/check-runs/{check_run_id}` | [`checks/get`](https://docs.github.com/rest/checks/runs#get-a-check-run) | |
| `PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}` | [`checks/update`](https://docs.github.com/rest/checks/runs#update-a-check-run) | write access (`repo:write` token scope); the same fields as create, all optional; a `completed` run cannot go back to `queued` or `in_progress` |
| `POST /repos/{owner}/{repo}/check-suites` | [`checks/create-suite`](https://docs.github.com/rest/checks/suites#create-a-check-suite) | write access; `head_sha`; `201` with the commit's suite, created if absent (GitHub answers `200` when it exists) |
| `GET /repos/{owner}/{repo}/check-suites/{check_suite_id}` | [`checks/get-suite`](https://docs.github.com/rest/checks/suites#get-a-check-suite) | `status` and `conclusion` are computed from the suite's runs; `app`, `pull_requests`, `before` and `after` are omitted |
| `GET /repos/{owner}/{repo}/check-suites/{check_suite_id}/check-runs` | [`checks/list-for-suite`](https://docs.github.com/rest/checks/runs#list-check-runs-in-a-check-suite) | as `checks/list-for-ref`, for one suite |
| `GET /repos/{owner}/{repo}/git/ref/{ref}` | [`git/get-ref`](https://docs.github.com/rest/git/refs#get-a-reference) | branches and tags; annotated tags are `type: "tag"` (unpeeled) |
| `GET /repos/{owner}/{repo}/git/refs/{ref}` | [`git/list-refs`](https://docs.github.com/rest/git/refs#get-a-reference) | `{ref}` may be empty (every ref) |
| `GET /repos/{owner}/{repo}/git/matching-refs/{ref}` | [`git/list-matching-refs`](https://docs.github.com/rest/git/refs#list-matching-references) | |
| `DELETE /repos/{owner}/{repo}/git/refs/{ref}` | [`git/delete-ref`](https://docs.github.com/rest/git/refs#delete-a-reference) | write access; `heads/…` or `tags/…`; deleting a branch records `head_ref_deleted` on the closed pull requests it heads; a missing ref or the default branch is `422` |
| `GET /repos/{owner}/{repo}/git/commits/{commit_sha}` | [`git/get-commit`](https://docs.github.com/rest/git/commits#get-a-commit-object) | full sha only |
| `GET /repos/{owner}/{repo}/git/trees/{tree_sha}` | [`git/get-tree`](https://docs.github.com/rest/git/trees#get-a-tree) | `recursive`; up to 10,000 entries, then `truncated` |
| `GET /repos/{owner}/{repo}/git/blobs/{file_sha}` | [`git/get-blob`](https://docs.github.com/rest/git/blobs#get-a-blob) | base64; up to 3 MB |
| `POST /repos/{owner}/{repo}/git/refs` | [`git/create-ref`](https://docs.github.com/rest/git/refs#create-a-reference) | write access; `ref` fully qualified (`refs/heads/…`, `refs/tags/…`); an existing ref is `422` |
| `PATCH /repos/{owner}/{repo}/git/refs/{ref}` | [`git/update-ref`](https://docs.github.com/rest/git/refs#update-a-reference) | write access; a branch only fast-forwards unless `force` (`422 Update is not a fast forward`) |
| `POST /repos/{owner}/{repo}/git/blobs` | [`git/create-blob`](https://docs.github.com/rest/git/blobs#create-a-blob) | `content` with `encoding` `utf-8` (default) or `base64`; `201 { sha, url }` |
| `POST /repos/{owner}/{repo}/git/trees` | [`git/create-tree`](https://docs.github.com/rest/git/trees#create-a-tree) | `tree` entries (`path`, `mode`, `type`, and `sha` or `content`; nested paths edit subtrees, `sha: null` deletes) over an optional `base_tree`; up to 10,000 entries |
| `POST /repos/{owner}/{repo}/git/commits` | [`git/create-commit`](https://docs.github.com/rest/git/commits#create-a-commit) | `message`, `tree`, `parents`, `author`/`committer` (with `date`; default the caller, now); no ref moves; `signature` is `422` |
| `GET /repos/{owner}/{repo}/git/tags/{tag_sha}` | [`git/get-tag`](https://docs.github.com/rest/git/tags#get-a-tag) | annotated tag objects (unsigned) |
| `POST /repos/{owner}/{repo}/git/tags` | [`git/create-tag`](https://docs.github.com/rest/git/tags#create-a-tag-object) | unsigned; create the `refs/tags/…` ref separately, as on GitHub |
| `GET /repos/{owner}/{repo}/issues` | [`issues/list-for-repo`](https://docs.github.com/rest/issues/issues#list-repository-issues) | returns issues **and pull requests** (a pull request carries a `pull_request` object); `state` (`open`/`closed`/`all`), `labels`, `milestone` (number, `none`, `*`), `assignee` (login, `none`, `*`), `sort` (`created`/`updated`/`comments`), `direction`, `creator`, `mentioned`, `type` (`*` or `none`: PushStack has no issue types, so both match every issue; a named type is `422`), `since` (last updated at or after; `issue_field_values` is `422`) |
| `POST /repos/{owner}/{repo}/issues` | [`issues/create`](https://docs.github.com/rest/issues/issues#create-an-issue) | any signed-in reader; `title`, `body`, `labels`, `assignees`, `assignee` (deprecated: one login, added to `assignees`), `milestone` (number; labels/assignees/milestone need write access, an unknown milestone is `422`); `type`, `parent_issue_id` and `issue_field_values` are `422` |
| `GET /repos/{owner}/{repo}/issues/comments/{comment_id}` | [`issues/get-comment`](https://docs.github.com/rest/issues/comments#get-an-issue-comment) | |
| `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}` | [`issues/update-comment`](https://docs.github.com/rest/issues/comments#update-an-issue-comment) | |
| `DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}` | [`issues/delete-comment`](https://docs.github.com/rest/issues/comments#delete-an-issue-comment) | `204` |
| `GET /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions` | [`reactions/list-for-issue-comment`](https://docs.github.com/rest/reactions/reactions#list-reactions-for-an-issue-comment) | filters by `content`; paginated |
| `POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions` | [`reactions/create-for-issue-comment`](https://docs.github.com/rest/reactions/reactions#create-reaction-for-an-issue-comment) | any signed-in reader (`repo:write` token); `201` when new, `200` with the existing reaction |
| `DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions/{reaction_id}` | [`reactions/delete-for-issue-comment`](https://docs.github.com/rest/reactions/reactions#delete-an-issue-comment-reaction) | only your own reaction; `204` |
| `GET /repos/{owner}/{repo}/issues/{issue_number}` | [`issues/get`](https://docs.github.com/rest/issues/issues#get-an-issue) | a pull request number returns the pull request; `closed_by` (the user who last closed it, else `null`) appears here only, not on lists; issues carry `state_reason` |
| `PATCH /repos/{owner}/{repo}/issues/{issue_number}` | [`issues/update`](https://docs.github.com/rest/issues/issues#update-an-issue) | the author or a writer; `title`, `body`, `state`, `state_reason` (`completed` default, `not_planned`, `reopened`; one that contradicts the state is `422`), `labels`, `assignees`, `assignee` (deprecated: one login, `null` clears; added to `assignees`), `milestone` (number, or `null` to clear; writers only; records `milestoned`/`demilestoned` events); also accepts pull request numbers (state reasons are ignored for pull requests); merged pull requests stay closed and cannot be reopened; `type`, `duplicate_issue_id` and `issue_field_values` are `422` |
| `GET /repos/{owner}/{repo}/issues/{issue_number}/comments` | [`issues/list-comments`](https://docs.github.com/rest/issues/comments#list-issue-comments) | comments of an issue or a pull request; `since` (updated at or after) |
| `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` | [`issues/create-comment`](https://docs.github.com/rest/issues/comments#create-an-issue-comment) | any signed-in reader |
| `GET /repos/{owner}/{repo}/issues/{issue_number}/timeline` | [`issues/list-events-for-timeline`](https://docs.github.com/rest/issues/timeline#list-timeline-events-for-an-issue) | comments, events and submitted reviews (`reviewed` items with `state`, `body`, `commit_id`, `author_association` `OWNER`/`COLLABORATOR`/`NONE`), oldest first; `exclude` is `422` |
| `GET /repos/{owner}/{repo}/issues/{issue_number}/events` | [`issues/list-events`](https://docs.github.com/rest/issues/events#list-issue-events) | issue events only (no comments or reviews, as on GitHub), oldest first |
| `GET /repos/{owner}/{repo}/issues/{issue_number}/reactions` | [`reactions/list-for-issue`](https://docs.github.com/rest/reactions/reactions#list-reactions-for-an-issue) | reactions on an issue or pull request; filters by `content`; paginated |
| `POST /repos/{owner}/{repo}/issues/{issue_number}/reactions` | [`reactions/create-for-issue`](https://docs.github.com/rest/reactions/reactions#create-reaction-for-an-issue) | any signed-in reader (`repo:write` token); `201` when new, `200` with the existing reaction |
| `DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}` | [`reactions/delete-for-issue`](https://docs.github.com/rest/reactions/reactions#delete-an-issue-reaction) | only your own reaction; `204` |
| `GET /repos/{owner}/{repo}/issues/{issue_number}/labels` | [`issues/list-labels-on-issue`](https://docs.github.com/rest/issues/labels#list-labels-for-an-issue) | paginated |
| `POST /repos/{owner}/{repo}/issues/{issue_number}/labels` | [`issues/add-labels`](https://docs.github.com/rest/issues/labels#add-labels-to-an-issue) | write access; returns every label |
| `PUT /repos/{owner}/{repo}/issues/{issue_number}/labels` | [`issues/set-labels`](https://docs.github.com/rest/issues/labels#set-labels-for-an-issue) | write access; returns every label |
| `DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels` | [`issues/remove-all-labels`](https://docs.github.com/rest/issues/labels#remove-all-labels-from-an-issue) | write access; `204` |
| `DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}` | [`issues/remove-label`](https://docs.github.com/rest/issues/labels#remove-a-label-from-an-issue) | write access; returns the remaining labels |
| `GET /repos/{owner}/{repo}/pulls` | [`pulls/list`](https://docs.github.com/rest/pulls/pulls#list-pull-requests) | `state` (`open`/`closed`/`all`; closed includes merged), `head` (`branch` or `owner:branch`), `base`, `sort` (`created`/`updated`/`popularity`/`long-running`), `direction` (GitHub's defaults) |
| `POST /repos/{owner}/{repo}/pulls` | [`pulls/create`](https://docs.github.com/rest/pulls/pulls#create-a-pull-request) | write access; `title`, `body`, `head`, `base` (`draft` opens it as a draft: `mergeable_state` is `draft` and merging it is `405`; `issue` and `maintainer_can_modify` are `422`); `head` is `branch` or `owner:branch`, and `owner:branch` from a fork in the base's fork network (`head_repo` names it when it is not called like the base) copies the head into the base as `refs/pull/{n}/head`: the caller must read the fork, a private fork into a public base is `422`, and `head.repo` is `null` once the fork is deleted or unreadable; the head follows the fork branch on each read and merge; unknown or equal branches and an already-open pull request are `422` |
| `GET /repos/{owner}/{repo}/pulls/{pull_number}` | [`pulls/get`](https://docs.github.com/rest/pulls/pulls#get-a-pull-request) | media types `diff` (the unified diff, base to head) and `patch` (one format-patch section per commit, oldest first, up to 250 commits); both are `text/plain; charset=utf-8` (an inert type with `nosniff`, not GitHub's `application/vnd.github.v3.diff`/`.patch` Content-Type) and stream up to the 4 MB media cap, past which the answer is `406` |
| `PATCH /repos/{owner}/{repo}/pulls/{pull_number}` | [`pulls/update`](https://docs.github.com/rest/pulls/pulls#update-a-pull-request) | the author or a writer; `title`, `body`, `state`; changing `base` is `422`; `maintainer_can_modify` is `422` |
| `GET /repos/{owner}/{repo}/pulls/{pull_number}/merge` | [`pulls/check-if-merged`](https://docs.github.com/rest/pulls/pulls#check-if-a-pull-request-has-been-merged) | `204` once merged, else `404` |
| `PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge` | [`pulls/merge`](https://docs.github.com/rest/pulls/pulls#merge-a-pull-request) | `commit_title`, `commit_message`, `sha` (`409` when the head moved), `merge_method` (`merge`, `squash` or `rebase`; a method the repository disallows is `405`). `merge` always records a merge commit, even when the base has not moved. Squash makes one commit on the target, authored by the pull request's author and committed by the merging user, titled `<title> (#N)` by default, with a bulleted list of the commits (up to 250, then a truncation line) when there are several; rebase replays the branch's commits without a merge commit and ignores `commit_title`/`commit_message`; a branch of more than 250 commits, one with a merge commit, or a range that would read more than 1000 commits of the base's own history is `405`. A closed, merged, conflicting or review-blocked pull request is `405 Pull Request is not mergeable`. Returns `{ sha, merged, message }` |
| `GET /repos/{owner}/{repo}/pulls/{pull_number}/commits` | [`pulls/list-commits`](https://docs.github.com/rest/pulls/pulls#list-commits-on-a-pull-request) | oldest first, up to 250 |
| `GET /repos/{owner}/{repo}/pulls/{pull_number}/files` | [`pulls/list-files`](https://docs.github.com/rest/pulls/pulls#list-pull-requests-files) | up to 3000 files, paginated; `patch` holds the hunks (absent for binary and oversized files, and for files past a 2 MiB per-response patch budget). The whole diff is computed per request (cached for 30 seconds by the compared tips) |
| `GET /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers` | [`pulls/list-requested-reviewers`](https://docs.github.com/rest/pulls/review-requests#get-all-requested-reviewers-for-a-pull-request) | `{ users, teams }`; `teams` is always empty (no teams yet) |
| `POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers` | [`pulls/request-reviewers`](https://docs.github.com/rest/pulls/review-requests#request-reviewers-for-a-pull-request) | `reviewers` (collaborators only, at most 15; never the author); `team_reviewers` is refused. Each new request is a `review_requested` event and notifies the reviewer (`reason: review_requested`). Needs write access or authorship. `201` with the pull request |
| `DELETE /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers` | [`pulls/remove-requested-reviewers`](https://docs.github.com/rest/pulls/review-requests#remove-requested-reviewers-from-a-pull-request) | `reviewers` must all have a pending request (`422` otherwise); records `review_request_removed`. Returns the pull request |
| `GET /repos/{owner}/{repo}/milestones` | [`issues/list-milestones`](https://docs.github.com/rest/issues/milestones#list-milestones) | `state` (`open` default, `closed`, `all`), `sort` (`due_on` default, `completeness`), `direction`; `open_issues`/`closed_issues` count issues and pull requests |
| `POST /repos/{owner}/{repo}/milestones` | [`issues/create-milestone`](https://docs.github.com/rest/issues/milestones#create-a-milestone) | write access; `title`, `state`, `description`, `due_on`; a duplicate title is `422 already_exists`; at 1,000 milestones in the repository it is `422` |
| `GET /repos/{owner}/{repo}/milestones/{milestone_number}` | [`issues/get-milestone`](https://docs.github.com/rest/issues/milestones#get-a-milestone) | |
| `PATCH /repos/{owner}/{repo}/milestones/{milestone_number}` | [`issues/update-milestone`](https://docs.github.com/rest/issues/milestones#update-a-milestone) | write access |
| `DELETE /repos/{owner}/{repo}/milestones/{milestone_number}` | [`issues/delete-milestone`](https://docs.github.com/rest/issues/milestones#delete-a-milestone) | write access; `204`; issues and pull requests in it lose the milestone |
| `GET /repos/{owner}/{repo}/labels` | [`issues/list-labels-for-repo`](https://docs.github.com/rest/issues/labels#list-labels-for-a-repository) | |
| `POST /repos/{owner}/{repo}/labels` | [`issues/create-label`](https://docs.github.com/rest/issues/labels#create-a-label) | write access; `color` optional (defaults to `ededed`); a duplicate name is `422 already_exists`; at 1,000 labels in the repository it is `422` |
| `GET /repos/{owner}/{repo}/labels/{name}` | [`issues/get-label`](https://docs.github.com/rest/issues/labels#get-a-label) | |
| `PATCH /repos/{owner}/{repo}/labels/{name}` | [`issues/update-label`](https://docs.github.com/rest/issues/labels#update-a-label) | write access; `archived` is `422` |
| `DELETE /repos/{owner}/{repo}/labels/{name}` | [`issues/delete-label`](https://docs.github.com/rest/issues/labels#delete-a-label) | write access; `204` |
| everything else | | not implemented: `404 Not Found` |

## Differences from GitHub

- User, repository, issue, pull request, label, milestone and ref `node_id`s
  (`base64("04:User<id>")`, `"010:Repository<id>"`, `"011:PullRequest<id>"`) are
  GitHub's legacy form, verified against GitHub, and resolve through GraphQL
  `node(id:)`. Releases, release assets, commits and issue comments carry
  GitHub's newer form (`RE_…`, `RA_…`, `C_…`, `IC_…`: base64url of a msgpack
  tuple naming the repository and the row), and reactions carry `REA_…` with
  their subject's id. All of them resolve through GraphQL `node(id:)` except a
  reaction, which has no GraphQL type here. Issue objects and commit comments
  omit `node_id`.
- **`avatar_url` is `null`** when the user has no image (GitHub always has one).
- `email` on a user is always `null`, and the `email` of a commit author or
  committer is always the placeholder `noreply@<host>`: web commits carry the
  account's sign-in email, which is never exposed. Names and dates are real.
- `pushed_at` is omitted and `sort=pushed` sorts by `updated_at`.
- Repository objects carry the fields PushStack has an equivalent for:
  `id, name, full_name, private, owner, html_url, description, fork, url,
  clone_url, created_at, updated_at, default_branch, visibility, archived,
  disabled, homepage, topics, is_template, has_issues, has_wiki, has_projects,
  allow_merge_commit, allow_squash_merge, allow_rebase_merge,
  stargazers_count, watchers_count, forks_count` and (when
  authenticated, on repo and `/user/repos`) `permissions`. `fork` is true for a
  fork. `has_wiki` defaults to `true`, as on GitHub: a repository created
  without it has a wiki (empty until its first page). A fork's `parent` and `source` appear on the single-repository read and
  on the create response, each only when the viewer can read it. `forks_count`
  counts only the forks the viewer can read; in listings it is counted for the
  listing's viewer. Everything else (`language`, `size`, `license`, `ssh_url`,
  …) is omitted.
- There are no organizations, so `organization_member` affiliation matches
  nothing and every owner is a user.
- `GET /repos/{owner}/{repo}/issues` returns issues and pull requests together,
  as the GitHub endpoint does. Get, comments, timeline, events and labels work
  on a pull request number too; editing one does not (`PATCH` at a pull request
  number is `404`), pull request field edits use the pulls endpoints.
- Issues and pull requests both return `assignee` (first assigned user or
  `null`) and `assignees` (all assigned users). The issues-list `assignee`
  filter applies to both kinds. PR assignment is available in the web UI;
  REST assignment mutation endpoints for PRs are not implemented.
- A closed pull request's `closed_at` is its merge time when merged, otherwise
  its last update (there is no `closed_at` column); a merged pull request is
  `state: "closed"` in the issues surface, as on GitHub.
- Issue and timeline objects carry the `reactions` rollup (`url`,
  `total_count` and one count per content), as on GitHub; an issue's rollup
  counts its own reactions, not its comments'. An issue and a timeline event
  omit `node_id`; a comment carries its own (see above). They all omit
  `author_association` and `performed_via_github_app`; `active_lock_reason`
  is always `null`, `locked` always `false`. A
  `labeled`/`unlabeled` event carries `{ name, color }`; a
  `milestoned`/`demilestoned` event carries `{ title }`; an
  `assigned`/`unassigned` event carries a partial assignee (`login`, `name`,
  `type`) because the account isn't stored with the event.
- A label's `default` is `true` for the names in GitHub's default set; a label's
  `id` is an integer.
- A milestone's `number` is its own per-repository sequence (not the issue
  `#N`); `open_issues`/`closed_issues` count issues and pull requests (a
  merged pull request is closed). Milestone `node_id` is the legacy
  `09:Milestone<id>` id. Deleting a milestone clears it from its issues and
  pull requests without a timeline event. The web search accepts
  `milestone:"v1"` and `no:milestone`.
- A GitHub query parameter or body field PushStack does not implement is a
  `422` with a `custom` error naming it (for example `protected` on branches or
  `allow_squash_merge` on a repository); it is never silently dropped, because a
  dropped filter returns the wrong rows. The notes above say which fields are
  refused. A field GitHub does not define at all is ignored, as on GitHub. The
  contract declares every parameter GitHub documents for each operation, and
  `packages/api-contract/test/github-params.test.ts` fails when they drift.
- Commit `author`/`committer` (account links) in branch, commit and compare
  responses are `null`; commits aren't linked to accounts by email.
  `comments_url` points at an endpoint that isn't implemented.
- Contents: only JSON responses (the `raw`/`html` media types are not
  supported; use `download_url`). Files over 1 MB have `content: ""` and
  `encoding: "none"`; a directory lists at most 1000 entries. Symlinks return
  `type: "symlink"` with `target` (`null` for a target over 4096 bytes, which
  is never read), not the linked file's content; submodules `type: "submodule"` with
  `submodule_git_url`.
- Commits list: `sha`, `path` and pagination; `author`, `committer`, `since`
  and `until` are ignored. Walks are bounded, so pages past ~10,000 commits are
  empty, and `Link` advertises one page past the current one while more
  commits exist (no exact `last`). An unknown `{ref}` on the single-commit
  endpoint is `422 No commit found for SHA`, as on GitHub. A single commit or a
  comparison lists at most 300 `files` (no file pagination) under the shared
  2 MiB patch budget.
- Compare: `base..head` diffs the two tips directly (`base...head` diffs from
  the merge base; `merge_base_commit` is the real merge base either way); an `owner:` prefix must
  name the repository's owner (there are no forks). `ahead_by`/`behind_by`
  come from bounded history walks (400 commits per side). `html_url`,
  `diff_url` and `patch_url` point at the web UI's compare page and its
  plain-text `.diff`/`.patch` URLs.
- Git database: trees list at most 10,000 entries (GitHub: 100,000) before
  `truncated: true`; `/git/trees/{sha}` also accepts a branch, tag or commit;
  blobs over 3 MB are `403` (GitHub: 100 MB), because responses are buffered.
  Commit `verification` is always `unsigned`. Only branch and tag refs exist.
- Pull requests: there are no forks, so `head.repo` and `base.repo` are the
  same repository and a `head` of another owner is `422`. `mergeable` is `null`
  for an open pull request (`false` once merged) and `mergeable_state` is
  `draft` for a draft and otherwise `unknown`: conflicts are only detected by the merge itself, which then answers
  `405`. `rebaseable` is computed for an open pull request by a dry-run rebase
  that writes nothing: `true` when its commits replay onto the base without a
  conflict, `false` when they cannot (a conflict, more than 250 commits, or a
  merge commit in the branch), and `null` for a closed or merged one.
  `draft` reflects the draft state (merging a draft is `405` "Pull Request is still a draft"; REST cannot change it after creation, as on GitHub), `requested_teams`
  empty (there are no teams yet; `team_reviewers` is `422`), and `author_association` and `auto_merge`
  details are omitted or `null`. Creating a pull request doesn't require commits
  between the branches (the web UI doesn't either). A closed pull request whose
  head branch was deleted reports `head.sha` as 40 zeros and empty files and
  commits. File `sha`s are the blob ids at the head; there is no rename
  detection (`renamed` is never reported). A pull request's own comments are on the
  issues endpoints; review endpoints are not implemented yet.
- Tags have no `zipball_url`/`tarball_url`.
- `description` is limited to 500 characters (GitHub: 350 on creation, so
  anything valid there is valid here); repository names follow PushStack's
  rule (letters, digits, `.`, `-`, `_`) and an invalid name is a `422` rather
  than being rewritten to hyphens.
- Repository lookups are cached per serverless instance for a few seconds, so
  right after `POST /user/repos` another instance may briefly answer `404` for
  the new repository.
- No `X-RateLimit-*` headers, no ETag/conditional requests, no CORS headers.
