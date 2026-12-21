import {
	MAX_ASSIGNEES,
	MAX_BODY_CHARS,
	MAX_BRANCH_PROTECTION_PATTERN_CHARS,
	MAX_BRANCH_PROTECTION_RULES_PER_REPO,
	MAX_CHECK_RUNS_PER_COMMIT,
	MAX_COMMIT_MESSAGE_CHARS,
	MAX_GIST_COMMENT_BODY_CHARS,
	MAX_GIST_DESCRIPTION_CHARS,
	MAX_GIST_FILE_NAME_CHARS,
	MAX_GIST_FILES,
	MAX_GPG_KEY_CHARS,
	MAX_HOOKS_PER_EVENT,
	MAX_LABEL_DESCRIPTION_CHARS,
	MAX_LABEL_NAME_CHARS,
	MAX_LABELS_PER_THREAD,
	MAX_MILESTONE_DESCRIPTION_CHARS,
	MAX_MILESTONE_TITLE_CHARS,
	MAX_ORG_BLOG_CHARS,
	MAX_ORG_DESCRIPTION_CHARS,
	MAX_ORG_EMAIL_CHARS,
	MAX_ORG_LOCATION_CHARS,
	MAX_ORG_NAME_CHARS,
	MAX_ORG_TWITTER_CHARS,
	MAX_PROJECT_DESCRIPTION_CHARS,
	MAX_PROJECT_FIELD_NAME_CHARS,
	MAX_PROJECT_FIELDS,
	MAX_PROJECT_FILTER_CHARS,
	MAX_PROJECT_ITEMS,
	MAX_PROJECT_OPTION_NAME_CHARS,
	MAX_PROJECT_SINGLE_SELECT_OPTIONS,
	MAX_PROJECT_TEXT_VALUE_CHARS,
	MAX_PROJECT_TITLE_CHARS,
	MAX_PROJECTS_PER_USER,
	MAX_RELEASE_ASSET_BYTES,
	MAX_RELEASE_ASSET_NAME_CHARS,
	MAX_RELEASE_NAME_CHARS,
	MAX_RELEASE_TAG_CHARS,
	MAX_REPO_DESCRIPTION_CHARS,
	MAX_REPO_HOMEPAGE_CHARS,
	MAX_REPO_TOPIC_CHARS,
	MAX_REPO_TOPICS,
	MAX_REQUIRED_APPROVING_REVIEWS,
	MAX_REQUIRED_STATUS_CONTEXTS,
	MAX_REVIEWERS_PER_REQUEST,
	MAX_SIGNING_KEY_TITLE_CHARS,
	MAX_SSH_SIGNING_KEY_CHARS,
	MAX_STATUSES_PER_CONTEXT,
	MAX_STORAGE_NAME_LENGTH,
	MAX_THREAD_TITLE_CHARS,
	MAX_WEBHOOK_EVENTS,
	MAX_WEBHOOK_SECRET_CHARS,
	MAX_WEBHOOK_URL_CHARS,
} from "@pushstack/api-contract/limits";

export {
	MAX_ASSIGNEES,
	MAX_BODY_CHARS,
	MAX_BRANCH_PROTECTION_PATTERN_CHARS,
	MAX_BRANCH_PROTECTION_RULES_PER_REPO,
	MAX_CHECK_RUNS_PER_COMMIT,
	MAX_COMMIT_MESSAGE_CHARS,
	MAX_GIST_COMMENT_BODY_CHARS,
	MAX_GIST_DESCRIPTION_CHARS,
	MAX_GIST_FILE_NAME_CHARS,
	MAX_GIST_FILES,
	MAX_GPG_KEY_CHARS,
	MAX_HOOKS_PER_EVENT,
	MAX_LABEL_DESCRIPTION_CHARS,
	MAX_LABEL_NAME_CHARS,
	MAX_LABELS_PER_THREAD,
	MAX_MILESTONE_DESCRIPTION_CHARS,
	MAX_MILESTONE_TITLE_CHARS,
	MAX_ORG_BLOG_CHARS,
	MAX_ORG_DESCRIPTION_CHARS,
	MAX_ORG_EMAIL_CHARS,
	MAX_ORG_LOCATION_CHARS,
	MAX_ORG_NAME_CHARS,
	MAX_ORG_TWITTER_CHARS,
	MAX_PROJECT_DESCRIPTION_CHARS,
	MAX_PROJECT_FIELD_NAME_CHARS,
	MAX_PROJECT_FIELDS,
	MAX_PROJECT_FILTER_CHARS,
	MAX_PROJECT_ITEMS,
	MAX_PROJECT_OPTION_NAME_CHARS,
	MAX_PROJECT_SINGLE_SELECT_OPTIONS,
	MAX_PROJECT_TEXT_VALUE_CHARS,
	MAX_PROJECT_TITLE_CHARS,
	MAX_PROJECTS_PER_USER,
	MAX_RELEASE_ASSET_BYTES,
	MAX_RELEASE_ASSET_NAME_CHARS,
	MAX_RELEASE_NAME_CHARS,
	MAX_RELEASE_TAG_CHARS,
	MAX_REPO_DESCRIPTION_CHARS,
	MAX_REPO_HOMEPAGE_CHARS,
	MAX_REPO_TOPIC_CHARS,
	MAX_REPO_TOPICS,
	MAX_REQUIRED_APPROVING_REVIEWS,
	MAX_REQUIRED_STATUS_CONTEXTS,
	MAX_REVIEWERS_PER_REQUEST,
	MAX_SIGNING_KEY_TITLE_CHARS,
	MAX_SSH_SIGNING_KEY_CHARS,
	MAX_STATUSES_PER_CONTEXT,
	MAX_STORAGE_NAME_LENGTH,
	MAX_THREAD_TITLE_CHARS,
	MAX_WEBHOOK_EVENTS,
	MAX_WEBHOOK_SECRET_CHARS,
	MAX_WEBHOOK_URL_CHARS,
};

/**
 * The maxima the write paths enforce.
 *
 * Each of these bounds something an authenticated caller controls that is
 * persisted — a git object, a Postgres row — or bounds how much history one
 * request may walk. They are not formatting preferences: without them the only
 * limit on a commit message, an issue body or a page offset is the platform's
 * request-body size, which is a much larger number than any of these and says
 * nothing about how much storage or CPU one request may consume.
 *
 * The upload bound is shared with the browser (`upload.tsx`), so what the UI
 * warns about and what the server accepts can't drift apart.
 */

export const MAX_WEB_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Where the browser starts warning about an upload's size. Deliberately *below*
 * {@link MAX_WEB_UPLOAD_BYTES}: a warning that fires at the size the server
 * rejects is not a warning, it is the error message. `limits.test.ts` asserts
 * the ordering so the two cannot cross.
 */
export const UPLOAD_WARNING_BYTES = 10 * 1024 * 1024;

/**
 * What git storage accepts, sized so a Worker isolate (128 MiB) can serve it:
 * packs are streamed and read by range, never held whole, so only one object
 * and one upload part are in memory at a time. Each is enforced where the
 * bytes arrive — a push is cut off at `MAX_PUSH_BYTES` as it streams in — and
 * the client sees the reason as `remote: error: …`.
 */
/** One push (the pack, as sent). */
export const MAX_PUSH_BYTES = 32 * 1024 * 1024;
/** Everything one push may inflate to: bounds CPU against a zip bomb. */
export const MAX_PUSH_INFLATED_BYTES = 256 * 1024 * 1024;
/** Packed bytes one repository (and, separately, its wiki) may hold. */
export const MAX_REPO_BYTES = 100 * 1024 * 1024;
/** Objects one repository (and, separately, its wiki) may hold. */
export const MAX_REPO_OBJECTS = 20_000;
/** One git object, after delta resolution. */
export const MAX_GIT_OBJECT_BYTES = 32 * 1024 * 1024;
/** A clone or fetch request is a list of wants and haves, never a pack. */
export const MAX_UPLOAD_PACK_REQUEST_BYTES = 8 * 1024 * 1024;

/**
 * Largest object the raw file route will serve. That endpoint answers from
 * memory, so a file reaching it is a file held in the Worker's heap: the cap is
 * the largest git object storage accepts. Above it the honest answer is
 * `git clone` (see `apps/docs/content/docs/internals/security.md`).
 */
export const MAX_RAW_BYTES = MAX_GIT_OBJECT_BYTES;

/**
 * Bounds of one source archive (zipball/tarball). The archive streams, so
 * these cap work, not memory: entries (files, symlinks and directories; also
 * keeps every zip offset in 32 bits) and the uncompressed bytes of all files.
 * Above them the answer is `git clone`.
 */
export const MAX_ARCHIVE_ENTRIES = 50_000;
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
/**
 * Release assets are uploaded through the Worker in parts into an R2 multipart
 * upload, finalized (verified against the declared size) afterwards, up to
 * `MAX_RELEASE_ASSET_BYTES`. GitHub's own limit is 2 GiB per asset.
 */
export const MAX_RELEASE_ASSETS = 1000;
/** Longest path (UTF-8 bytes) an archive entry may have. */
export const MAX_ARCHIVE_PATH_BYTES = 4096;

/**
 * Offset a list endpoint accepts. A commit page's walk depth is `limit + skip`,
 * so this is also the bound on how much history one request can be made to
 * traverse — deep enough for any pagination the UI offers, small enough that
 * the walk stays a bounded amount of work.
 */
export const MAX_LIST_SKIP = 10_000;

/**
 * The deepest history walk a validated list request can imply — the library
 * reads `limit + skip` commits for one page, so this is what
 * {@link MAX_LIST_SKIP} plus the largest `limit` comes to. Kept as a bound to
 * apply at the call into the git layer, so a future caller that bypassed the
 * input validation still can't ask for an unbounded walk.
 */
export const MAX_HISTORY_WALK = MAX_LIST_SKIP + 100;

/** Tree entries the file finder (`t`) lists before it says it was cut short. */
export const MAX_FINDER_PATHS = 20_000;

/** Rows per page of the web branches and tags lists. */
export const REF_PAGE_SIZE = 20;
/** The last branches or tags page {@link MAX_LIST_SKIP} reaches. */
export const MAX_REF_PAGE = Math.floor(MAX_LIST_SKIP / REF_PAGE_SIZE) + 1;

/** Items per page of a project's table and board. */
export const PROJECT_ITEM_PAGE_SIZE = 50;
/** The last project item page {@link MAX_LIST_SKIP} reaches. */
export const MAX_PROJECT_ITEM_PAGE =
	Math.floor(MAX_LIST_SKIP / PROJECT_ITEM_PAGE_SIZE) + 1;

/**
 * The most base64 characters that can decode to `byteLength` bytes — an exact
 * ceiling for validating an encoded payload before decoding it, so an oversized
 * upload is rejected without ever allocating the decoded bytes.
 */
export function maxBase64CharsForBytes(byteLength: number): number {
	return 4 * Math.ceil(byteLength / 3);
}

export const MAX_API_BODY_BYTES = 1024 * 1024;

/**
 * A diff or patch the REST API renders (commit, compare and pull request media
 * types). The app returns 406 above this cap to bound the body held in the
 * Worker before streaming. The larger git-fs-s3 budget (10 MiB of blob input)
 * bounds the diff computation.
 */
export const MAX_API_DIFF_BYTES = 4_000_000;

/** The `query` of `Repository.labels`: a name or description search term. */
export const MAX_LABEL_SEARCH_CHARS = 100;
/**
 * Per-repository collections a writer can grow without limit otherwise: each
 * one is listed whole by some reader. Creating past a cap is a 422.
 */
export const MAX_LABELS_PER_REPOSITORY = 1000;
export const MAX_MILESTONES_PER_REPOSITORY = 1000;
export const MAX_RELEASES_PER_REPOSITORY = 1000;
export const MAX_COLLABORATORS_PER_REPOSITORY = 1000;

/** GitHub's per-repository discussion category limit, and its field lengths. */
export const MAX_DISCUSSION_CATEGORIES_PER_REPOSITORY = 25;
export const MAX_DISCUSSION_CATEGORY_NAME_CHARS = 50;
export const MAX_DISCUSSION_CATEGORY_DESCRIPTION_CHARS = 200;
export const MAX_DISCUSSION_CATEGORY_SLUG_CHARS = 50;
export const MAX_DISCUSSION_CATEGORY_EMOJI_CHARS = 32;

/** Wiki pages are a git tree: one page name is a path segment. */
export const MAX_WIKI_PAGES = 1000;
/** Revisions one wiki page history lists, newest first (GitHub's page size). */
export const MAX_WIKI_HISTORY_PAGE_SIZE = 30;
export const MAX_WIKI_PAGE_NAME_CHARS = 255;
/**
 * A page larger than this renders a "clone it" notice instead: the bytes were
 * pushed by git, which has no such cap, so the web view cannot assume the
 * editor's limit held.
 */
export const MAX_WIKI_RENDER_BYTES = 512 * 1024;
/** What the web editor accepts for one page; a git push may exceed it. */
export const MAX_WIKI_PAGE_CHARS = 65_536;

/** GitHub's search query cap, defined once in the API contract. */
export { MAX_SEARCH_QUERY_CHARS } from "@pushstack/api-contract/limits";

/** GitHub ignores a CODEOWNERS file over 3 MB; so do we. */
export const MAX_CODEOWNERS_BYTES = 3 * 1024 * 1024;

/**
 * A review comment's diff path. A git path is far shorter than this in
 * practice; the bound exists so an unvalidated-looking path can't be persisted
 * as an unbounded string.
 */
export const MAX_REVIEW_PATH_CHARS = 4096;

/** Review comments (line comments and replies) one pull request holds. */
export const MAX_REVIEW_COMMENTS_PER_PULL_REQUEST = 2000;

/** A template query parameter names one file in ISSUE_TEMPLATE. */
export const MAX_TEMPLATE_FILENAME_CHARS = 255;
/** Bounds on default-branch issue and pull request template discovery. */
export const MAX_TEMPLATE_FILES = 50;
export const MAX_TEMPLATE_FILE_BYTES = 65_536;
export const MAX_TEMPLATE_TOTAL_BYTES = 256_000;

/** Delivery history and one outbound attempt: GitHub's own receiver timeout is 10 s. */
export const MAX_WEBHOOK_DELIVERIES_PER_HOOK = 200;
export const MAX_WEBHOOK_STORED_PAYLOAD_BYTES = 512 * 1024;
export const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;
export const MAX_WEBHOOK_DELIVERY_MS = 10_000;
export const MAX_WEBHOOK_RETRY_DELAY_MS = 2_000;
/** GitHub's documented payload cap: a larger event is not delivered or logged. */
export const MAX_WEBHOOK_PAYLOAD_BYTES = 25 * 1024 * 1024;
/** Commits one push payload lists (GitHub's cap), newest last. */
export const MAX_WEBHOOK_COMMITS = 20;
/** Open pull requests one branch update synchronizes (one `pull_request` event each). */
export const MAX_WEBHOOK_PR_SYNCHRONIZATIONS = 100;
/** File paths one commit in a push payload lists; a larger diff lists none. */
export const MAX_WEBHOOK_COMMIT_FILES = 300;

/**
 * Bytes a fork may copy: its parent's whole git prefix, which a repository
 * cannot grow past {@link MAX_REPO_BYTES}. The copy streams object by object
 * inside one request (no background workers), so its time grows with the source.
 */
export const MAX_FORK_COPY_BYTES = MAX_REPO_BYTES;

/**
 * What one request may copy between repositories of a fork network (sync a
 * fork, a pull request from a fork): the missing objects are streamed into one
 * pack, bounded by what a repository may hold.
 */
export const MAX_IMPORT_OBJECTS = MAX_REPO_OBJECTS;
export const MAX_IMPORT_BYTES = MAX_REPO_BYTES;

export const MAX_TOKEN_NAME_CHARS = 100;

/** Device flow (`/login/device/code`): the client id a device code is bound to. */
export const MAX_DEVICE_CLIENT_ID_CHARS = 100;
/** Device flow: a user code typed on the approval page, before normalizing. */
export const MAX_DEVICE_USER_CODE_CHARS = 64;
/** Device flow: a form or JSON body on the device endpoints (a few short fields). */
export const MAX_DEVICE_REQUEST_BYTES = 8 * 1024;
/** OAuth apps (/settings/developers): the name a user gives an app. */
export const MAX_OAUTH_APP_NAME_CHARS = 100;
/** OAuth apps: registrations one user may hold at once. */
export const MAX_OAUTH_APPS_PER_USER = 100;
/** OAuth authorization: the `scope` a client asks for (GitHub scope names). */
export const MAX_OAUTH_SCOPE_CHARS = 1000;
/** OAuth apps: the registered redirect URI (also the longest one accepted). */
export const MAX_OAUTH_CALLBACK_URL_CHARS = 2048;
/** OAuth authorization: the `state` a client sends, echoed back unchanged. */
export const MAX_OAUTH_STATE_CHARS = 1000;
/** OAuth token exchange: the client id and secret a client presents. */
export const MAX_OAUTH_CLIENT_ID_CHARS = 100;
export const MAX_OAUTH_CLIENT_SECRET_CHARS = 100;
/** OAuth token exchange: the authorization code a client presents. */
export const MAX_OAUTH_CODE_CHARS = 100;

/** GitHub documents no bound on a user's gists; matches the other per-owner caps. */
export const MAX_GISTS_PER_USER = 1000;
/** GitHub's per-file API truncation threshold: a larger blob is sent partially. */
export const MAX_GIST_INLINE_CONTENT_BYTES = 1024 * 1024;
/**
 * Aggregate inline content budget for one gist response, leaving room for
 * metadata and JSON encoding. Content past the budget is marked `truncated`
 * and remains downloadable from its raw URL.
 */
export const MAX_GIST_INLINE_RESPONSE_BYTES = 4_000_000;
/** Target serialized size for a page of thread comments. */
const RESPONSE_BUDGET_BYTES = 4_000_000;

/**
 * Serialized bytes a maximum-length comment can take, worst case. A body is
 * counted in characters ({@link MAX_BODY_CHARS}), but JSON spends up to 6 bytes
 * on one (a control character as `\u00XX`) and UTF-8 up to 3 on a CJK one, so
 * the bound is `MAX_BODY_CHARS * 6`, not `* 1`. The 1,000 is a generous
 * allowance for the author, timestamps and keys of the row around the body.
 */
const MAX_COMMENT_RESPONSE_BYTES = MAX_BODY_CHARS * 6 + 1_000;

/**
 * The most items a thread read (comments or timeline events) may ask for:
 * `floor(4,000,000 / (65,536 * 6 + 1,000))` = 10 comments of 394,216 bytes
 * each, bounding the page's serialized size in the Worker.
 */
export const MAX_THREAD_PAGE_SIZE = Math.floor(
	RESPONSE_BUDGET_BYTES / MAX_COMMENT_RESPONSE_BYTES,
);

/** Items one thread read returns when it doesn't say; also the UI's page. */
export const THREAD_PAGE_SIZE = MAX_THREAD_PAGE_SIZE;

export const MAX_SIGNING_KEYS_PER_USER = 50;

/** Commits whose verification one process remembers; key changes clear it. */
export const MAX_VERIFICATION_CACHE_ENTRIES = 5_000;

/** Bound the work of autolinking thread references in one rendered text. */
export const MAX_THREAD_REFERENCES = 64;
