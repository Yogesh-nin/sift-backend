import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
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
    $transaction: jest.Mock;
  };
  let jwt: { sign: jest.Mock };

  const rawUser = {
    id: 'user-1',
    email: 'alice@example.com',
    passwordHash: 'hashed-password',
    name: 'Alice',
    googleId: null,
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
      // Simulates an interactive transaction by invoking the callback with
      // the same mock client — good enough for unit-testing branching logic.
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };
    jwt = { sign: jest.fn().mockReturnValue('signed.jwt.token') };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('signup', () => {
    it('creates a user, an org, and an OWNER membership', async () => {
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
        orgName: 'Alice Org',
      });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ email: 'alice@example.com' }),
        }),
      );
      expect(organization.create).toHaveBeenCalledWith({
        data: { name: 'Alice Org' },
      });
      expect(membership.create).toHaveBeenCalledWith({
        data: { userId: rawUser.id, orgId: 'org-1', role: Role.OWNER },
      });
    });

    it('rejects a duplicate email without touching the DB further', async () => {
      prisma.user.findUnique.mockResolvedValue(rawUser);

      await expect(
        service.signup({
          email: 'alice@example.com',
          password: 'password123',
          name: 'Alice',
          orgName: 'Alice Org',
        }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.user.create).not.toHaveBeenCalled();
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
          orgName: 'Alice Org',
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
        orgName: 'Alice Org',
      });

      expect(result.user).not.toHaveProperty('passwordHash');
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

    it('links googleId onto an existing email/password account', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce(null) // no match by googleId
        .mockResolvedValueOnce(rawUser); // match by email
      prisma.user.update.mockResolvedValue({
        ...rawUser,
        googleId: 'google-1',
      });

      const result = await service.validateOAuthUser({
        googleId: 'google-1',
        email: 'alice@example.com',
        name: 'Alice',
      });

      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: rawUser.id },
        data: { googleId: 'google-1' },
      });
      expect(result).not.toHaveProperty('passwordHash');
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
      expect(result.id).toBe('user-2');
    });
  });
});
