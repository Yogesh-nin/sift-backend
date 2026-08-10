-- AlterTable
ALTER TABLE "users" ADD COLUMN "sessionsRevokedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN "userAgent" TEXT,
ADD COLUMN "ipAddress" TEXT;
