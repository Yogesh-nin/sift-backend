import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { OrgMembershipGuard } from './org-membership.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { Role } from '../../generated/prisma/enums';

type FakeRequest = {
  params: Record<string, string>;
  user?: { id: string };
  orgId?: string;
  role?: Role;
};

function makeContext(params: Record<string, string>, user?: { id: string }) {
  const request: FakeRequest = { params, user };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { context, request };
}

describe('OrgMembershipGuard', () => {
  let prisma: { membership: { findUnique: jest.Mock } };
  let guard: OrgMembershipGuard;

  beforeEach(() => {
    prisma = { membership: { findUnique: jest.fn() } };
    guard = new OrgMembershipGuard(prisma as unknown as PrismaService);
  });

  // Now registered globally, so it sees every request. A route with no :orgId is
  // simply not org-scoped — it must pass through untouched rather than 403.
  // Nothing downstream can then mistake "no context" for "any org": CurrentOrg
  // throws instead of yielding undefined.
  it('passes through routes that have no orgId param, without querying', async () => {
    const { context, request } = makeContext({}, { id: 'user-1' });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(prisma.membership.findUnique).not.toHaveBeenCalled();
    expect(request.orgId).toBeUndefined();
    expect(request.role).toBeUndefined();
  });

  it('rejects when there is no authenticated user', async () => {
    const { context } = makeContext({ orgId: 'org-1' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rejects when the user has no membership in that org', async () => {
    prisma.membership.findUnique.mockResolvedValue(null);
    const { context } = makeContext({ orgId: 'org-1' }, { id: 'user-1' });

    await expect(guard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
    expect(prisma.membership.findUnique).toHaveBeenCalledWith({
      where: { userId_orgId: { userId: 'user-1', orgId: 'org-1' } },
    });
  });

  it('attaches orgId/role from the verified DB membership and allows the request', async () => {
    prisma.membership.findUnique.mockResolvedValue({
      orgId: 'org-1',
      role: Role.ADMIN,
    });
    const { context, request } = makeContext(
      { orgId: 'org-1' },
      { id: 'user-1' },
    );

    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(request.orgId).toBe('org-1');
    expect(request.role).toBe(Role.ADMIN);
  });
});
