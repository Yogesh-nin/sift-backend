import { ExecutionContext, InternalServerErrorException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { CurrentOrg } from './current-org.decorator';
import { Role } from '../../generated/prisma/enums';

/**
 * `createParamDecorator` hides its factory behind route metadata, so applying the
 * decorator to a throwaway handler and reading it back is the only way to call the
 * thing under test directly.
 */
function factoryOf(decorator: () => ParameterDecorator) {
  class Probe {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the parameter exists only to carry the decorator
    handler(@decorator() _org: unknown) {}
  }
  const metadata = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    Probe,
    'handler',
  ) as Record<
    string,
    { factory: (data: unknown, ctx: ExecutionContext) => unknown }
  >;
  return metadata[Object.keys(metadata)[0]].factory;
}

function contextWith(request: Record<string, unknown>) {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('CurrentOrg', () => {
  const factory = factoryOf(CurrentOrg);

  it('returns the context OrgMembershipGuard verified', () => {
    expect(
      factory(undefined, contextWith({ orgId: 'org-1', role: Role.ADMIN })),
    ).toEqual({ orgId: 'org-1', role: Role.ADMIN });
  });

  /**
   * The reason this decorator has a test at all.
   *
   * It used to read `request.orgId!`, which asserts at compile time and checks
   * nothing at runtime. On a route where the guard never ran that yielded
   * `undefined`, which reaches a query as `where: { orgId: undefined }` — and
   * Prisma treats an `undefined` value as "condition not supplied" and drops it,
   * returning every tenant's rows with a 200 and no error anywhere.
   *
   * Throwing instead means a route missing its guard fails on the first request
   * in development rather than leaking quietly in production.
   */
  it('throws rather than yielding an undefined orgId when the guard did not run', () => {
    expect(() => factory(undefined, contextWith({}))).toThrow(
      InternalServerErrorException,
    );
  });

  it('throws when the role is missing too', () => {
    expect(() => factory(undefined, contextWith({ orgId: 'org-1' }))).toThrow(
      InternalServerErrorException,
    );
  });
});
