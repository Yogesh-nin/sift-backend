/** Tunables for the RAG chat pipeline, in one place so they can be argued about. */

/**
 * The generation model.
 *
 * Flash rather than Pro, and the reason is what the model is actually being asked
 * to do. Grounded question-answering over passages that have already been
 * retrieved is not a reasoning-heavy task — the retrieval did the hard part, and
 * the remaining job is to read a handful of paragraphs and restate what they say.
 * Pro is better at synthesis across many sources and at genuinely refusing, but
 * every chat turn is a paid call on a portfolio project that gets demonstrated
 * repeatedly, and time-to-first-token is the number a streaming UI is judged on.
 *
 * **Not `gemini-2.5-flash`, which was the original choice and does not work.** It
 * is still listed by `GET /v1beta/models` and still returns `generateContent` in
 * its `supportedGenerationMethods`, but calling it answers `404: no longer
 * available to new users`. Worth recording twice over: the model listing is not a
 * capability check for a given key, and this was caught only because M5 was
 * verified against the real API rather than against the fake provider the test
 * suite uses. `3.7-flash` was measured as the quickest of the working Flash
 * models on this key (1.1s to a trivial completion, against 1.3s for 3.5 and 3.0s
 * for 3.6).
 *
 * A pinned version rather than the `gemini-flash-latest` alias, which also works.
 * An alias silently changes the model underneath a prompt that was tuned and
 * verified against a specific one, and the grounding behaviour in
 * `build-prompt.ts` is exactly the kind of thing that shifts between versions.
 *
 * Deliberately a constant rather than an environment variable, for the same
 * reason: model choice changes prompt behaviour, so it is a code change that
 * should be tested, not a deployment knob that can differ between environments.
 */
export const CHAT_MODEL = 'gemini-3.7-flash';

/**
 * Sampling temperature.
 *
 * Low, not zero. The answer must follow the retrieved passages rather than
 * invent, which argues for zero; but zero also makes the model maximally likely
 * to fall into a repetition loop when the context is thin, which is precisely
 * the case where the desired behaviour is a clean "I don't know". 0.2 keeps it
 * grounded while leaving it enough freedom to phrase a refusal naturally.
 */
export const CHAT_TEMPERATURE = 0.2;

/**
 * Ceiling on a single answer.
 *
 * Not a quality setting — a cost and latency bound. An answer grounded in at most
 * {@link RAG_CHUNK_LIMIT} passages has no legitimate reason to run longer than
 * this, so hitting it means the model is rambling and the user is paying for it
 * one token at a time over a connection they are watching.
 */
export const CHAT_MAX_OUTPUT_TOKENS = 1200;

/**
 * How many chunks are retrieved and offered to the model as context.
 *
 * The trade-off is not "more context is better". Every extra passage costs input
 * tokens on every turn, and past a point it actively hurts: an irrelevant passage
 * sitting in the context window is something the model can pattern-match onto,
 * and the measured similarity floor (D-74) means the 8th-ranked chunk in a small
 * corpus may be entirely unrelated text that still scored 0.55.
 *
 * Six is enough for an answer spanning two or three documents, which is the case
 * this feature exists for.
 */
export const RAG_CHUNK_LIMIT = 6;

/**
 * Token budget for the conversation history replayed on each turn.
 *
 * History is what makes "what about for contractors?" a meaningful question, so
 * it cannot be dropped — but it grows without bound while the retrieved context
 * does not, so an old conversation would eventually cost more per turn than the
 * documents it is about. Older turns are dropped first; see `selectHistory`.
 *
 * Measured in the same estimated tokens the chunker uses, so a CJK conversation
 * is budgeted honestly rather than at a quarter of its real cost (D-63).
 */
export const HISTORY_TOKEN_BUDGET = 1500;

/**
 * Hard cap on turns in one session.
 *
 * A conversation is a bounded thing; a session that has run 200 turns is not a
 * conversation, it is a client that never called `POST /sessions` again. The cap
 * keeps the transcript endpoint's response bounded without paginating it, and
 * bounds the worst case for history selection.
 *
 * Answered with 409 rather than 402: unlike the document quota (D-56) this is not
 * a plan limit that buying more would raise, it is a property of this session, and
 * the fix is to start a new one.
 */
export const MAX_TURNS_PER_SESSION = 200;

/**
 * Longest question accepted, in characters.
 *
 * A question is a question. Anything longer is a document, and this API already
 * has somewhere to put those — where it will be chunked and embedded rather than
 * pasted into a prompt whole.
 */
export const MAX_QUESTION_LENGTH = 4000;

/** Longest session title accepted from a client on rename. */
export const MAX_SESSION_TITLE_LENGTH = 200;

/**
 * How much of the first question becomes the auto-generated title.
 *
 * Derived rather than asked for, and derived from the *question* rather than
 * generated by a second model call: a title is worth zero extra latency on the
 * first turn and zero extra spend on every session.
 */
export const DERIVED_TITLE_MAX_LENGTH = 80;

/**
 * Per-minute ceiling on asking a question.
 *
 * The tightest limit in the application, and the arithmetic is the argument: one
 * turn is an embedding call plus a generation call, and generation is the most
 * expensive request this API can be made to issue. The global 100/min prices none
 * of that in — it was sized for reads.
 */
export const CHAT_ASK_RATE_LIMIT = { limit: 10, ttl: 60_000 };

/** Default page size for the session list. */
export const DEFAULT_SESSION_PAGE_SIZE = 20;

/** Ceiling on `limit` for the session list. */
export const MAX_SESSION_PAGE_SIZE = 100;
