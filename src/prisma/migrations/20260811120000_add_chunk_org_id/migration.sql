-- Denormalise orgId onto chunks (audit finding M-1, docs/decisions.md D-47).
--
-- Hand-written and applied with `prisma migrate deploy`. `migrate dev` cannot see
-- chunks_embedding_hnsw_idx (Prisma is blind to indexes on Unsupported columns) and
-- would emit a DROP INDEX for it as drift. Nothing below touches that index — verify
-- it is still present after applying.

-- Foreign-key targets must be unique. `id` alone already is, so this constraint is
-- redundant on its own; it exists so chunks can reference the *pair*.
ALTER TABLE "documents"
  ADD CONSTRAINT "documents_id_orgId_key" UNIQUE ("id", "orgId");

-- Added nullable, backfilled, then tightened. The table is empty today, so the UPDATE
-- is a no-op — it is written anyway so this migration is correct if replayed against
-- an environment that already has rows.
ALTER TABLE "chunks" ADD COLUMN "orgId" TEXT;

UPDATE "chunks" c
   SET "orgId" = d."orgId"
  FROM "documents" d
 WHERE c."documentId" = d."id";

ALTER TABLE "chunks" ALTER COLUMN "orgId" SET NOT NULL;

CREATE INDEX "chunks_orgId_idx" ON "chunks"("orgId");

-- Swap the single-column parent reference for the composite one. This is the point of
-- the whole migration: orgId is no longer an independent column that application code
-- has to populate correctly, it is half of the key identifying the parent document.
-- A chunk whose orgId disagrees with its document's is now rejected by Postgres.
ALTER TABLE "chunks" DROP CONSTRAINT "chunks_documentId_fkey";

ALTER TABLE "chunks"
  ADD CONSTRAINT "chunks_documentId_orgId_fkey"
  FOREIGN KEY ("documentId", "orgId") REFERENCES "documents"("id", "orgId")
  ON DELETE CASCADE ON UPDATE CASCADE;
