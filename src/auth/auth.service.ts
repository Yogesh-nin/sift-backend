import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { Role } from '../generated/prisma/enums';
import { SignupDto } from './dto/signup.dto';
import { SafeUser, toSafeUser } from './types/safe-user';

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

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async signup(
    dto: SignupDto,
  ): Promise<{ accessToken: string; user: SafeUser }> {
    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);

    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
          data: { email, passwordHash, name: dto.name },
        });
        const org = await tx.organization.create({
          data: { name: dto.orgName },
        });
        await tx.membership.create({
          data: { userId: createdUser.id, orgId: org.id, role: Role.OWNER },
        });
        return createdUser;
      });

      return this.buildAuthResponse(toSafeUser(user));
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

  login(user: SafeUser): { accessToken: string; user: SafeUser } {
    return this.buildAuthResponse(user);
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

  private buildAuthResponse(user: SafeUser): {
    accessToken: string;
    user: SafeUser;
  } {
    const accessToken = this.jwt.sign({ sub: user.id, email: user.email });
    // Defense in depth: Omit<> only erases the type, not the runtime property, so a
    // caller handing us a full User would otherwise leak passwordHash. Rebuild rather
    // than `delete`, so we don't mutate the caller's object as a side effect.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to exclude it
    const { passwordHash, ...safeUser } = user as SafeUser & {
      passwordHash?: unknown;
    };
    return { accessToken, user: safeUser };
  }
}
