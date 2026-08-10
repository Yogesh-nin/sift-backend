import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { Role } from '../generated/prisma/enums';
import { SignupDto } from './dto/signup.dto';
import { SafeUser, toSafeUser } from './types/safe-user';
import { assertInvitationUsable } from '../orgs/invitation-validation';
import type { AuthenticatedUser } from '../common/types/request-context';
import {
  DeviceContext,
  RefreshTokenService,
  SessionSummary,
} from './refresh-token.service';
import { accessTokenTtlSeconds } from './auth.constants';

const BCRYPT_ROUNDS = 10;

/**
 * A throwaway hash compared against when no user matches, so the "unknown email"
 * branch burns the same time as a real check. Derived at the same cost factor as
 * live hashes, so it stays correct if BCRYPT_ROUNDS changes.
 *
 * Without this, an unknown email answers in ~2ms and a known one in ~55ms, which
 * is a trivially measurable account-enumeration oracle. Matching error strings
 * alone does not close it.
 */
const TIMING_EQUALISER_HASH = bcrypt.hashSync(
  'timing-equaliser-not-a-real-password',
  BCRYPT_ROUNDS,
);

interface GoogleProfile {
  googleId: string;
  email: string;
  name?: string;
}

/** What every credential-accepting endpoint hands back: a short-lived access token, the long-lived refresh token that renews it, and who you are. */
export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  /** Access token lifetime in seconds — so the client can renew *before* a 401, rather than discovering expiry by failing a request. */
  expiresIn: number;
  user: SafeUser;
}

/** A live session as the owner sees it, with the one they're calling from marked. */
export interface SessionView extends SessionSummary {
  current: boolean;
}

@Injectable()
export class AuthService {
  private readonly accessTokenTtl: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly refreshTokens: RefreshTokenService,
    config: ConfigService,
  ) {
    this.accessTokenTtl = accessTokenTtlSeconds(config);
  }

  async signup(
    dto: SignupDto,
    device: DeviceContext = {},
  ): Promise<AuthResult> {
    const email = dto.email.toLowerCase();

    // The two shapes are mutually exclusive. Silently ignoring one would leave the
    // caller believing something happened that didn't — same reasoning as
    // forbidNonWhitelisted on the validation pipe.
    if (dto.invitationToken && dto.orgName) {
      throw new BadRequestException(
        'Provide either orgName (to create an organization) or invitationToken (to join one), not both',
      );
    }

    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    // Validate the invitation *before* hashing — no point burning ~55ms of bcrypt
    // on a signup that's going to be rejected anyway.
    const invitation = dto.invitationToken
      ? await this.prisma.invitation.findUnique({
          where: { token: dto.invitationToken },
        })
      : null;
    if (dto.invitationToken) {
      assertInvitationUsable(invitation, email);
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    let user: Awaited<ReturnType<typeof this.prisma.user.create>>;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
          data: { email, passwordHash, name: dto.name },
        });

        if (invitation) {
          // Join the inviting org at the invited role. No organization is created —
          // an invited user should never end up owning a throwaway org.
          await tx.membership.create({
            data: {
              userId: createdUser.id,
              orgId: invitation.orgId,
              role: invitation.role,
            },
          });
          await tx.invitation.update({
            where: { id: invitation.id },
            data: { acceptedAt: new Date() },
          });
        } else {
          const org = await tx.organization.create({
            data: { name: dto.orgName! },
          });
          await tx.membership.create({
            data: { userId: createdUser.id, orgId: org.id, role: Role.OWNER },
          });
        }

        return createdUser;
      });
    } catch (error) {
      // The findUnique above is only a fast path for the common case; it can't
      // prevent two concurrent signups racing past it. The unique index is the
      // real arbiter, so translate its violation rather than 500-ing.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'An account with this email already exists',
        );
      }
      throw error;
    }

    // Outside the catch on purpose: only the write above can raise P2002, and a
    // failure issuing tokens must not be reported as "email already exists".
    return this.buildAuthResponse(toSafeUser(user), device);
  }

  /**
   * Used by LocalStrategy. Every failure path returns the same message *and* takes
   * the same time — both matter, since identical strings alone still leak account
   * existence through response latency.
   */
  async validateLocalUser(email: string, password: string): Promise<SafeUser> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });

    // No account, or an OAuth-only account with no password set. Compare against a
    // dummy hash anyway so this branch is indistinguishable from a wrong password.
    if (!user?.passwordHash) {
      await bcrypt.compare(password, TIMING_EQUALISER_HASH);
      throw new UnauthorizedException('Invalid email or password');
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return toSafeUser(user);
  }

  /** Used by GoogleStrategy. Finds by googleId, links an existing email/password account, or creates a new user + org. */
  async validateOAuthUser(profile: GoogleProfile): Promise<SafeUser> {
    const email = profile.email.toLowerCase();

    const byGoogleId = await this.prisma.user.findUnique({
      where: { googleId: profile.googleId },
    });
    if (byGoogleId) {
      return toSafeUser(byGoogleId);
    }

    const byEmail = await this.prisma.user.findUnique({ where: { email } });
    if (byEmail) {
      const linked = await this.prisma.user.update({
        where: { id: byEmail.id },
        data: { googleId: profile.googleId },
      });
      return toSafeUser(linked);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: { email, name: profile.name, googleId: profile.googleId },
      });
      const org = await tx.organization.create({
        data: { name: `${profile.name ?? email}'s Organization` },
      });
      await tx.membership.create({
        data: { userId: createdUser.id, orgId: org.id, role: Role.OWNER },
      });
      return createdUser;
    });

    return toSafeUser(created);
  }

  login(user: SafeUser, device: DeviceContext = {}): Promise<AuthResult> {
    return this.buildAuthResponse(user, device);
  }

  /**
   * Exchange a refresh token for a new pair. The old refresh token is consumed —
   * clients must store the one returned here, because replaying the old one is
   * treated as theft and kills the session (see RefreshTokenService.rotate).
   *
   * This is also where a deleted account's session finally dies: rotation checks the
   * user still exists, the same way JwtStrategy does for access tokens.
   */
  async refresh(
    presentedToken: string,
    device: DeviceContext = {},
  ): Promise<AuthResult> {
    const rotated = await this.refreshTokens.rotate(presentedToken, device);

    const user = await this.prisma.user.findUnique({
      where: { id: rotated.userId },
    });
    if (!user) {
      // The cascade delete should have removed the row we just rotated, so this is
      // a race, not a normal path. Fail closed and take the new token with it.
      await this.refreshTokens.revokeAllForUser(rotated.userId);
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    return {
      accessToken: this.signAccessToken(user.id, user.email, rotated.familyId),
      refreshToken: rotated.token,
      expiresIn: this.accessTokenTtl,
      user: toSafeUser(user),
    };
  }

  /**
   * Ends the session the refresh token belongs to. The access token issued alongside
   * it stays valid until it expires — that is the price of stateless access tokens,
   * and the reason they are short-lived.
   */
  logout(presentedToken: string): Promise<void> {
    return this.refreshTokens.revokeSessionByToken(presentedToken);
  }

  /**
   * Ends every session the user has, on every device — *immediately*, unlike ending
   * a single one.
   *
   * Revoking the refresh tokens alone would leave already-issued access tokens
   * working for up to their remaining lifetime. Stamping `sessionsRevokedAt` closes
   * that window: `JwtStrategy` rejects any token issued before this instant, at no
   * extra cost, because it already reads the user row on every request.
   *
   * That includes the token making this call. Signing out everywhere means here too.
   */
  async logoutAll(userId: string): Promise<{ revokedSessions: number }> {
    // Deliberately in this order rather than one transaction. Revoking the tokens is
    // the durable part; the epoch stamp only shortens the tail. If the stamp failed
    // we'd still be logged out, just not instantly — whereas stamping first and
    // failing to revoke would let a client refresh straight back into a live session.
    const revokedSessions = await this.refreshTokens.revokeAllForUser(userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: { sessionsRevokedAt: new Date() },
    });
    return { revokedSessions };
  }

  /** The user's live sessions, with the one this request came from marked. */
  async listSessions(user: AuthenticatedUser): Promise<SessionView[]> {
    const sessions = await this.refreshTokens.listSessions(user.id);
    return sessions.map((session) => ({
      ...session,
      current: session.id === user.sessionId,
    }));
  }

  /** Ends one session by id — "log out that device". */
  revokeSession(userId: string, sessionId: string): Promise<void> {
    return this.refreshTokens.revokeSession(userId, sessionId);
  }

  async me(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        memberships: {
          select: {
            role: true,
            org: { select: { id: true, name: true } },
          },
        },
      },
    });
  }

  /** `sid` names the session, so a client can tell which entry in its session list is itself. */
  private signAccessToken(
    userId: string,
    email: string,
    sessionId: string,
  ): string {
    return this.jwt.sign({ sub: userId, email, sid: sessionId });
  }

  /** Issues a fresh pair and starts a new refresh-token family — one login, one session. */
  private async buildAuthResponse(
    user: SafeUser,
    device: DeviceContext,
  ): Promise<AuthResult> {
    const issued = await this.refreshTokens.issueForNewSession(user.id, device);
    // Defense in depth: Omit<> only erases the type, not the runtime property, so a
    // caller handing us a full User would otherwise leak passwordHash. Rebuild rather
    // than `delete`, so we don't mutate the caller's object as a side effect.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to exclude it
    const { passwordHash, ...safeUser } = user as SafeUser & {
      passwordHash?: unknown;
    };
    return {
      accessToken: this.signAccessToken(user.id, user.email, issued.familyId),
      refreshToken: issued.token,
      expiresIn: this.accessTokenTtl,
      user: safeUser,
    };
  }
}
