-- Chunks get an explicit position within their document.
--
-- Until now the only thing ordering `chunks` was `createdAt`, which cannot do the
-- job: the embedding worker writes a document's chunks in one batch, so many rows
-- land inside the same clock tick and their relative order is whatever the planner
-- returned. "Chunk 3" was not a fact the database could answer.
--
-- That matters for three separate reasons, and only the first is cosmetic:
--
--   1. GET .../documents/:id/chunks exists to show how a document was split. A
--      listing that cannot state the order is not showing the split.
--   2. Re-chunking on edit is a delete-then-insert. "Did re-chunking silently
--      reorder things" is only answerable against a stored ordinal.
--   3. M5's RAG prompt assembles retrieved chunks into context. Adjacent chunks
--      read as continuous prose and overlap at their seams; presenting them out of
--      order hands the model a subtly scrambled document, which degrades answers
--      without failing anything.
--
-- Hand-written and applied with `prisma migrate deploy`, as always: `migrate dev`
-- cannot see chunks_embedding_hnsw_idx and would emit a DROP INDEX for it as drift.

-- Added nullable first, then backfilled, then constrained. The table is empty today
-- so the backfill is a no-op — it is written anyway so this migration is correct if
-- it is ever replayed somewhere holding rows, which is the same reason the orgId
-- backfill in 20260811120000_add_chunk_org_id exists.
ALTER TABLE "chunks" ADD COLUMN "chunkIndex" INTEGER;

-- (createdAt, id) is the best available reconstruction of the original order for
-- pre-existing rows. It is a guess where timestamps tie, which is precisely the
-- deficiency this column removes going forward.
UPDATE "chunks" c
SET "chunkIndex" = ordered.rn - 1
FROM (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY "documentId"
      ORDER BY "createdAt", id
    ) AS rn
  FROM "chunks"
) AS ordered
WHERE c.id = ordered.id;

ALTER TABLE "chunks" ALTER COLUMN "chunkIndex" SET NOT NULL;

-- Zero-based, so `chunkIndex` is the array position the chunker produced rather
-- than an off-by-one translation of it.
--
-- The UNIQUE constraint is the load-bearing half. Replacement is DELETE-then-INSERT
-- inside one transaction, and the failure mode being prevented is a partial replace
-- leaving two rows claiming position 3 — which would surface as a confusing listing
-- and a scrambled RAG context rather than as an error. With this, that outcome is a
-- constraint violation that rolls the transaction back.
--
-- Deliberately not DEFERRABLE. Deferring would be required if chunks were ever
-- renumbered in place (an UPDATE shifting positions transiently collides), but
-- replacement always deletes the old set first, so the constraint can be checked
-- per statement — and a non-deferred constraint fails at the offending statement
-- instead of at COMMIT, which is far easier to debug.
--
-- This index also serves the chunk listing directly: filter on documentId, read
-- out in chunkIndex order, no sort step.
CREATE UNIQUE INDEX "chunks_documentId_chunkIndex_key"
  ON "chunks" ("documentId", "chunkIndex");
