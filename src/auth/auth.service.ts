import {
  ConflictException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { Invitation, Prisma } from '../generated/prisma/client';
import { Role } from '../generated/prisma/enums';
import { SignupDto } from './dto/signup.dto';
import { SafeUser, toSafeUser } from './types/safe-user';
import { assertInvitationUsable } from '../orgs/invitation-validation';
import { defaultOrgName } from '../orgs/default-org-name';
import type { AuthenticatedUser } from '../common/types/request-context';
import {
  DeviceContext,
  RefreshTokenService,
  SessionSummary,
} from './refresh-token.service';
import { accessTokenTtlSeconds } from './auth.constants';
import { EmailVerificationService } from './email-verification.service';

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
  private readonly logger = new Logger(AuthService.name);
  private readonly accessTokenTtl: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly emailVerification: EmailVerificationService,
    config: ConfigService,
  ) {
    this.accessTokenTtl = accessTokenTtlSeconds(config);
  }

  async signup(
    dto: SignupDto,
    device: DeviceContext = {},
  ): Promise<AuthResult> {
    const email = dto.email.toLowerCase();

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
      user = await this.prisma.$transaction((tx) =>
        this.provisionNewAccount(
          tx,
          { email, name: dto.name, passwordHash },
          invitation,
        ),
      );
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

    // An invited signup already proved the address by holding the token, so only
    // the plain path needs a link. Awaited but internally best-effort: a mail
    // failure is logged, never surfaced as a failed signup.
    if (!invitation) {
      await this.emailVerification.sendVerificationEmail(user);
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

  /**
   * Creates the user row and settles which organization they land in — the one
   * step both signup paths must agree on.
   *
   * With an invitation: join the inviting org at the invited role and consume the
   * invitation. No organization is created, because an invited user should never
   * end up owning a throwaway org they didn't ask for.
   *
   * Without one: found an organization named by `defaultOrgName` and become its
   * OWNER, so a new account always has somewhere to work rather than an empty state.
   *
   * Runs inside the caller's transaction — the user, the org and the membership
   * are one atomic unit, and a partially-provisioned account is not a state any
   * later code should have to reason about.
   */
  private async provisionNewAccount(
    tx: Prisma.TransactionClient,
    identity: {
      email: string;
      name?: string | null;
      passwordHash?: string;
      googleId?: string;
    },
    invitation: Invitation | null,
  ) {
    // Two of the three ways in already prove the address, so they should not have
    // to go and prove it again:
    //   - an invitation token was delivered to that inbox, and holding it is
    //     evidence of reading it;
    //   - Google asserted it, and GoogleStrategy rejects profiles whose
    //     `email_verified` is false before we ever get here.
    // Plain email/password signup proves nothing, and stays unverified until the
    // link is clicked.
    const provenAddress = Boolean(invitation) || Boolean(identity.googleId);

    const user = await tx.user.create({
      data: {
        email: identity.email,
        name: identity.name,
        passwordHash: identity.passwordHash,
        googleId: identity.googleId,
        emailVerifiedAt: provenAddress ? new Date() : null,
      },
    });

    if (invitation) {
      await tx.membership.create({
        data: {
          userId: user.id,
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
        data: { name: defaultOrgName(identity.name, identity.email) },
      });
      await tx.membership.create({
        data: { userId: user.id, orgId: org.id, role: Role.OWNER },
      });
    }

    return user;
  }

  /** Used by GoogleStrategy. Finds by googleId, links an existing email/password account, or provisions a new account. */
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
      return toSafeUser(
        await this.linkGoogleAccount(byEmail, profile.googleId),
      );
    }

    // No invitation is ever passed here: the OAuth callback is a redirect and
    // carries no token, so an invited user signing in with Google founds an org
    // of their own and has to redeem the invitation afterwards via
    // GET /orgs/invitations/mine. Threading the token through the OAuth `state`
    // parameter would close that gap — see docs/decisions.md D-40.
    const created = await this.prisma.$transaction((tx) =>
      this.provisionNewAccount(
        tx,
        { email, name: profile.name, googleId: profile.googleId },
        null,
      ),
    );

    return toSafeUser(created);
  }

  /**
   * Attaches a Google identity to an account that already holds the same address.
   *
   * The branch matters. If the local account had **verified** that address, then
   * two independent proofs point at one person and linking is simply correct.
   *
   * If it had not, the local account only ever *claimed* the address — anyone can
   * type one at signup — while Google has now proved it. That asymmetry is the
   * account pre-hijacking attack: register `victim@example.com` with a password
   * you know, wait for the real owner to sign in with Google, and the merge hands
   * you a live account they believe is theirs.
   *
   * So the proof wins over the claim. We link and mark the address verified, but
   * the unverified password is discarded and every session opened under it dies
   * immediately. Nothing an attacker set up survives; the legitimate user who
   * simply never clicked their link keeps the account and signs in with Google
   * (and can set a new password once a reset flow exists — see the audit's L-1).
   */
  private async linkGoogleAccount(
    existing: { id: string; emailVerifiedAt: Date | null },
    googleId: string,
  ) {
    if (existing.emailVerifiedAt) {
      return this.prisma.user.update({
        where: { id: existing.id },
        data: { googleId },
      });
    }

    const now = new Date();
    const linked = await this.prisma.user.update({
      where: { id: existing.id },
      data: {
        googleId,
        emailVerifiedAt: now,
        // Untrusted by construction: it was set against an address nobody had proven.
        passwordHash: null,
        // Kills outstanding access tokens on the next request (D-38), so the
        // takeover window isn't one access-token lifetime long.
        sessionsRevokedAt: now,
        emailVerificationTokenHash: null,
        emailVerificationSentAt: null,
      },
    });
    await this.refreshTokens.revokeAllForUser(existing.id);

    this.logger.warn(
      `Linked Google identity to unverified local account ${existing.id}; ` +
        'discarded its password and revoked all sessions',
    );
    return linked;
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

  /** Consumes a confirmation token and marks the address proven. */
  verifyEmail(token: string, email?: string): Promise<{ email: string }> {
    return this.emailVerification.verify(token, email);
  }

  /** Issues a fresh confirmation link, replacing any outstanding one. */
  resendVerificationEmail(userId: string): Promise<void> {
    return this.emailVerification.resend(userId);
  }

  /** Ends one session by id — "log out that device". */
  revokeSession(userId: string, sessionId: string): Promise<void> {
    return this.refreshTokens.revokeSession(userId, sessionId);
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        emailVerifiedAt: true,
        memberships: {
          select: {
            role: true,
            org: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!user) {
      return null;
    }

    // Reported as a boolean rather than the timestamp: the client's only question
    // is whether to show the "confirm your email" prompt, and *when* it happened
    // isn't its business.
    const { emailVerifiedAt, ...rest } = user;
    return { ...rest, emailVerified: emailVerifiedAt !== null };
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
