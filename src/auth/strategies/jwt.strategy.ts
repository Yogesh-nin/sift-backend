import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../../common/types/request-context';

interface JwtPayload {
  sub: string;
  email: string;
  /** Refresh-token family this token was issued under. Optional: tokens minted before sessions existed don't carry it. */
  sid?: string;
  /** Issued-at, in seconds. Added by jsonwebtoken; compared against the user's revocation epoch. */
  iat: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET')!,
    });
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    // Re-check the user still exists on every request, so a deleted account's
    // outstanding tokens stop working immediately rather than at expiry.
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      // emailVerifiedAt rides along free — this row was being read anyway, which is
      // the same argument that made sessionsRevokedAt cheap (D-38).
      select: {
        id: true,
        email: true,
        sessionsRevokedAt: true,
        emailVerifiedAt: true,
      },
    });
    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }

    // "Log out everywhere" epoch. Revoking refresh tokens alone would leave already
    // issued access tokens working for up to their full lifetime; this closes that
    // window at no extra cost, because the lookup above was happening anyway.
    if (
      user.sessionsRevokedAt &&
      payload.iat < epochSeconds(user.sessionsRevokedAt)
    ) {
      throw new UnauthorizedException('Session has been revoked');
    }

    return {
      id: user.id,
      email: user.email,
      sessionId: payload.sid,
      emailVerified: user.emailVerifiedAt !== null,
    };
  }
}

/**
 * Truncated to whole seconds to match `iat`'s resolution.
 *
 * Comparing against milliseconds would reject a token minted in the same second as
 * the revocation — `iat` rounds *down*, so a login 400ms after a logout-all would
 * hand back an access token that instantly fails. Erring the other way lets a token
 * issued within that same second survive, which is the harmless direction.
 */
function epochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}
