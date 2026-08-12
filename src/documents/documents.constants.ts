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
