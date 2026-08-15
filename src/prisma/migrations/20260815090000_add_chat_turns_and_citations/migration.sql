-- M5 — chat sessions become a real conversation store.
--
-- The two tables have existed since the init migration but nothing has ever
-- written to them. This adds what actually running a conversation over them needs:
-- an ordering that means "recent activity", a bounded turn count, a grounding
-- record for each answer, and the database-clock timestamps every other ordering
-- key in this schema already uses.
--
-- Hand-written and applied with `prisma migrate deploy`, as always: `migrate dev`
-- cannot see chunks_embedding_hnsw_idx and would emit a DROP INDEX for it as drift.
-- Prisma is likewise blind to the triggers below — it will neither drop nor
-- recreate them, which is why they are maintained by hand.

-- --------------------------------------------------------------------------
-- 1. Columns
-- --------------------------------------------------------------------------

-- Maintained in the same transaction that appends a turn's two messages, so it
-- cannot disagree with the rows it counts. It exists to bound the conversation
-- without a COUNT(*) over messages on the write path of every turn.
ALTER TABLE "chat_sessions"
  ADD COLUMN "turnCount" INTEGER NOT NULL DEFAULT 0;

-- Which passages grounded an assistant message. A snapshot rather than a foreign
-- key into "chunks", because re-embedding a document deletes and recreates every
-- one of its chunks: an FK would cascade the citation away (losing the record of
-- what the answer was actually based on) or block the re-embed. The snapshot keeps
-- the text that was shown to the model even after the document moves on, which is
-- the only version of this that stays true.
ALTER TABLE "messages"
  ADD COLUMN "citations" JSONB;

-- --------------------------------------------------------------------------
-- 2. Indexes
-- --------------------------------------------------------------------------

-- The session list is keyset-paginated over (updatedAt DESC, id DESC), scoped to
-- one owner inside one org. Equality columns first, then the ordering columns in
-- the order and direction the walk uses, so the whole page comes off the index
-- with no sort node.
CREATE INDEX IF NOT EXISTS "chat_sessions_orgId_userId_updatedAt_id_idx"
  ON "chat_sessions" ("orgId", "userId", "updatedAt" DESC, "id" DESC);

-- Conversation order within a session. Ascending: a transcript reads forwards.
CREATE INDEX IF NOT EXISTS "messages_chatSessionId_createdAt_id_idx"
  ON "messages" ("chatSessionId", "createdAt", "id");

-- --------------------------------------------------------------------------
-- 3. Timestamps come from the database clock (D-59), stored as UTC (D-68)
-- --------------------------------------------------------------------------
--
-- Same reasoning as documents_set_timestamps, and it applies here for a sharper
-- reason: `messages.createdAt` is not merely an ordering key for pagination, it is
-- what puts a question before its answer. Two API replicas with a few hundred
-- milliseconds of clock skew could render a transcript out of order — a turn where
-- the assistant appears to reply before it was asked.
--
-- `AT TIME ZONE 'UTC'` is not optional decoration: clock_timestamp() returns
-- timestamptz, and assigning that to a `timestamp without time zone` column
-- converts through the session TimeZone and stores local wall time. That shipped
-- once already (see 20260814170000) and was invisible because the offset was
-- constant across every row. Do not remove it.

CREATE OR REPLACE FUNCTION chat_sessions_set_timestamps()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := (clock_timestamp() AT TIME ZONE 'UTC');
    NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
    RETURN NEW;
  END IF;

  -- createdAt is immutable: a keyset walk over a column that can be edited is not
  -- a keyset walk.
  NEW."createdAt" := OLD."createdAt";

  -- Unlike documents, *every* update to a session is activity worth surfacing —
  -- there is no background writer touching these rows the way the embedding worker
  -- touches documents (which is what D-67 had to carve out). Renaming a session and
  -- taking a turn in it are both things its owner did.
  NEW."updatedAt" := (clock_timestamp() AT TIME ZONE 'UTC');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS chat_sessions_set_timestamps_trg ON "chat_sessions";

CREATE TRIGGER chat_sessions_set_timestamps_trg
  BEFORE INSERT OR UPDATE ON "chat_sessions"
  FOR EACH ROW
  EXECUTE FUNCTION chat_sessions_set_timestamps();

-- Messages are append-only. The UPDATE branch exists to enforce that rather than
-- to maintain anything: nothing in the application edits a message, and if
-- something starts to, the timestamp that orders the transcript should not move
-- under it.
CREATE OR REPLACE FUNCTION messages_set_timestamps()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := (clock_timestamp() AT TIME ZONE 'UTC');
    RETURN NEW;
  END IF;

  NEW."createdAt" := OLD."createdAt";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS messages_set_timestamps_trg ON "messages";

CREATE TRIGGER messages_set_timestamps_trg
  BEFORE INSERT OR UPDATE ON "messages"
  FOR EACH ROW
  EXECUTE FUNCTION messages_set_timestamps();
