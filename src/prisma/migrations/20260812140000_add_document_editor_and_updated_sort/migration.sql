-- M2.1: record who last edited a document, and support ordering the list by
-- last-updated instead of creation time.
--
-- Hand-written and applied with `prisma migrate deploy`, for the same reason as
-- 20260812090000: `migrate dev` cannot see chunks_embedding_hnsw_idx (Prisma is
-- blind to indexes on `Unsupported` columns) and would emit a DROP INDEX for it as
-- drift. Nothing below touches that index — verify it is still present after
-- applying.

-- Nullable and deliberately NOT backfilled from "createdById". A document that has
-- never been edited has no editor; claiming the author edited it at creation time
-- would make this column a duplicate of "createdById" rather than a fact worth
-- rendering, and there is no way to tell the two apart afterwards.
ALTER TABLE "documents" ADD COLUMN "updatedById" TEXT;

-- SET NULL, unlike documents_createdById_fkey which is RESTRICT. Authorship is
-- provenance and must survive; "who last touched it" is not worth blocking a user
-- deletion over.
ALTER TABLE "documents"
  ADD CONSTRAINT "documents_updatedById_fkey"
  FOREIGN KEY ("updatedById") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Mirrors documents_orgId_createdAt_id_idx for the `?sort=updated` keyset walk.
-- Without it that ordering falls back to sorting the whole tenant in memory on
-- every page, which is precisely the cost the createdAt index was added to avoid.
CREATE INDEX "documents_orgId_updatedAt_id_idx"
  ON "documents"("orgId", "updatedAt", "id");

-- Note on `?q=`: title search is `ILIKE '%q%'`, which no btree index can serve. It
-- runs against the rows the orgId index already narrowed to, which is acceptable at
-- the per-tenant sizes this product targets. If a tenant ever grows past that, the
-- fix is a pg_trgm GIN index on (title) — not a wider btree.
