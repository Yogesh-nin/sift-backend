import {
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { refreshTokenTtlDays } from './auth.constants';

/**
 * Every failure answers with this one string. Which of "no such token", "already
 * used", and "expired" occurred is information an attacker can act on — a distinct
 * "already used" would confirm a stolen token was genuine — and the client's
 * reaction is identical in all three cases: log in again.
 */
const INVALID_REFRESH_TOKEN = 'Invalid or expired refresh token';

/** 256 bits of entropy, URL-safe so it survives being put in a redirect fragment. */
const TOKEN_BYTES = 32;

export interface IssuedRefreshToken {
  /** The plaintext token — returned to the caller once and never stored. */
  token: string;
  expiresAt: Date;
  /** Identifies the session this token belongs to; stable across rotations. */
  familyId: string;
}

/** Best-effort device fingerprint, recorded so a user can recognise their own sessions. */
export interface DeviceContext {
  userAgent?: string;
  ipAddress?: string;
}

/** One row per live session — a family with an unspent token. */
export interface SessionSummary {
  /** The family id. Stable for the life of the session, unlike the token itself. */
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  /** When the session began — the first login in this family. */
  startedAt: Date;
  /** When it was last refreshed. Access-token traffic in between is invisible here, so this is accurate to one access-token lifetime. */
  lastActiveAt: Date;
  expiresAt: Date;
}

/**
 * SHA-256, not bcrypt. Two reasons: the token has to be *looked up* by its hash, and
 * bcrypt's per-row salt makes that impossible without scanning every row; and the
 * reason bcrypt is slow — guessable inputs — doesn't apply to 256 random bits, where
 * an offline attack is infeasible regardless of hash speed.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class RefreshTokenService {
  private readonly logger = new Logger(RefreshTokenService.name);
  private readonly ttlDays: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.ttlDays = refreshTokenTtlDays(config);
  }

  /** Starts a new session — a fresh family, unrelated to the user's other devices. */
  issueForNewSession(
    userId: string,
    device: DeviceContext = {},
  ): Promise<IssuedRefreshToken> {
    return this.issue(userId, randomUUID(), device);
  }

  /**
   * Consumes a refresh token and issues its replacement in the same family.
   *
   * Rotation is what makes a long-lived refresh token defensible: a stolen token is
   * only useful until the legitimate client next refreshes, and the moment both
   * copies are used the reuse is detectable.
   */
  async rotate(
    presentedToken: string,
    device: DeviceContext = {},
  ): Promise<IssuedRefreshToken & { userId: string }> {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(presentedToken) },
    });
    if (!record) {
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    if (record.revokedAt) {
      // This token was already spent (or logged out) and has turned up again, so a
      // copy is circulating. We cannot tell the thief from the victim, so the whole
      // family dies and the real user logs in again. Their other devices hold
      // different families and are untouched.
      await this.revokeFamily(record.familyId);
      this.logger.warn(
        `Refresh token reuse detected for user ${record.userId}; revoked session family ${record.familyId}`,
      );
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    if (record.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    // Compare-and-swap on revokedAt: whoever flips it from NULL owns this rotation.
    // Without the `revokedAt: null` in the WHERE, two requests arriving together
    // with the same token would both pass the checks above and fork one session into
    // two live chains — and the loser's chain would look like a reuse forever after.
    const claimed = await this.prisma.refreshToken.updateMany({
      where: { id: record.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (claimed.count === 0) {
      await this.revokeFamily(record.familyId);
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    // Carry the previous device details forward when the client didn't send them, so
    // a session doesn't lose its identity in the listing just because one refresh
    // arrived without a User-Agent.
    const issued = await this.issue(record.userId, record.familyId, {
      userAgent: device.userAgent ?? record.userAgent ?? undefined,
      ipAddress: device.ipAddress ?? record.ipAddress ?? undefined,
    });
    await this.pruneExpired(record.userId);
    return { ...issued, userId: record.userId };
  }

  /**
   * The user's live sessions, newest activity first — one per family, since rotation
   * leaves exactly one unspent token in each.
   */
  async listSessions(userId: string): Promise<SessionSummary[]> {
    const now = new Date();

    const live = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });

    // A family's *first* token is when the session began; the live one only knows
    // when it was last refreshed. Revoked rows survive until they expire, so the
    // original is still there to be found.
    const starts = await this.prisma.refreshToken.groupBy({
      by: ['familyId'],
      where: { userId },
      _min: { createdAt: true },
    });
    const startedAt = new Map(
      starts.map((row) => [row.familyId, row._min.createdAt]),
    );

    return live.map((token) => ({
      id: token.familyId,
      userAgent: token.userAgent,
      ipAddress: token.ipAddress,
      startedAt: startedAt.get(token.familyId) ?? token.createdAt,
      lastActiveAt: token.createdAt,
      expiresAt: token.expiresAt,
    }));
  }

  /**
   * Ends one session by its family id.
   *
   * `userId` is part of the WHERE, not a check performed after fetching — the same
   * rule org-scoped queries follow. A session id from another account must look
   * exactly like one that doesn't exist.
   */
  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { userId, familyId: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) {
      throw new NotFoundException('No such active session');
    }
  }

  /**
   * Logout. Revokes the presented token's whole family, so the replacement a
   * mid-flight request just obtained can't outlive the logout.
   *
   * Deliberately silent about whether the token existed — logout is public, and
   * answering differently would turn it into a token oracle. Nothing is returned.
   */
  async revokeSessionByToken(presentedToken: string): Promise<void> {
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hashToken(presentedToken) },
      select: { familyId: true },
    });
    if (record) {
      await this.revokeFamily(record.familyId);
    }
  }

  /** "Log out everywhere" — every family the user has. Returns how many were live. */
  async revokeAllForUser(userId: string): Promise<number> {
    const { count } = await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return count;
  }

  private async issue(
    userId: string,
    familyId: string,
    device: DeviceContext,
  ): Promise<IssuedRefreshToken> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const expiresAt = new Date(Date.now() + this.ttlDays * 24 * 60 * 60 * 1000);

    await this.prisma.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash: hashToken(token),
        expiresAt,
        // Truncated because User-Agent is attacker-controlled and unbounded; the
        // column is for the user to recognise a device, not a forensic record.
        userAgent: device.userAgent?.slice(0, 255),
        ipAddress: device.ipAddress?.slice(0, 45),
      },
    });

    return { token, expiresAt, familyId };
  }

  private async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Housekeeping on the rotation path, which is the only place this table grows.
   * Bounded to one user's rows, so it stays cheap and needs no scheduler.
   *
   * Only *expired* rows go: revoked-but-unexpired ones are what reuse detection
   * reads, and deleting them would turn a replayed stolen token back into a plain
   * "unknown token" that raises no alarm.
   */
  private async pruneExpired(userId: string): Promise<void> {
    await this.prisma.refreshToken.deleteMany({
      where: { userId, expiresAt: { lt: new Date() } },
    });
  }
}
