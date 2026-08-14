/** Tunables for the embedding pipeline, in one place so they can be argued about. */

/**
 * The size a chunk aims for, in estimated tokens.
 *
 * The trade-off runs in both directions and there is no universally right answer.
 * Small chunks embed a single idea cleanly and retrieve precisely, but a question
 * whose answer spans two paragraphs matches neither half well. Large chunks carry
 * their own context but dilute it — a 2,000-token chunk about twelve things is
 * close to nothing in particular, because the vector is an average.
 *
 * ~500 tokens is a couple of paragraphs: long enough to state a complete point,
 * short enough that the point still dominates the vector.
 */
export const TARGET_CHUNK_TOKENS = 500;

/**
 * How much of the previous chunk's tail is repeated at the head of the next one.
 *
 * Chunk boundaries are guesses, and the one thing a guess can do is land in the
 * middle of the sentence that answers the question. Overlap makes that survivable:
 * the sentence appears intact in one of the two chunks. The cost is honest —
 * roughly 12% more vectors to store, embed, and search — which is the price of not
 * losing an answer to an arbitrary cut.
 */
export const CHUNK_OVERLAP_TOKENS = 60;

/**
 * Hard ceiling for a single chunk, including its heading prefix.
 *
 * `gemini-embedding-001` accepts 8,192 input tokens, so this sits an order of
 * magnitude below the limit. That margin is deliberate: `estimateTokens` is an
 * approximation, and the failure it protects against is a whole document's
 * embedding job erroring out because one indivisible block — a long table, a
 * minified blob inside a code fence — came in heavier than estimated.
 */
export const MAX_CHUNK_TOKENS = 1000;

/** BullMQ queue name. One queue, one job type. */
export const EMBEDDING_QUEUE = 'embeddings';

/** The job that embeds a single document. */
export const EMBED_DOCUMENT_JOB = 'embed-document';

/**
 * The periodic sweep that re-queues work the happy path lost.
 *
 * Shares the embedding queue rather than having its own. One queue means one
 * worker, one connection and one place to look, and the sweep is a handful of
 * indexed queries — the cost of it briefly occupying a concurrency slot is far
 * smaller than the cost of a second queue to reason about.
 */
export const RECONCILE_JOB = 'reconcile';

/**
 * How many documents are embedded at once.
 *
 * Low on purpose. The bottleneck is not this process — it is the Gemini account's
 * rate limit, which is shared across every tenant. Raising concurrency past what
 * the quota allows does not make embedding faster; it converts successful calls
 * into 429s, which then consume the retry budget and turn a slow queue into a
 * failing one.
 */
export const EMBEDDING_WORKER_CONCURRENCY = 2;

/**
 * Retries for a failed embedding job, with exponential backoff.
 *
 * Three is chosen against the failure being retried: a rate limit or a transient
 * 5xx clears in seconds, and anything that survives three attempts with backoff is
 * not transient — it is a bad API key, a malformed document, or an outage, none of
 * which a fourth attempt fixes. The document is left FAILED, which is a state a
 * human can see and act on, rather than a job retrying forever in the background.
 */
export const EMBEDDING_JOB_ATTEMPTS = 3;
export const EMBEDDING_JOB_BACKOFF_MS = 5_000;

/**
 * How long a document may sit in PROCESSING before the reconciler assumes the
 * worker holding it died and returns it to PENDING.
 *
 * Must comfortably exceed the worst realistic embed time for one document, or the
 * sweep will reset jobs that are merely slow and cause duplicate work. Ten minutes
 * against a job that normally takes seconds is deliberate slack.
 */
export const PROCESSING_STALE_AFTER_MS = 10 * 60 * 1000;

/** How often the reconciler runs. */
export const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

/** Documents the reconciler will re-enqueue in a single pass. */
export const RECONCILE_BATCH_SIZE = 50;

/**
 * Separator between the heading path and the chunk body.
 *
 * Each chunk is embedded with the headings it lives under, because a chunk reading
 * "submit it before the 15th" is unretrievable on its own — the vector has no idea
 * what "it" is. Prefixing "Onboarding › Payroll" puts the subject back into the
 * text being embedded, which is the cheapest retrieval improvement available here.
 */
export const HEADING_PATH_SEPARATOR = ' › ';
