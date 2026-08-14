/**
 * Environment that must be set before any application module is *imported*, not
 * merely before the app is created.
 *
 * `EmbeddingsModule` decides whether to register the BullMQ processor in a
 * module-level constant, which is evaluated when the class is first imported.
 * Setting the variable inside `createTestApp()` is too late: ES imports are
 * hoisted, so `import { AppModule }` at the top of the test helper has already
 * run by then, with the worker enabled.
 *
 * That is not a hypothetical ordering concern — it is how this failed. Setting it
 * in `createTestApp` left a live worker consuming the same queue the suite writes
 * to, so documents created over HTTP were embedded concurrently and assertions
 * about their embedding state raced a background job. The symptom was
 * intermittent `PROCESSING` where `READY` or `PENDING` was expected, which reads
 * like a bug in the pipeline rather than in the test setup.
 *
 * Jest runs `setupFiles` before the test file and its imports are evaluated,
 * which is early enough.
 */
process.env.EMBEDDING_WORKER_ENABLED = 'false';

/**
 * Run the suite's queue on a different Redis database from everything else.
 *
 * Switching the worker off above only disables the worker *this process* would
 * start. It says nothing about other processes on the machine, and there is
 * reliably one: `npm run start:dev`, which defaults `EMBEDDING_WORKER_ENABLED` to
 * true and therefore sits consuming the very same `embeddings` queue on the very
 * same Redis. Documents the tests create over HTTP enqueue a job, the dev server
 * picks it up, and their embedding state moves — to `PROCESSING`, then `READY` —
 * while the assertions expect `PENDING`.
 *
 * That is not theoretical. It is why this file exists at all (see above), and it
 * came back the moment the suite grew slow enough to widen the window: `reembed`
 * answering `409` because a document was mid-flight in a worker belonging to a
 * process nobody was thinking about. The symptom is intermittent and reads like a
 * pipeline bug.
 *
 * Databases 0 and 1 on one Redis are separate keyspaces, so the two queues cannot
 * see each other. This is the property the suite actually needs — it should not
 * depend on whether someone happens to have the dev server running.
 */
const TEST_REDIS_DB = '1';
const redisUrl = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
redisUrl.pathname = `/${TEST_REDIS_DB}`;
process.env.REDIS_URL = redisUrl.toString();
