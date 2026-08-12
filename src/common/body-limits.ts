import { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Largest JSON body the API will parse.
 *
 * Express defaults to **100kb** — a limit nobody here chose, it was simply the
 * default. The interesting part is *how* it failed, which is not the obvious way.
 *
 * `MAX_CONTENT_LENGTH` (documents.constants.ts) is 100,000 **characters**, while
 * the body limit counts **bytes**. Measured, rather than assumed:
 *
 *   - a maximum-length ASCII document is 100,026 bytes — comfortably under the
 *     102,400-byte default, so English documents never hit it at all;
 *   - 50,000 Japanese characters, *half* the documented limit, is 150,026 bytes
 *     — a `413` with nothing naming the cause.
 *
 * So the default didn't cap document length uniformly. It capped it **by
 * language**, letting an English writer use the full documented limit while
 * rejecting a Japanese one at half of it, and reporting that as a transport-level
 * error rather than anything about the document. Raising the ceiling above the
 * worst case (100k characters × 3 bytes ≈ 300kB, plus the envelope) is what makes
 * the documented character limit mean the same thing for everyone.
 *
 * The ordering matters in the other direction too: because this sits *above*
 * `MAX_CONTENT_LENGTH`, genuinely oversize content now reaches `class-validator`
 * and comes back as a 400 naming `content`, instead of dying in the parser before
 * any of the application's own rules run.
 *
 * Still bounded, and not merely cosmetically: an unbounded body is an unbounded
 * chunking pass and an unbounded embedding bill once M3 lands.
 */
export const JSON_BODY_LIMIT = '4mb';

/**
 * Applied from both `main.ts` and the e2e `createTestApp`, for the same reason
 * `setupTrustProxy` is: a test suite that parses bodies differently than
 * production is testing something nobody ships.
 */
export function setupBodyLimits(app: INestApplication): void {
  const express = app as NestExpressApplication;
  express.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  express.useBodyParser('urlencoded', {
    limit: JSON_BODY_LIMIT,
    extended: true,
  });
}
