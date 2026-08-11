import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { EmailVerifiedGuard } from './email-verified.guard';
import { AuthenticatedUser } from '../types/request-context';

function makeContext(user?: Partial<AuthenticatedUser>) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('EmailVerifiedGuard', () => {
  const guard = new EmailVerifiedGuard();

  it('allows a caller whose address has been proven', () => {
    expect(
      guard.canActivate(
        makeContext({ id: 'u1', email: 'a@example.com', emailVerified: true }),
      ),
    ).toBe(true);
  });

  it('rejects a caller whose address is still only a claim', () => {
    expect(() =>
      guard.canActivate(
        makeContext({ id: 'u1', email: 'a@example.com', emailVerified: false }),
      ),
    ).toThrow(ForbiddenException);
  });

  // Fail closed. A missing user means the guard ran somewhere JwtAuthGuard hadn't,
  // and "absent" must never read as "fine".
  it('rejects when there is no authenticated user at all', () => {
    expect(() => guard.canActivate(makeContext(undefined))).toThrow(
      ForbiddenException,
    );
  });
});
