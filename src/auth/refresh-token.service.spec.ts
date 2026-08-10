import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { RefreshTokenService } from './refresh-token.service';
import { PrismaService } from '../prisma/prisma.service';

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe('RefreshTokenService', () => {
  let service: RefreshTokenService;
  let refreshToken: {
    findUnique: jest.Mock;
    findMany: jest.Mock;
    groupBy: jest.Mock;
    create: jest.Mock;
    updateMany: jest.Mock;
    deleteMany: jest.Mock;
  };

  const liveRecord = {
    id: 'rt-1',
    userId: 'user-1',
    familyId: 'family-1',
    tokenHash: sha256('presented-token'),
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null as Date | null,
    userAgent: 'Firefox/140.0' as string | null,
    ipAddress: '203.0.113.7' as string | null,
    createdAt: new Date(),
  };

  beforeEach(async () => {
    refreshToken = {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
      // Default: the compare-and-swap succeeds.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RefreshTokenService,
        { provide: PrismaService, useValue: { refreshToken } },
        { provide: ConfigService, useValue: { get: () => 30 } },
      ],
    }).compile();

    service = module.get(RefreshTokenService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('issueForNewSession', () => {
    it('stores only the hash and returns the plaintext once', async () => {
      const issued = await service.issueForNewSession('user-1');

      const { data } = refreshToken.create.mock.calls[0][0];
      expect(data.tokenHash).toBe(sha256(issued.token));
      // The plaintext must not be recoverable from the row.
      expect(JSON.stringify(data)).not.toContain(issued.token);
    });

    it('honours the configured TTL', async () => {
      const before = Date.now();
      const issued = await service.issueForNewSession('user-1');

      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      expect(issued.expiresAt.getTime()).toBeGreaterThanOrEqual(
        before + thirtyDays - 5_000,
      );
    });

    // Per-login families are what keep "log out this device" from logging out all of
    // them, and what limit the blast radius of reuse detection.
    it('starts a distinct family per login', async () => {
      await service.issueForNewSession('user-1');
      await service.issueForNewSession('user-1');

      const [first, second] = refreshToken.create.mock.calls.map(
        (call: [{ data: { familyId: string } }]) => call[0].data.familyId,
      );
      expect(first).not.toBe(second);
    });
  });

  describe('rotate', () => {
    it('issues a replacement in the same family and consumes the old token', async () => {
      refreshToken.findUnique.mockResolvedValue(liveRecord);

      const rotated = await service.rotate('presented-token');

      expect(rotated.userId).toBe('user-1');
      // Compare-and-swap, not a blind update: the `revokedAt: null` guard is what
      // stops two concurrent refreshes forking one session into two live chains.
      expect(refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'rt-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          familyId: 'family-1',
        }),
      });
      expect(rotated.token).not.toBe('presented-token');
    });

    it('rejects an unknown token without writing anything', async () => {
      refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.rotate('nonsense')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(refreshToken.updateMany).not.toHaveBeenCalled();
      expect(refreshToken.create).not.toHaveBeenCalled();
    });

    // The heart of the design: a spent token turning up again means a copy is loose.
    it('treats reuse of a revoked token as theft and kills the whole family', async () => {
      refreshToken.findUnique.mockResolvedValue({
        ...liveRecord,
        revokedAt: new Date(),
      });

      await expect(service.rotate('presented-token')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(refreshToken.updateMany).toHaveBeenCalledWith({
        where: { familyId: 'family-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(refreshToken.create).not.toHaveBeenCalled();
    });

    it('rejects an expired token but does not treat it as theft', async () => {
      refreshToken.findUnique.mockResolvedValue({
        ...liveRecord,
        expiresAt: new Date(Date.now() - 1_000),
      });

      await expect(service.rotate('presented-token')).rejects.toThrow(
        UnauthorizedException,
      );
      // Nothing to revoke — expiry is the session ending normally, not a compromise.
      expect(refreshToken.updateMany).not.toHaveBeenCalled();
    });

    it('revokes the family when it loses the compare-and-swap race', async () => {
      refreshToken.findUnique.mockResolvedValue(liveRecord);
      refreshToken.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(service.rotate('presented-token')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(refreshToken.updateMany).toHaveBeenLastCalledWith({
        where: { familyId: 'family-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
      expect(refreshToken.create).not.toHaveBeenCalled();
    });

    it('prunes only expired rows, keeping revoked ones for reuse detection', async () => {
      refreshToken.findUnique.mockResolvedValue(liveRecord);

      await service.rotate('presented-token');

      expect(refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', expiresAt: { lt: expect.any(Date) } },
      });
    });

    it('answers every failure with the same message', async () => {
      refreshToken.findUnique.mockResolvedValue(null);
      const unknown = await service.rotate('nonsense').catch((e: Error) => e);

      refreshToken.findUnique.mockResolvedValue({
        ...liveRecord,
        expiresAt: new Date(Date.now() - 1_000),
      });
      const expired = await service
        .rotate('presented-token')
        .catch((e: Error) => e);

      expect(unknown.message).toBe(expired.message);
    });
  });

  describe('device metadata', () => {
    it('records the device the session was created from', async () => {
      await service.issueForNewSession('user-1', {
        userAgent: 'Safari/18.0',
        ipAddress: '198.51.100.4',
      });

      expect(refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userAgent: 'Safari/18.0',
          ipAddress: '198.51.100.4',
        }),
      });
    });

    it('truncates a hostile User-Agent instead of storing it whole', async () => {
      await service.issueForNewSession('user-1', {
        userAgent: 'A'.repeat(10_000),
      });

      const { data } = refreshToken.create.mock.calls[0][0];
      expect(data.userAgent).toHaveLength(255);
    });

    // Otherwise one refresh without a User-Agent would blank the session's identity
    // in the listing, and the user couldn't tell which device it was.
    it('carries the previous device forward when a refresh omits it', async () => {
      refreshToken.findUnique.mockResolvedValue(liveRecord);

      await service.rotate('presented-token', {});

      expect(refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userAgent: 'Firefox/140.0',
          ipAddress: '203.0.113.7',
        }),
      });
    });

    it('prefers the details from the current request over the stored ones', async () => {
      refreshToken.findUnique.mockResolvedValue(liveRecord);

      await service.rotate('presented-token', { ipAddress: '198.51.100.9' });

      expect(refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ ipAddress: '198.51.100.9' }),
      });
    });
  });

  describe('listSessions', () => {
    it('reports one session per family, dated from its first login', async () => {
      const sessionStart = new Date('2026-08-01T10:00:00Z');
      const lastRefresh = new Date('2026-08-10T09:00:00Z');
      refreshToken.findMany.mockResolvedValue([
        { ...liveRecord, createdAt: lastRefresh },
      ]);
      refreshToken.groupBy.mockResolvedValue([
        { familyId: 'family-1', _min: { createdAt: sessionStart } },
      ]);

      const [session] = await service.listSessions('user-1');

      expect(session).toMatchObject({
        id: 'family-1',
        userAgent: 'Firefox/140.0',
        startedAt: sessionStart,
        lastActiveAt: lastRefresh,
      });
    });

    it('excludes revoked and expired sessions', async () => {
      await service.listSessions('user-1');

      expect(refreshToken.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'user-1',
            revokedAt: null,
            expiresAt: { gt: expect.any(Date) },
          }),
        }),
      );
    });
  });

  describe('revokeSession', () => {
    it('revokes the named session', async () => {
      await service.revokeSession('user-1', 'family-1');

      expect(refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', familyId: 'family-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    // Scoped in the WHERE, not checked after fetching — someone else's session id
    // must be indistinguishable from one that doesn't exist.
    it('404s rather than touching a session belonging to another account', async () => {
      refreshToken.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.revokeSession('user-1', 'someone-elses-family'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('revokeSessionByToken', () => {
    it('revokes the token and everything rotated from it', async () => {
      refreshToken.findUnique.mockResolvedValue({ familyId: 'family-1' });

      await service.revokeSessionByToken('presented-token');

      expect(refreshToken.updateMany).toHaveBeenCalledWith({
        where: { familyId: 'family-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });

    // Logout is public, so it must not reveal whether a token was real.
    it('is silent about an unknown token', async () => {
      refreshToken.findUnique.mockResolvedValue(null);

      await expect(
        service.revokeSessionByToken('nonsense'),
      ).resolves.toBeUndefined();
      expect(refreshToken.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('revokeAllForUser', () => {
    it('revokes every live session and reports the count', async () => {
      refreshToken.updateMany.mockResolvedValue({ count: 4 });

      await expect(service.revokeAllForUser('user-1')).resolves.toBe(4);
      expect(refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', revokedAt: null },
        data: { revokedAt: expect.any(Date) },
      });
    });
  });
});
