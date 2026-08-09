import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { Role } from '../generated/prisma/enums';
import { SignupDto } from './dto/signup.dto';
import { SafeUser, toSafeUser } from './types/safe-user';

const BCRYPT_ROUNDS = 10;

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

    const user = await this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: { email, passwordHash, name: dto.name },
      });
      const org = await tx.organization.create({ data: { name: dto.orgName } });
      await tx.membership.create({
        data: { userId: createdUser.id, orgId: org.id, role: Role.OWNER },
      });
      return createdUser;
    });

    return this.buildAuthResponse(toSafeUser(user));
  }

  /** Used by LocalStrategy. Throws UnauthorizedException on any mismatch (no user enumeration). */
  async validateLocalUser(email: string, password: string): Promise<SafeUser> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
    if (!user || !user.passwordHash) {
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
    // Defense in depth: Omit<> only erases the type, not the runtime property,
    // so a caller passing a full User would silently leak passwordHash without this.
    if ('passwordHash' in user) {
      delete (user as { passwordHash?: unknown }).passwordHash;
    }
    return { accessToken, user };
  }
}
