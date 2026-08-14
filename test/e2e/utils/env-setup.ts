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
