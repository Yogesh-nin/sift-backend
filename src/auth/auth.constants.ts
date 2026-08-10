import { ConfigService } from '@nestjs/config';

/**
 * 15 minutes. Short enough that a stolen access token is worth little, long enough
 * that a client isn't refreshing on every other request. Nothing revokes an access
 * token mid-life — its blast radius *is* its lifetime — so this number is the whole
 * security argument for splitting the pair (see docs/decisions.md D-35).
 */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 900;

/** 30 days of inactivity before a session dies. Rotation refreshes it (sliding window). */
export const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 30;

/**
 * Read in one place because two of them need it: `JwtModule` signs with it, and
 * `AuthService` reports it back to the client as `expiresIn`. Seconds rather than a
 * `'15m'` string so both uses share a number and neither has to parse anything.
 */
export function accessTokenTtlSeconds(config: ConfigService): number {
  return (
    config.get<number>('ACCESS_TOKEN_TTL_SECONDS') ??
    DEFAULT_ACCESS_TOKEN_TTL_SECONDS
  );
}

export function refreshTokenTtlDays(config: ConfigService): number {
  return (
    config.get<number>('REFRESH_TOKEN_TTL_DAYS') ??
    DEFAULT_REFRESH_TOKEN_TTL_DAYS
  );
}
