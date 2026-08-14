/**
 * Limits for document content, and the page size for the list endpoint.
 *
 * Kept in one file because three separate places have to agree on them: the DTOs
 * that enforce them, the OpenAPI descriptions that document them, and the tests
 * that probe the boundary.
 */

/** Long enough for a real page title, short enough to render in a list. */
export const MAX_TITLE_LENGTH = 200;

/**
 * ~100k characters is roughly 25k tokens — a genuinely long document, and still
 * a bounded chunking and embedding job in M3. `JSON_BODY_LIMIT` sits above this
 * deliberately so exceeding it is a 400 naming the field, not a parser-level 413
 * (see src/common/body-limits.ts).
 */
export const MAX_CONTENT_LENGTH = 100_000;

export const DEFAULT_PAGE_SIZE = 20;

/**
 * The list omits `content`, so a page is small — but this still bounds the work a
 * single request can ask the database for.
 */
export const MAX_PAGE_SIZE = 100;

/**
 * Longest accepted `?q=`. Matched to the title limit because that is the only
 * field searched — a query longer than the longest possible title can only ever
 * match nothing, so accepting one just buys an unbounded `ILIKE` pattern.
 */
export const MAX_SEARCH_LENGTH = MAX_TITLE_LENGTH;

/**
 * Documents one organization may hold.
 *
 * The gap this closes is cost, not storage: every document becomes a paid
 * embedding call in M3, and until now any member of any organization could create
 * them without bound. `Organization.plan` exists and is unused, so this is a
 * single ceiling rather than a per-plan table — the shape to grow into, not the
 * final policy.
 *
 * **Exceeding it is 402, and specifically not 403.** 403 on an org-scoped route
 * already means "you are not a member of this organization", which the frontend
 * handles by redirecting to the org picker — so answering a quota with 403 would
 * eject the user from an organization they belong to and blame it on membership.
 * 402 cannot be confused with anything else here.
 */
export const MAX_DOCUMENTS_PER_ORG = 1_000;

/**
 * Write-rate ceilings, per minute, on top of the global 100/min.
 *
 * **What the quota above does not cover.** `MAX_DOCUMENTS_PER_ORG` caps how many
 * documents exist, so it caps the *initial* embedding spend. It says nothing
 * about edits — and every content change resets `embeddingStatus` to `PENDING`,
 * which is a fresh Gemini call once M3 has a worker. Without a write limit, one
 * member alternating two bodies on a single document could enqueue embedding work
 * at the global rate, indefinitely, against a quota that never rises. The
 * ceiling on documents is not a ceiling on cost.
 *
 * These are the second of two layers, and the weaker one: the throttler is keyed
 * per IP and its counters are per process, so N replicas mean N× the limit. The
 * layer that actually bounds the spend is M3 keying its queue job on
 * `documentId`, so re-queuing a document *replaces* its pending job rather than
 * adding another. Rate limiting makes abuse slow; job coalescing makes ordinary
 * rapid editing cheap.
 *
 * Sized to be invisible to a person and awkward for a script. Updates get the
 * looser limit because saving repeatedly while writing is normal behaviour;
 * creating twenty documents in a minute is not.
 */
export const DOCUMENT_CREATE_RATE_LIMIT = { limit: 20, ttl: 60_000 };
export const DOCUMENT_UPDATE_RATE_LIMIT = { limit: 40, ttl: 60_000 };
