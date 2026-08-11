import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { RefreshTokenService } from './refresh-token.service';
import { EmailVerificationService } from './email-verification.service';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { Role } from '../generated/prisma/enums';

// bcrypt's compare/hash are native bindings and can't be jest.spyOn'd directly.
jest.mock('bcrypt');
const mockedBcryptCompare = bcrypt.compare as unknown as jest.Mock;

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    invitation: {
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let jwt: { sign: jest.Mock };
  let emailVerification: {
    sendVerificationEmail: jest.Mock;
    resend: jest.Mock;
    verify: jest.Mock;
  };
  let refreshTokens: {
    issueForNewSession: jest.Mock;
    rotate: jest.Mock;
    revokeSessionByToken: jest.Mock;
    revokeAllForUser: jest.Mock;
    listSessions: jest.Mock;
    revokeSession: jest.Mock;
  };

  const rawUser = {
    id: 'user-1',
    email: 'alice@example.com',
    passwordHash: 'hashed-password',
    name: 'Alice',
    googleId: null,
    emailVerifiedAt: null as Date | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(async () => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      invitation: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      // Simulates an interactive transaction by invoking the callback with
      // the same mock client — good enough for unit-testing branching logic.
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    jwt = { sign: jest.fn().mockReturnValue('signed.jwt.token') };
    emailVerification = {
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
      resend: jest.fn().mockResolvedValue(undefined),
      verify: jest.fn(),
    };
    refreshTokens = {
      issueForNewSession: jest.fn().mockResolvedValue({
        token: 'refresh-token-1',
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: 'family-1',
      }),
      rotate: jest.fn(),
      revokeSessionByToken: jest.fn().mockResolvedValue(undefined),
      revokeAllForUser: jest.fn().mockResolvedValue(0),
      listSessions: jest.fn().mockResolvedValue([]),
      revokeSession: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
        { provide: RefreshTokenService, useValue: refreshTokens },
        {
          provide: EmailVerificationService,
          useValue: emailVerification,
        },
        { provide: ConfigService, useValue: { get: () => 900 } },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('signup', () => {
    it('creates a user, an org named after them, and an OWNER membership', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue(rawUser);
      const organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-1' }),
      };
      const membership = { create: jest.fn().mockResolvedValue({}) };
      (prisma as unknown as Record<string, unknown>).organization =
        organization;
      (prisma as unknown as Record<string, unknown>).membership = membership;

      await service.signup({
        email: 'Alice@Example.com',
        password: 'password123',
        name: 'Alice',
      });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'alice@example.com' }),
        }),
      );
      // Signup takes no org name — it is derived, and must match what the Google
      // path derives for the same person.
      expect(organization.create).toHaveBeenCalledWith({
        data: { name: "Alice's Organization" },
      });
      expect(membership.create).toHaveBeenCalledWith({
        data: { userId: rawUser.id, orgId: 'org-1', role: Role.OWNER },
      });
    });

    // Plain signup proves nothing about the address, so the account starts
    // unverified and gets a link. Returning that token in the HTTP response
    // instead — the way invitations do — would defeat the entire feature, since
    // the attacker is precisely the person who typed the address.
    it('leaves a password signup unverified and mails a confirmation link', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue(rawUser);
      (prisma as unknown as Record<string, unknown>).organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-1' }),
      };
      (prisma as unknown as Record<string, unknown>).membership = {
        create: jest.fn().mockResolvedValue({}),
      };

      const result = await service.signup({
        email: 'alice@example.com',
        password: 'password123',
        name: 'Alice',
      });

      const [args] = prisma.user.create.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(args.data.emailVerifiedAt).toBeNull();
      expect(emailVerification.sendVerificationEmail).toHaveBeenCalledWith(
        rawUser,
      );
      // The token must never travel back over the API.
      expect(JSON.stringify(result)).not.toContain('emailVerificationToken');
    });

    it('rejects a duplicate email without touching the DB further', async () => {
      prisma.user.findUnique.mockResolvedValue(rawUser);

      await expect(
        service.signup({
          email: 'alice@example.com',
          password: 'password123',
          name: 'Alice',
        }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    describe('through an invitation', () => {
      const invitation = {
        id: 'invite-1',
        orgId: 'org-inviting',
        email: 'carol@example.com',
        role: Role.ADMIN,
        token: 'tok-1',
        acceptedAt: null as Date | null,
        expiresAt: new Date(Date.now() + 60_000),
      };

      const invitedUser = { ...rawUser, id: 'user-9', email: invitation.email };

      it('joins the inviting org at the invited role and creates no org', async () => {
        prisma.user.findUnique.mockResolvedValue(null);
        prisma.user.create.mockResolvedValue(invitedUser);
        prisma.invitation.findUnique.mockResolvedValue(invitation);
        const organization = { create: jest.fn() };
        const membership = { create: jest.fn().mockResolvedValue({}) };
        (prisma as unknown as Record<string, unknown>).organization =
          organization;
        (prisma as unknown as Record<string, unknown>).membership = membership;

        await service.signup({
          email: invitation.email,
          password: 'password123',
          name: 'Carol',
          invitationToken: 'tok-1',
        });

        // The point of the flow: no throwaway organization.
        expect(organization.create).not.toHaveBeenCalled();
        expect(membership.create).toHaveBeenCalledWith({
          data: {
            userId: 'user-9',
            orgId: 'org-inviting',
            role: Role.ADMIN,
          },
        });
        // Single-use: the invitation is consumed in the same transaction.
        expect(prisma.invitation.update).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'invite-1' } }),
        );

        // Holding a token that was mailed to this address already proves inbox
        // access, so don't send a second link asking them to prove it again.
        const [args] = prisma.user.create.mock.calls[0] as [
          { data: Record<string, unknown> },
        ];
        expect(args.data.emailVerifiedAt).toEqual(expect.any(Date));
        expect(emailVerification.sendVerificationEmail).not.toHaveBeenCalled();
      });

      it('rejects a token issued to a different email', async () => {
        prisma.user.findUnique.mockResolvedValue(null);
        prisma.invitation.findUnique.mockResolvedValue(invitation);

        await expect(
          service.signup({
            email: 'impostor@example.com',
            password: 'password123',
            name: 'Impostor',
            invitationToken: 'tok-1',
          }),
        ).rejects.toThrow(ForbiddenException);
        expect(prisma.user.create).not.toHaveBeenCalled();
      });

      it('rejects an expired token', async () => {
        prisma.user.findUnique.mockResolvedValue(null);
        prisma.invitation.findUnique.mockResolvedValue({
          ...invitation,
          expiresAt: new Date(Date.now() - 60_000),
        });

        await expect(
          service.signup({
            email: invitation.email,
            password: 'password123',
            name: 'Carol',
            invitationToken: 'tok-1',
          }),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.user.create).not.toHaveBeenCalled();
      });
    });

    // Regression: the pre-check can't stop two concurrent signups racing past it.
    // The insert that loses used to escape as a 500 instead of a 409.
    it('translates a unique-constraint race into a 409 rather than a 500', async () => {
      prisma.user.findUnique.mockResolvedValue(null); // pre-check sees nothing
      prisma.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['email'] },
        }),
      );
      (prisma as unknown as Record<string, unknown>).organization = {
        create: jest.fn(),
      };
      (prisma as unknown as Record<string, unknown>).membership = {
        create: jest.fn(),
      };

      await expect(
        service.signup({
          email: 'alice@example.com',
          password: 'password123',
          name: 'Alice',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('never leaks passwordHash in the response, even if a caller passes the raw user through', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue(rawUser);
      (prisma as unknown as Record<string, unknown>).organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-1' }),
      };
      (prisma as unknown as Record<string, unknown>).membership = {
        create: jest.fn().mockResolvedValue({}),
      };

      const result = await service.signup({
        email: 'alice@example.com',
        password: 'password123',
        name: 'Alice',
      });

      expect(result.user).not.toHaveProperty('passwordHash');
    });

    it('issues a refresh token alongside the access token', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue(rawUser);
      (prisma as unknown as Record<string, unknown>).organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-1' }),
      };
      (prisma as unknown as Record<string, unknown>).membership = {
        create: jest.fn().mockResolvedValue({}),
      };

      const result = await service.signup({
        email: 'alice@example.com',
        password: 'password123',
        name: 'Alice',
      });

      expect(result).toMatchObject({
        accessToken: 'signed.jwt.token',
        refreshToken: 'refresh-token-1',
        expiresIn: 900,
      });
      // A signup is a new session, not a continuation of one.
      expect(refreshTokens.issueForNewSession).toHaveBeenCalledWith(
        rawUser.id,
        expect.anything(),
      );
    });
  });

  describe('refresh', () => {
    it('returns a new pair for a valid refresh token', async () => {
      refreshTokens.rotate.mockResolvedValue({
        userId: rawUser.id,
        token: 'refresh-token-2',
        expiresAt: new Date(),
        familyId: 'family-1',
      });
      prisma.user.findUnique.mockResolvedValue(rawUser);

      const result = await service.refresh('refresh-token-1');

      expect(result.refreshToken).toBe('refresh-token-2');
      expect(result.accessToken).toBe('signed.jwt.token');
      expect(result.user).not.toHaveProperty('passwordHash');
      // Rotation must not start a new family — that would leave the old chain live.
      expect(refreshTokens.issueForNewSession).not.toHaveBeenCalled();
    });

    it('propagates rejection of an invalid token without minting anything', async () => {
      refreshTokens.rotate.mockRejectedValue(
        new UnauthorizedException('Invalid or expired refresh token'),
      );

      await expect(service.refresh('bogus')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(jwt.sign).not.toHaveBeenCalled();
    });

    // The token row cascades away with the user, so this is a race rather than a
    // normal path — but issuing an access token for a deleted account would be worse.
    it('fails closed and revokes everything if the user vanished mid-rotation', async () => {
      refreshTokens.rotate.mockResolvedValue({
        userId: rawUser.id,
        token: 'refresh-token-2',
        expiresAt: new Date(),
        familyId: 'family-1',
      });
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.refresh('refresh-token-1')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(refreshTokens.revokeAllForUser).toHaveBeenCalledWith(rawUser.id);
      expect(jwt.sign).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('revokes the presented session', async () => {
      await service.logout('refresh-token-1');

      expect(refreshTokens.revokeSessionByToken).toHaveBeenCalledWith(
        'refresh-token-1',
      );
    });

    it('reports how many sessions logout-all ended', async () => {
      refreshTokens.revokeAllForUser.mockResolvedValue(3);

      await expect(service.logoutAll(rawUser.id)).resolves.toEqual({
        revokedSessions: 3,
      });
      expect(refreshTokens.revokeAllForUser).toHaveBeenCalledWith(rawUser.id);
    });

    // Revoking refresh tokens alone would leave issued access tokens working for up
    // to their full lifetime; the epoch is what makes "everywhere" mean "now".
    it('stamps a revocation epoch so existing access tokens die immediately', async () => {
      await service.logoutAll(rawUser.id);

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: rawUser.id },
        data: { sessionsRevokedAt: expect.any(Date) },
      });
    });
  });

  describe('sessions', () => {
    it('marks the session the request was made from', async () => {
      refreshTokens.listSessions.mockResolvedValue([
        { id: 'family-1' },
        { id: 'family-2' },
      ]);

      const sessions = await service.listSessions({
        id: rawUser.id,
        email: rawUser.email,
        sessionId: 'family-2',
        emailVerified: true,
      });

      expect(sessions.map((s) => s.current)).toEqual([false, true]);
    });

    it('marks nothing current when the token predates session ids', async () => {
      refreshTokens.listSessions.mockResolvedValue([{ id: 'family-1' }]);

      const sessions = await service.listSessions({
        id: rawUser.id,
        email: rawUser.email,
        emailVerified: true,
      });

      expect(sessions[0].current).toBe(false);
    });

    it('passes the caller id through so revocation is scoped to their own sessions', async () => {
      await service.revokeSession(rawUser.id, 'family-9');

      expect(refreshTokens.revokeSession).toHaveBeenCalledWith(
        rawUser.id,
        'family-9',
      );
    });
  });

  describe('validateLocalUser', () => {
    it('rejects when no user exists for the email', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(
        service.validateLocalUser('nobody@example.com', 'password123'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects an OAuth-only account (no passwordHash) attempting password login', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...rawUser,
        passwordHash: null,
      });

      await expect(
        service.validateLocalUser('alice@example.com', 'password123'),
      ).rejects.toThrow(UnauthorizedException);
    });

    // Regression: an early return here skipped bcrypt entirely, making an unknown
    // email answer ~21x faster than a known one — a measurable enumeration oracle.
    it('still runs a bcrypt comparison when no user exists, to equalise timing', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      mockedBcryptCompare.mockResolvedValue(false);

      await expect(
        service.validateLocalUser('nobody@example.com', 'password123'),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockedBcryptCompare).toHaveBeenCalledTimes(1);
    });

    it('still runs a bcrypt comparison for an OAuth-only account', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...rawUser,
        passwordHash: null,
      });
      mockedBcryptCompare.mockResolvedValue(false);

      await expect(
        service.validateLocalUser('alice@example.com', 'password123'),
      ).rejects.toThrow(UnauthorizedException);

      expect(mockedBcryptCompare).toHaveBeenCalledTimes(1);
    });

    it('rejects an incorrect password', async () => {
      prisma.user.findUnique.mockResolvedValue(rawUser);
      mockedBcryptCompare.mockResolvedValue(false);

      await expect(
        service.validateLocalUser('alice@example.com', 'wrong-password'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('returns a SafeUser (no passwordHash) on a correct password', async () => {
      prisma.user.findUnique.mockResolvedValue(rawUser);
      mockedBcryptCompare.mockResolvedValue(true);

      const result = await service.validateLocalUser(
        'alice@example.com',
        'password123',
      );

      expect(result).not.toHaveProperty('passwordHash');
      expect(result.id).toBe(rawUser.id);
    });
  });

  describe('validateOAuthUser', () => {
    it('returns the existing user when googleId already matches', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({
        ...rawUser,
        googleId: 'google-1',
      });

      const result = await service.validateOAuthUser({
        googleId: 'google-1',
        email: 'alice@example.com',
        name: 'Alice',
      });

      expect(result.id).toBe(rawUser.id);
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('links googleId onto an existing account that had already verified the address', async () => {
      const verified = { ...rawUser, emailVerifiedAt: new Date() };
      prisma.user.findUnique
        .mockResolvedValueOnce(null) // no match by googleId
        .mockResolvedValueOnce(verified); // match by email
      prisma.user.update.mockResolvedValue({
        ...verified,
        googleId: 'google-1',
      });

      const result = await service.validateOAuthUser({
        googleId: 'google-1',
        email: 'alice@example.com',
        name: 'Alice',
      });

      // Two independent proofs of the same address: nothing to disarm, the
      // password stays and existing sessions survive.
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: rawUser.id },
        data: { googleId: 'google-1' },
      });
      expect(refreshTokens.revokeAllForUser).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('passwordHash');
    });

    // Account pre-hijacking: an attacker registers the victim's address with a
    // password they know, then waits for the victim to sign in with Google. The
    // old code simply attached googleId and handed the victim an account the
    // attacker could still log into.
    it('disarms an unverified local account instead of merging into it', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...rawUser, emailVerifiedAt: null });
      prisma.user.update.mockResolvedValue({
        ...rawUser,
        googleId: 'google-1',
        passwordHash: null,
      });

      await service.validateOAuthUser({
        googleId: 'google-1',
        email: 'alice@example.com',
        name: 'Alice',
      });

      const [args] = prisma.user.update.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      // Google proved the address; the local account only ever claimed it.
      expect(args.data.googleId).toBe('google-1');
      expect(args.data.emailVerifiedAt).toEqual(expect.any(Date));
      // The password was set against an address nobody had proven — it goes.
      expect(args.data.passwordHash).toBeNull();
      // And anything already logged in under it dies now, not in 15 minutes.
      expect(args.data.sessionsRevokedAt).toEqual(expect.any(Date));
      expect(refreshTokens.revokeAllForUser).toHaveBeenCalledWith(rawUser.id);
    });

    it('creates a new user + org when no account exists at all', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      prisma.user.create.mockResolvedValue({
        ...rawUser,
        id: 'user-2',
        passwordHash: null,
        googleId: 'google-2',
      });
      const organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-2' }),
      };
      const membership = { create: jest.fn().mockResolvedValue({}) };
      (prisma as unknown as Record<string, unknown>).organization =
        organization;
      (prisma as unknown as Record<string, unknown>).membership = membership;

      const result = await service.validateOAuthUser({
        googleId: 'google-2',
        email: 'new@example.com',
        name: 'New Person',
      });

      expect(membership.create).toHaveBeenCalledWith({
        data: { userId: 'user-2', orgId: 'org-2', role: Role.OWNER },
      });
      // Same derivation as the email/password path — the two entry points must
      // provision identically, which is the whole reason signup stopped taking
      // an org name.
      expect(organization.create).toHaveBeenCalledWith({
        data: { name: "New Person's Organization" },
      });
      expect(result.id).toBe('user-2');
    });

    it('falls back to the email when Google returns no display name', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      prisma.user.create.mockResolvedValue({
        ...rawUser,
        id: 'user-3',
        passwordHash: null,
        googleId: 'google-3',
      });
      const organization = {
        create: jest.fn().mockResolvedValue({ id: 'org-3' }),
      };
      (prisma as unknown as Record<string, unknown>).organization =
        organization;
      (prisma as unknown as Record<string, unknown>).membership = {
        create: jest.fn().mockResolvedValue({}),
      };

      await service.validateOAuthUser({
        googleId: 'google-3',
        email: 'anon@example.com',
      });

      expect(organization.create).toHaveBeenCalledWith({
        data: { name: "anon@example.com's Organization" },
      });
    });
  });
});
