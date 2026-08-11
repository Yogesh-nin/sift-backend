import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthenticatedUser } from '../types/request-context';

/**
 * Requires the caller to have proven ownership of their email address.
 *
 * Applied to the routes that authorize *on* an email address — discovering and
 * redeeming invitations addressed to you. Without it, `assertInvitationUsable`'s
 * email comparison is checking one attacker-supplied string against another:
 * anyone could register a colleague's address, list their pending invitations,
 * and accept one, landing in an organization at the invited role.
 *
 * Deliberately opt-in rather than global. Most of the API doesn't authorize on
 * email, and locking a new account out of everything until it verifies is a
 * product decision, not a security one — this guard only covers the routes where
 * the address itself is the credential.
 *
 * Costs no extra query: JwtStrategy already reads the user row per request and
 * puts the flag on `req.user`, so this is a property read.
 */
@Injectable()
export class EmailVerifiedGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: AuthenticatedUser }>();

    if (!request.user?.emailVerified) {
      throw new ForbiddenException(
        'Confirm your email address before using invitations addressed to it',
      );
    }

    return true;
  }
}
