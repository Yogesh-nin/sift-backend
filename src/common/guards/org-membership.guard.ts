import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser, OrgContext } from '../types/request-context';

type OrgScopedRequest = Request &
  Partial<OrgContext> & { user?: AuthenticatedUser };

/**
 * Resolves req.orgId / req.role from the `:orgId` route param, verified against
 * the authenticated user's actual membership in the DB — never trusted as given.
 *
 * **Registered globally** (APP_GUARD in AppModule, after JwtAuthGuard), so org
 * scoping is opt-*out* the way JwtAuthGuard already makes authentication opt-out.
 * It used to be attached per route with `@UseGuards`, which meant a new controller
 * that forgot the decorator got no membership check at all — and, because
 * `CurrentOrg` then yielded `undefined` and Prisma silently drops `undefined`
 * conditions from a WHERE clause, the leak would have been a successful 200.
 * A route can no longer opt in or out by accident: having an `:orgId` param *is*
 * the opt-in.
 */
@Injectable()
export class OrgMembershipGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<OrgScopedRequest>();
    const orgId = request.params?.orgId;

    // Not an org-scoped route — nothing to verify, and nothing downstream will
    // ask for the context (CurrentOrg throws rather than yielding undefined).
    if (typeof orgId !== 'string' || !orgId) {
      return true;
    }

    const userId = request.user?.id;
    if (!userId) {
      throw new ForbiddenException('Organization context is required');
    }

    const membership = await this.prisma.membership.findUnique({
      where: { userId_orgId: { userId, orgId } },
    });

    if (!membership) {
      throw new ForbiddenException('You are not a member of this organization');
    }

    request.orgId = membership.orgId;
    request.role = membership.role;
    return true;
  }
}
