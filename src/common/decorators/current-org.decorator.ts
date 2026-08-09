import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { OrgContext } from '../types/request-context';

type RequestWithOrg = Request & Partial<OrgContext>;

/**
 * Returns the org-scoped context set by OrgMembershipGuard.
 * Never derive this from body/query params directly — always go through the guard.
 */
export const CurrentOrg = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): OrgContext => {
    const request = ctx.switchToHttp().getRequest<RequestWithOrg>();
    return { orgId: request.orgId!, role: request.role! };
  },
);
