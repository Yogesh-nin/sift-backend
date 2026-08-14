-- Background embedding work was moving the document's `updatedAt`.
--
-- 20260814100000 put both timestamps under a trigger so keyset pagination orders
-- by the database's clock. That trigger bumps `updatedAt` on *every* UPDATE, which
-- was correct when the only writer was a user saving an edit. M3 added three more
-- writers — PENDING → PROCESSING → READY/FAILED — none of which is an edit.
--
-- Reproduced before changing anything: updating only `embeddingStatus` moved
-- `updatedAt` by the elapsed time, confirming the trigger does not distinguish.
--
-- The visible consequences, in increasing order of wrongness:
--
--   * `?sort=updated` (D-54) reorders as embedding completes, so a list can shuffle
--     under a user who is only reading it.
--   * A document the reconciler retries long after it was written jumps to the top
--     of "recently updated" although nobody touched it.
--   * `updatedById` still names whoever last really edited it, so the UI renders
--     "edited by Alice, just now" for something Alice did months ago. That is not a
--     sorting quirk, it is the API asserting something false about a person.
--
-- The fix keys off `version`. Every user-initiated write increments it (D-51's
-- compare-and-swap makes that unavoidable — an update that does not increment the
-- version cannot succeed), and no background write touches it. So "the version
-- moved" is exactly "a human changed this document".
--
-- **Constraint this places on future code:** any new path that edits title or
-- content must also increment `version`, or its change will not update `updatedAt`.
-- That is already required by the optimistic-concurrency design, so this adds no
-- new obligation — but it is now load-bearing in a second place.
--
-- Hand-written and applied with `prisma migrate deploy`: `migrate dev` cannot see
-- chunks_embedding_hnsw_idx and would drop it as drift, and it is blind to triggers
-- entirely, so this function is maintained here by hand.

CREATE OR REPLACE FUNCTION documents_set_timestamps()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := clock_timestamp();
    NEW."updatedAt" := clock_timestamp();
    RETURN NEW;
  END IF;

  -- Still immutable: a keyset walk over an editable ordering column is not a
  -- keyset walk.
  NEW."createdAt" := OLD."createdAt";

  IF NEW."version" IS DISTINCT FROM OLD."version" THEN
    NEW."updatedAt" := clock_timestamp();
  ELSE
    -- Prisma sends a value for `updatedAt` on every write because of @updatedAt,
    -- so preserving the old value has to be explicit — dropping through would
    -- store whatever Node generated, which is the very thing D-59 removed.
    NEW."updatedAt" := OLD."updatedAt";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- When the current embedding attempt began.
--
-- The reconciler needs to recognise a document abandoned mid-flight by a worker
-- that died, and `updatedAt` can no longer answer that — which is the point of the
-- change above. Reusing a user-facing timestamp for scheduler bookkeeping is what
-- caused this bug in the first place, so the scheduler gets its own column.
ALTER TABLE "documents" ADD COLUMN "embeddingStartedAt" TIMESTAMP(3);

-- Serves the reconciler's sweep: find PROCESSING rows that started too long ago.
-- Partial, because every other status is irrelevant to that query and there is no
-- reason to index rows it will never look at.
CREATE INDEX "documents_embedding_sweep_idx"
  ON "documents" ("embeddingStatus", "embeddingStartedAt")
  WHERE "embeddingStatus" IN ('PENDING', 'PROCESSING');
