import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Tells Express whether to believe `X-Forwarded-For`, and therefore what `req.ip` is.
 *
 * Two things depend on getting this right, and both fail *silently*:
 *   - the throttler keys its buckets by IP, so behind an un-trusted proxy every client
 *     shares one bucket and the 5/min login limit becomes 5/min for the whole world;
 *   - session rows record the client IP, which would otherwise be the load balancer's.
 *
 * Off by default, because the opposite failure is worse: trusting the header when
 * nothing strips it lets any client claim any IP, forging both of the above. Prefer a
 * hop count (`TRUST_PROXY=1`) over `true`, which trusts the whole chain.
 */
export function setupTrustProxy(
  app: INestApplication,
  config: ConfigService,
): void {
  const raw = config.get<string>('TRUST_PROXY')?.trim();
  if (!raw || raw === 'false') {
    return;
  }

  // A number is a hop count; anything else (e.g. "loopback", a subnet) passes through
  // to Express as-is.
  const hops = Number(raw);
  const express = app.getHttpAdapter().getInstance() as {
    set(key: string, value: unknown): void;
  };
  express.set('trust proxy', Number.isNaN(hops) ? raw : hops);
}
