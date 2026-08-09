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
 * Must run after JwtAuthGuard (needs req.user already set).
 */
@Injectable()
export class OrgMembershipGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<OrgScopedRequest>();
    const orgId = request.params.orgId;
    const userId = request.user?.id;

    if (typeof orgId !== 'string' || !orgId || !userId) {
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
