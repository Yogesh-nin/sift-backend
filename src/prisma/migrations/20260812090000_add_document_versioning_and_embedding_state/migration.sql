-- M2: document versioning, content hashing, and embedding staleness tracking.
--
-- Hand-written and applied with `prisma migrate deploy`. `migrate dev` cannot see
-- chunks_embedding_hnsw_idx (Prisma is blind to indexes on Unsupported columns) and
-- would emit a DROP INDEX for it as drift. Nothing below touches that index — verify
-- it is still present after applying.

CREATE TYPE "EmbeddingStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED');

-- Optimistic concurrency. Every update is a compare-and-swap on this column, so a
-- second writer working from a stale read loses instead of silently overwriting.
ALTER TABLE "documents" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

-- Added nullable, backfilled, then tightened. Postgres has had a built-in sha256()
-- since 11, so the backfill needs no application pass and no pgcrypto. The table is
-- empty today and this is a no-op — written anyway so the migration stays correct if
-- replayed against an environment that already has rows.
ALTER TABLE "documents" ADD COLUMN "contentHash" TEXT;

UPDATE "documents"
   SET "contentHash" = encode(sha256(convert_to("content", 'UTF8')), 'hex');

ALTER TABLE "documents" ALTER COLUMN "contentHash" SET NOT NULL;

-- Deliberately left NULL by the backfill, and the status left at PENDING: any rows
-- that existed before this migration have no chunks generated from a known content
-- hash, so claiming they were embedded would make them permanently, invisibly stale.
-- NULL means "never embedded", which is the truth.
ALTER TABLE "documents" ADD COLUMN "embeddedContentHash" TEXT;
ALTER TABLE "documents"
  ADD COLUMN "embeddingStatus" "EmbeddingStatus" NOT NULL DEFAULT 'PENDING';

-- Replaces documents_orgId_idx: the composite has orgId as its leading column, so it
-- serves every lookup the single-column index did, and additionally lets the list
-- endpoint's keyset walk over (createdAt, id) come straight off the index instead of
-- sorting a whole tenant's rows in memory.
DROP INDEX "documents_orgId_idx";

CREATE INDEX "documents_orgId_createdAt_id_idx"
  ON "documents"("orgId", "createdAt", "id");
