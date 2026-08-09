import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { OrgsService } from './orgs.service';
import { PrismaService } from '../prisma/prisma.service';
import { Role } from '../generated/prisma/enums';

describe('OrgsService', () => {
  let service: OrgsService;
  let prisma: {
    organization: { create: jest.Mock; delete: jest.Mock };
    membership: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      count: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      upsert: jest.Mock;
    };
    invitation: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      organization: { create: jest.fn(), delete: jest.fn() },
      membership: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        upsert: jest.fn(),
      },
      invitation: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb(prisma)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [OrgsService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get(OrgsService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('createOrg', () => {
    it('creates the org and makes the creator OWNER', async () => {
      prisma.organization.create.mockResolvedValue({
        id: 'org-1',
        name: 'Acme',
      });

      await service.createOrg('user-1', { name: 'Acme' });

      expect(prisma.membership.create).toHaveBeenCalledWith({
        data: { userId: 'user-1', orgId: 'org-1', role: Role.OWNER },
      });
    });
  });

  describe('inviteMember', () => {
    it('rejects inviting someone already a member of the org', async () => {
      prisma.membership.findFirst.mockResolvedValue({ id: 'membership-1' });

      await expect(
        service.inviteMember('org-1', 'inviter-1', {
          email: 'existing@example.com',
          role: Role.MEMBER,
        }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.invitation.create).not.toHaveBeenCalled();
    });

    it('creates an invitation scoped to the given org', async () => {
      prisma.membership.findFirst.mockResolvedValue(null);
      prisma.invitation.create.mockResolvedValue({ id: 'invite-1' });

      await service.inviteMember('org-1', 'inviter-1', {
        email: 'New@Example.com',
        role: Role.ADMIN,
      });

      expect(prisma.invitation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orgId: 'org-1',
            email: 'new@example.com',
            role: Role.ADMIN,
            invitedById: 'inviter-1',
          }),
        }),
      );
    });
  });

  describe('acceptInvitation', () => {
    const baseInvitation = {
      id: 'invite-1',
      orgId: 'org-1',
      email: 'carol@example.com',
      role: Role.MEMBER,
      token: 'tok-1',
      acceptedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    it('throws NotFoundException for an unknown token', async () => {
      prisma.invitation.findUnique.mockResolvedValue(null);

      await expect(
        service.acceptInvitation('user-1', 'carol@example.com', 'bad-token'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException if already accepted', async () => {
      prisma.invitation.findUnique.mockResolvedValue({
        ...baseInvitation,
        acceptedAt: new Date(),
      });

      await expect(
        service.acceptInvitation('user-1', 'carol@example.com', 'tok-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException if expired', async () => {
      prisma.invitation.findUnique.mockResolvedValue({
        ...baseInvitation,
        expiresAt: new Date(Date.now() - 60_000),
      });

      await expect(
        service.acceptInvitation('user-1', 'carol@example.com', 'tok-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ForbiddenException if accepted by a different email than invited', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);

      await expect(
        service.acceptInvitation('user-1', 'mallory@example.com', 'tok-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('creates the membership with the invitation role on success', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);
      prisma.membership.upsert.mockResolvedValue({ id: 'membership-1' });

      await service.acceptInvitation('user-1', 'carol@example.com', 'tok-1');

      expect(prisma.membership.upsert).toHaveBeenCalledWith({
        where: { userId_orgId: { userId: 'user-1', orgId: 'org-1' } },
        create: { userId: 'user-1', orgId: 'org-1', role: Role.MEMBER },
        update: {},
      });
      expect(prisma.invitation.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'invite-1' } }),
      );
    });
  });

  describe('removeMember — cross-org isolation', () => {
    it('throws NotFoundException when the membership belongs to a different org', async () => {
      // Guard already scoped orgId to "org-A" for the requester, but the target
      // membership actually lives in "org-B" — the query must exclude it, not
      // fetch-then-check, per the non-negotiable multi-tenancy rule.
      prisma.membership.findFirst.mockResolvedValue(null);

      await expect(
        service.removeMember(
          'org-A',
          Role.OWNER,
          'user-1',
          'membership-in-org-B',
        ),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.membership.findFirst).toHaveBeenCalledWith({
        where: { id: 'membership-in-org-B', orgId: 'org-A' },
      });
      expect(prisma.membership.delete).not.toHaveBeenCalled();
    });

    it('lets an ADMIN remove a MEMBER', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        userId: 'target-user',
        role: Role.MEMBER,
      });

      await service.removeMember(
        'org-A',
        Role.ADMIN,
        'admin-user',
        'membership-1',
      );

      expect(prisma.membership.delete).toHaveBeenCalledWith({
        where: { id: 'membership-1' },
      });
    });

    it('forbids an ADMIN from removing an OWNER', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        userId: 'owner-user',
        role: Role.OWNER,
      });

      await expect(
        service.removeMember('org-A', Role.ADMIN, 'admin-user', 'membership-1'),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.delete).not.toHaveBeenCalled();
    });

    it('blocks removing the last remaining owner', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        userId: 'owner-user',
        role: Role.OWNER,
      });
      prisma.membership.count.mockResolvedValue(0); // no other owners

      await expect(
        service.removeMember('org-A', Role.OWNER, 'owner-user', 'membership-1'),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.membership.delete).not.toHaveBeenCalled();
    });

    it('allows removing an owner when another owner remains', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        userId: 'owner-user',
        role: Role.OWNER,
      });
      prisma.membership.count.mockResolvedValue(1); // one other owner exists

      await service.removeMember(
        'org-A',
        Role.OWNER,
        'someone-else',
        'membership-1',
      );

      expect(prisma.membership.delete).toHaveBeenCalledWith({
        where: { id: 'membership-1' },
      });
    });
  });

  describe('updateMemberRole — cross-org isolation', () => {
    it('throws NotFoundException when the membership belongs to a different org', async () => {
      prisma.membership.findFirst.mockResolvedValue(null);

      await expect(
        service.updateMemberRole('org-A', 'membership-in-org-B', {
          role: Role.ADMIN,
        }),
      ).rejects.toThrow(NotFoundException);

      expect(prisma.membership.findFirst).toHaveBeenCalledWith({
        where: { id: 'membership-in-org-B', orgId: 'org-A' },
      });
    });

    it('blocks demoting the last owner', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        role: Role.OWNER,
      });
      prisma.membership.count.mockResolvedValue(0);

      await expect(
        service.updateMemberRole('org-A', 'membership-1', {
          role: Role.MEMBER,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.membership.update).not.toHaveBeenCalled();
    });

    it('updates the role when not the last owner', async () => {
      prisma.membership.findFirst.mockResolvedValue({
        id: 'membership-1',
        orgId: 'org-A',
        role: Role.MEMBER,
      });
      prisma.membership.update.mockResolvedValue({
        id: 'membership-1',
        role: Role.ADMIN,
      });

      await service.updateMemberRole('org-A', 'membership-1', {
        role: Role.ADMIN,
      });

      expect(prisma.membership.update).toHaveBeenCalledWith({
        where: { id: 'membership-1' },
        data: { role: Role.ADMIN },
      });
    });
  });
});
