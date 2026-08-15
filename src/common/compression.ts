import { INestApplication } from '@nestjs/common';
import compression from 'compression';
import type { Request, Response } from 'express';

/**
 * Responses below this are not worth compressing — the CPU and the ~20 bytes of
 * gzip framing cost more than they save. `compression`'s own default.
 */
const COMPRESSION_THRESHOLD_BYTES = 1024;

/**
 * Paths whose responses carry bearer credentials, and are therefore sent
 * uncompressed.
 *
 * **Why exclude anything at all.** BREACH recovers a secret from an encrypted
 * response when three things hold at once: the response is compressed, it
 * contains the secret, and it also reflects attacker-influenced input. The
 * attacker guesses the secret a character at a time and watches the compressed
 * length — a correct guess compresses better, because it matches text already in
 * the body.
 *
 * Auth responses satisfy the first two: `/auth/login`, `/auth/signup` and
 * `/auth/refresh` return an access token and a refresh token. They do not
 * obviously satisfy the third today, so this is precaution rather than a fix for
 * a known break — but the third condition is the one a future field (an echoed
 * `email`, a `returnTo`, a validation message quoting the input) adds silently,
 * and these are also the smallest and rarest responses the API sends. Giving up
 * compression on them costs approximately nothing.
 *
 * The document routes are the opposite case and stay compressed: highly
 * compressible markdown, no secret in the body.
 */
function carriesCredentials(req: Request): boolean {
  return req.path.startsWith('/api/v1/auth/');
}

/**
 * Server-sent event streams, which must not be buffered.
 *
 * `compression` accumulates output until it has enough to be worth a gzip block,
 * and `compressible` classifies `text/event-stream` as compressible because it
 * matches `text/*`. The combination is quietly fatal to M5's chat: every delta
 * would sit in the compressor until the answer completed, so the client would
 * receive the entire response in one burst at the end. The endpoint would pass
 * every functional test and stream nothing.
 *
 * Excluded here rather than relied on `res.flush()` at each write, because that
 * makes streaming depend on every future call site remembering to flush, and
 * gzipping a token at a time emits framing overhead larger than the payload.
 *
 * Checked on the response's content type rather than the request path: `compression`
 * evaluates this filter lazily at the first write, by which point the handler has
 * set its headers, so this catches any event stream the API grows later without
 * needing to know its route.
 */
function isEventStream(res: Response): boolean {
  const contentType = res.getHeader('Content-Type');
  return (
    typeof contentType === 'string' && contentType.includes('text/event-stream')
  );
}

/**
 * Gzip for responses large enough to be worth it.
 *
 * A document body is capped at 100,000 characters of markdown, which is about as
 * compressible as text gets, and list pages are repetitive JSON. Without this
 * every one of those goes out whole — invisible in local testing, where the
 * network is free, and the single cheapest latency win on the whole surface.
 *
 * Applied from both `main.ts` and the e2e `createTestApp`, like `setupTrustProxy`
 * and `setupBodyLimits`, so the suite never tests a pipeline nobody ships.
 */
export function setupCompression(app: INestApplication): void {
  app.use(
    compression({
      threshold: COMPRESSION_THRESHOLD_BYTES,
      filter: (req: Request, res: Response) => {
        if (carriesCredentials(req) || isEventStream(res)) {
          return false;
        }
        // Otherwise defer to the library's own judgement, which honours
        // `Cache-Control: no-transform` and skips already-compressed content types.
        return compression.filter(req, res);
      },
    }),
  );
}
