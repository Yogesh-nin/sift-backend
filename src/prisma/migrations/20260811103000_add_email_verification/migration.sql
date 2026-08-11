-- Email ownership verification (docs/decisions.md D-42).
--
-- Hand-written and applied with `prisma migrate deploy`, not `migrate dev`:
-- `migrate dev` hangs in this non-interactive shell, and it cannot see the HNSW
-- index on chunks.embedding so it generates a DROP INDEX for it as drift.

ALTER TABLE "users" ADD COLUMN "emailVerifiedAt" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "emailVerificationTokenHash" TEXT;
ALTER TABLE "users" ADD COLUMN "emailVerificationSentAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "users_emailVerificationTokenHash_key"
  ON "users"("emailVerificationTokenHash");

-- Backfill only the accounts whose address was already proven: Google asserted it
-- at sign-in. Password accounts are deliberately left unverified — grandfathering
-- them would re-open exactly the hole this migration exists to close, since an
-- unverified address is what an attacker registers to steal an invitation.
UPDATE "users" SET "emailVerifiedAt" = "createdAt" WHERE "googleId" IS NOT NULL;
