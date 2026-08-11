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
    organization: { create: jest.Mock; delete: jest.Mock; update: jest.Mock };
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
      findMany: jest.Mock;
      update: jest.Mock;
    };
    user: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      organization: { create: jest.fn(), delete: jest.fn(), update: jest.fn() },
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
        findMany: jest.fn(),
        update: jest.fn(),
      },
      user: { updateMany: jest.fn() },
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

  describe('updateOrg', () => {
    it('renames the org identified by the guard-verified orgId', async () => {
      prisma.organization.update.mockResolvedValue({
        id: 'org-1',
        name: 'Acme',
      });

      await service.updateOrg('org-1', { name: 'Acme' });

      expect(prisma.organization.update).toHaveBeenCalledWith({
        where: { id: 'org-1' },
        data: { name: 'Acme' },
      });
    });
  });

  describe('listMyInvitations', () => {
    it('never returns the invitation token', async () => {
      prisma.invitation.findMany.mockResolvedValue([]);

      await service.listMyInvitations('Carol@Example.com', true);

      const [args] = prisma.invitation.findMany.mock.calls[0] as [
        { select: Record<string, unknown> },
      ];
      // An explicit select, asserted explicitly: adding a field to the model must
      // not quietly start emitting a bearer credential over the API.
      expect(args.select).not.toHaveProperty('token');
    });

    it('scopes to the caller’s own email, lowercased, and hides spent or expired invitations', async () => {
      prisma.invitation.findMany.mockResolvedValue([]);

      await service.listMyInvitations('Carol@Example.com', true);

      const [args] = prisma.invitation.findMany.mock.calls[0] as [
        { where: { email: string; acceptedAt: null; expiresAt: unknown } },
      ];
      expect(args.where.email).toBe('carol@example.com');
      expect(args.where.acceptedAt).toBeNull();
      expect(args.where.expiresAt).toEqual({ gt: expect.any(Date) });
    });
  });

  describe('acceptInvitationById', () => {
    const baseInvitation = {
      id: 'invite-1',
      orgId: 'org-1',
      email: 'carol@example.com',
      role: Role.MEMBER,
      token: 'tok-1',
      acceptedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    // The id is not a secret the way the token is, so the email check is doing all
    // the authorization work here. If it ever stopped, knowing an id would be enough
    // to join someone else's org.
    it('rejects an invitation id issued to a different email', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);

      await expect(
        service.acceptInvitationById(
          'user-1',
          'mallory@example.com',
          true,
          'invite-1',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('creates the membership at the invited role for the right user', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);
      prisma.membership.upsert.mockResolvedValue({ id: 'membership-1' });

      await service.acceptInvitationById(
        'user-1',
        'carol@example.com',
        true,
        'invite-1',
      );

      expect(prisma.invitation.findUnique).toHaveBeenCalledWith({
        where: { id: 'invite-1' },
      });
      expect(prisma.membership.upsert).toHaveBeenCalledWith({
        where: { userId_orgId: { userId: 'user-1', orgId: 'org-1' } },
        create: { userId: 'user-1', orgId: 'org-1', role: Role.MEMBER },
        update: {},
      });
    });

    it('throws NotFoundException for an unknown id', async () => {
      prisma.invitation.findUnique.mockResolvedValue(null);

      await expect(
        service.acceptInvitationById(
          'user-1',
          'carol@example.com',
          true,
          'nope',
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // The whole point of requiring a verified address on the tokenless paths: the
  // email comparison inside assertInvitationUsable is the only authorization
  // there is, and an unverified address is just a string the caller typed at
  // signup. Without these, registering a colleague's email is enough to list and
  // accept their invitation.
  describe('unverified email addresses cannot use the tokenless paths', () => {
    it('refuses to list invitations for an unverified address', async () => {
      await expect(
        service.listMyInvitations('carol@example.com', false),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.invitation.findMany).not.toHaveBeenCalled();
    });

    it('refuses to redeem by id for an unverified address, without even looking it up', async () => {
      await expect(
        service.acceptInvitationById(
          'user-1',
          'carol@example.com',
          false,
          'invite-1',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.invitation.findUnique).not.toHaveBeenCalled();
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });
  });

  describe('acceptInvitationByToken', () => {
    const baseInvitation = {
      id: 'invite-1',
      orgId: 'org-1',
      email: 'carol@example.com',
      role: Role.MEMBER,
      token: 'tok-1',
      acceptedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 60_000),
    };

    // Holding a token that was mailed to the address demonstrates inbox access as
    // well as clicking a confirmation link does, so this path works unverified —
    // and upgrades the account on the way through.
    it('works for an unverified user and marks their address verified', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);
      prisma.membership.upsert.mockResolvedValue({ id: 'membership-1' });

      await service.acceptInvitationByToken(
        'user-1',
        'carol@example.com',
        'tok-1',
      );

      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-1', emailVerifiedAt: null },
        data: { emailVerifiedAt: expect.any(Date) },
      });
    });

    it('does not touch verification state when redeeming by id', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);
      prisma.membership.upsert.mockResolvedValue({ id: 'membership-1' });

      await service.acceptInvitationById(
        'user-1',
        'carol@example.com',
        true,
        'invite-1',
      );

      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for an unknown token', async () => {
      prisma.invitation.findUnique.mockResolvedValue(null);

      await expect(
        service.acceptInvitationByToken(
          'user-1',
          'carol@example.com',
          'bad-token',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException if already accepted', async () => {
      prisma.invitation.findUnique.mockResolvedValue({
        ...baseInvitation,
        acceptedAt: new Date(),
      });

      await expect(
        service.acceptInvitationByToken('user-1', 'carol@example.com', 'tok-1'),
      ).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException if expired', async () => {
      prisma.invitation.findUnique.mockResolvedValue({
        ...baseInvitation,
        expiresAt: new Date(Date.now() - 60_000),
      });

      await expect(
        service.acceptInvitationByToken('user-1', 'carol@example.com', 'tok-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ForbiddenException if accepted by a different email than invited', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);

      await expect(
        service.acceptInvitationByToken(
          'user-1',
          'mallory@example.com',
          'tok-1',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.upsert).not.toHaveBeenCalled();
    });

    it('creates the membership with the invitation role on success', async () => {
      prisma.invitation.findUnique.mockResolvedValue(baseInvitation);
      prisma.membership.upsert.mockResolvedValue({ id: 'membership-1' });

      await service.acceptInvitationByToken(
        'user-1',
        'carol@example.com',
        'tok-1',
      );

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
        service.removeMember('org-A', Role.OWNER, 'membership-in-org-B'),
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

      await service.removeMember('org-A', Role.ADMIN, 'membership-1');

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
        service.removeMember('org-A', Role.ADMIN, 'membership-1'),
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
        service.removeMember('org-A', Role.OWNER, 'membership-1'),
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

      await service.removeMember('org-A', Role.OWNER, 'membership-1');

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
