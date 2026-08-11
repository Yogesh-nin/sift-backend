import {
  createParamDecorator,
  ExecutionContext,
  InternalServerErrorException,
} from '@nestjs/common';
import type { Request } from 'express';
import { OrgContext } from '../types/request-context';

type RequestWithOrg = Request & Partial<OrgContext>;

/**
 * Returns the org-scoped context set by OrgMembershipGuard.
 * Never derive this from body/query params directly — always go through the guard.
 *
 * **Fails closed.** This used to read `request.orgId!`, which is a *compile-time*
 * claim and nothing more: on a route where the guard never ran, `orgId` is
 * `undefined` and the assertion happily handed that over. It would then reach a
 * query as `where: { orgId: undefined }` — and Prisma reads an `undefined` value
 * as "this condition was not supplied" and drops it from the WHERE clause
 * entirely, returning every tenant's rows with a 200 and no error anywhere.
 *
 * A missing context is a wiring mistake, not a client error, so this raises 500
 * rather than 403: the first request in development fails loudly instead of the
 * route quietly leaking in production.
 */
export const CurrentOrg = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): OrgContext => {
    const request = ctx.switchToHttp().getRequest<RequestWithOrg>();

    if (!request.orgId || !request.role) {
      throw new InternalServerErrorException(
        'Organization context is missing — OrgMembershipGuard did not run for this route',
      );
    }

    return { orgId: request.orgId, role: request.role };
  },
);
