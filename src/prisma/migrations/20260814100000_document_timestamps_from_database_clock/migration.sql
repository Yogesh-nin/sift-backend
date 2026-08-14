-- Audit finding M-3: the document list's ordering keys were written by the
-- application clock, not the database's.
--
-- Prisma sends `createdAt` and `updatedAt` as bound parameters generated in Node
-- (verified by capturing the emitted statements — both appear in the INSERT column
-- list and in the UPDATE SET clause). The `DEFAULT CURRENT_TIMESTAMP` on the column
-- therefore never fires, because a value is always supplied.
--
-- Keyset pagination assumes its ordering column advances monotonically. With one
-- process that holds. With two replicas and any clock skew it does not: a row can
-- be written with a timestamp behind a cursor a client has already walked past, and
-- that row is then never returned by that walk. It is a bug that appears only when
-- the app is scaled out, which is the worst moment to meet it.
--
-- This moves both columns under the database's clock, which is the single clock all
-- replicas share.
--
-- Hand-written and applied with `prisma migrate deploy`, as always: `migrate dev`
-- cannot see chunks_embedding_hnsw_idx and would emit a DROP INDEX for it as drift.
-- Note that Prisma is likewise blind to triggers — it will neither drop nor recreate
-- what follows, which is why this must be maintained by hand.

-- clock_timestamp() rather than now(): now() is the *transaction* start time, so
-- every row written in one transaction shares a timestamp. The id tiebreaker copes
-- with ties, but fewer ties means fewer rows resolved by an id that carries no
-- meaning. clock_timestamp() advances within the transaction.
--
-- Stated honestly, this does not make the key perfectly monotonic: a transaction
-- that starts early and commits late still lands a timestamp behind rows already
-- committed. Bounded by transaction duration, and every write here is a single
-- statement. A strictly monotonic key means a sequence column, which is the
-- already-recorded long-term fix for cursor ordering.
CREATE OR REPLACE FUNCTION documents_set_timestamps()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := clock_timestamp();
  ELSE
    -- Also makes createdAt immutable, which it always should have been: nothing
    -- in the application writes it after creation, and a keyset walk over a
    -- column that can be edited is not a keyset walk.
    NEW."createdAt" := OLD."createdAt";
  END IF;

  NEW."updatedAt" := clock_timestamp();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS documents_set_timestamps_trg ON "documents";

CREATE TRIGGER documents_set_timestamps_trg
  BEFORE INSERT OR UPDATE ON "documents"
  FOR EACH ROW
  EXECUTE FUNCTION documents_set_timestamps();
