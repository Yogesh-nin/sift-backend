/**
 * One file, for the same reason `documents.constants.ts` is one file: the DTO
 * validators, the OpenAPI descriptions and the tests all have to agree on these
 * numbers, and three copies of "50" is how they stop agreeing.
 */

/** Hits returned when the caller doesn't ask for a specific number. */
export const DEFAULT_SEARCH_LIMIT = 10;

/**
 * Ceiling on `?limit=`.
 *
 * Not a performance limit so much as a relevance one — a ranked list past a few
 * dozen entries is noise, and the whole point of an approximate index is that it
 * stops looking once it has found enough. M5's RAG retrieval sits well under this.
 */
export const MAX_SEARCH_RESULTS = 50;

/**
 * A query is a question, not a document.
 *
 * The model accepts far more than this (8,192 tokens), so this is a cost and
 * abuse bound rather than a technical one: nothing that reads like a search
 * query approaches 1,000 characters, and pasting a whole document in as a
 * "query" is a way to spend embedding quota, not a way to search.
 */
export const MAX_QUERY_LENGTH = 1_000;

/**
 * Per-minute ceiling, on top of the global 100/min.
 *
 * **Every search is a paid Gemini call.** Unlike the document write limits, there
 * is no quota behind this one — `MAX_DOCUMENTS_PER_ORG` bounds how much *content*
 * exists, and nothing bounds how many times it is queried. Reading is the cheap
 * operation everywhere else in this API and the expensive one here.
 *
 * Same caveat as the document limits: the throttler is keyed per IP with
 * per-process counters, so N replicas mean N× this. It makes abuse slow, not
 * impossible. Sized to be invisible to a person typing questions.
 */
export const SEARCH_RATE_LIMIT = { limit: 30, ttl: 60_000 };

/**
 * The setting this whole milestone turns on — see D-71.
 *
 * pgvector's HNSW index applies `WHERE` clauses *after* walking its candidate
 * list, so `WHERE "orgId" = $1 ORDER BY embedding <=> $2 LIMIT 10` can return
 * fewer than ten rows — or none — for a small tenant in a large corpus, while
 * that tenant has perfectly good matches sitting in the table. Iterative scan
 * makes the index keep going until the LIMIT is genuinely satisfied.
 *
 * **`strict_order`, not `relaxed_order`.** Relaxed is faster and may return rows
 * slightly out of distance order. We return a `score` beside every hit, so
 * out-of-order results are *visible* in the response as a lower score ranked
 * above a higher one — an API that contradicts itself. The extra latency buys an
 * ordering the client can trust.
 */
export const HNSW_ITERATIVE_SCAN = 'strict_order';

/**
 * Size of the HNSW candidate list. pgvector's default is 40.
 *
 * Raised because every one of our queries carries a tenant filter, and the
 * candidate list is built *before* that filter is applied: a wider list is what
 * makes it likely that enough of the candidates survive filtering. Iterative
 * scan handles the case where they don't, but paying for a second iteration on
 * every query would be worse than starting wider.
 *
 * Must never be below the query's `LIMIT` — asking for more rows than the
 * candidate list holds is asking the index to fail. `efSearchFor` enforces that
 * rather than leaving it to whoever next changes one of these numbers.
 */
export const HNSW_EF_SEARCH = 100;

/**
 * Hard ceiling on how many tuples one iterative scan will visit. pgvector's
 * default is 20,000; it is set explicitly so the worst case is a number stated
 * here rather than one inherited from the extension.
 *
 * This is what stops the D-71 fix becoming its own problem: without a bound, a
 * search by a tenant with *no* good matches in a large shared corpus degrades
 * into scanning the table, because the index keeps iterating looking for rows
 * that survive the filter and there aren't any. Bounded, that query returns
 * fewer results than asked for — which is the honest answer.
 */
export const HNSW_MAX_SCAN_TUPLES = 20_000;

/** The candidate list must be at least as large as the number of rows wanted. */
export function efSearchFor(limit: number): number {
  return Math.max(HNSW_EF_SEARCH, limit);
}

/**
 * How long Postgres will let the similarity query run before cancelling it.
 *
 * There was always a ceiling here — it just belonged to Prisma, whose interactive
 * transactions time out after 5s by default, and which reports that as
 * `P2028: Transaction API error`. That is a bad way to learn about a slow query:
 * the message is about transaction bookkeeping, it arrives *after* the work has
 * been done and thrown away, and it says nothing about which statement was
 * responsible.
 *
 * **This number must stay strictly below `SEARCH_TRANSACTION_TIMEOUT_MS`**, and
 * that ordering is the entire point of setting it. Whichever timeout fires first
 * decides what the failure looks like: Postgres cancelling the statement gives
 * `57014 canceling statement due to statement timeout`, which names the query and
 * frees the connection immediately. Prisma expiring the transaction gives a
 * generic API error. The two are a race, and this constant fixes the winner.
 *
 * Four seconds against a query measured at ~1.3ms on a 2,000-chunk tenant is
 * roughly three thousand times the observed cost — it exists for the pathological
 * case `hnsw.max_scan_tuples` permits, not for ordinary work.
 */
export const SEARCH_STATEMENT_TIMEOUT_MS = 4_000;

/**
 * Prisma's ceiling on the whole transaction, set explicitly rather than inherited.
 *
 * Above the statement timeout on purpose (see above), so it only fires if
 * something outside the query itself has gone wrong.
 */
export const SEARCH_TRANSACTION_TIMEOUT_MS = 8_000;

/**
 * How long to wait for a connection from the pool before giving up.
 *
 * Prisma's default is 2s. Search is the most likely endpoint to queue behind a
 * busy pool — it is the only read that holds a transaction — and a request that
 * waited two seconds and then failed has spent the latency *and* returned
 * nothing. Failing at 5s is not better for that request, but it is better for the
 * ones behind it, because `P2024` here is mapped to a 503 the client can retry
 * rather than a 500 it cannot interpret.
 */
export const SEARCH_TRANSACTION_MAX_WAIT_MS = 5_000;
