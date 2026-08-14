-- The timestamp trigger was writing local time into columns Prisma reads as UTC.
--
-- 20260814100000 moved `documents.createdAt`/`updatedAt` under a trigger so the
-- ordering key comes from the database's clock rather than the application's. That
-- fixed the ordering problem and introduced a different one, because it used
-- `clock_timestamp()` directly:
--
--   * `clock_timestamp()` returns `timestamptz`.
--   * Assigning it to a `timestamp without time zone` column converts it using the
--     session's TimeZone — so what lands in the column is *local wall time*.
--   * Prisma writes and reads every other timestamp column as UTC.
--
-- On a database running in UTC these coincide and nothing is visibly wrong, which
-- is exactly why this survived review. This machine's Postgres runs Asia/Calcutta,
-- and the bug is plainly visible there.
--
-- Measured before fixing, through the real API rather than by reasoning about it:
-- creating a document at 10:52:19Z produced `createdAt: 2026-08-14T16:22:19.742Z`
-- in the response body — **5.5 hours in the future**, exactly the server's UTC
-- offset. Every document timestamp the API has returned since that migration has
-- been wrong by that offset.
--
-- Why nothing caught it: the error is a constant applied to every row, so ordering
-- stayed self-consistent and keyset pagination worked perfectly. Tests asserted
-- relative order and never an absolute value. A bug that preserves every relation
-- between rows while making each row individually wrong is close to invisible from
-- inside the system — the only way to see it is to compare against a clock that
-- lives outside it.
--
-- Hand-written and applied with `prisma migrate deploy`, as always.

-- `AT TIME ZONE 'UTC'` converts the timestamptz to a naive timestamp *in UTC*,
-- which is the convention Prisma uses for every other column. `clock_timestamp()`
-- is kept rather than `now()` for D-59's original reason: it advances within a
-- transaction, so rows written together do not all collide on one value.
CREATE OR REPLACE FUNCTION documents_set_timestamps()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := (clock_timestamp() AT TIME ZONE 'UTC');
    NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
    RETURN NEW;
  END IF;

  NEW."createdAt" := OLD."createdAt";

  -- Only a user-initiated write moves updatedAt; see
  -- 20260814160000_embedding_state_does_not_touch_updated_at.
  IF NEW."version" IS DISTINCT FROM OLD."version" THEN
    NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
  ELSE
    NEW."updatedAt" := OLD."updatedAt";
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Correct the rows the broken trigger wrote.
--
-- The trigger has only existed since 20260814100000, applied earlier the same day,
-- so every row it touched still carries local time. Rather than guess which rows
-- those are, this shifts any document whose timestamp is in the *future* — which,
-- for a creation time, is never legitimate and is precisely the signature of the
-- offset. On a UTC server the offset is zero, no row is in the future, and this
-- correctly does nothing.
--
-- `utc_offset` is read from pg_timezone_names rather than hard-coded, so replaying
-- this somewhere with a different server timezone corrects by that zone's offset.
UPDATE "documents"
SET "createdAt" = "createdAt" - (
      SELECT utc_offset FROM pg_timezone_names WHERE name = current_setting('TimeZone')
    ),
    "updatedAt" = "updatedAt" - (
      SELECT utc_offset FROM pg_timezone_names WHERE name = current_setting('TimeZone')
    )
WHERE "createdAt" > (now() AT TIME ZONE 'UTC');

-- Chunks had the same defect from the same cause: the embedding worker's raw
-- INSERT (Prisma cannot write the vector column, so that statement is hand-written)
-- also used a bare clock_timestamp(). The application side is fixed in
-- EmbeddingsService; this corrects the rows already written.
UPDATE "chunks"
SET "createdAt" = "createdAt" - (
      SELECT utc_offset FROM pg_timezone_names WHERE name = current_setting('TimeZone')
    )
WHERE "createdAt" > (now() AT TIME ZONE 'UTC');
