import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Role } from '../generated/prisma/enums';
import { CreateOrgDto } from './dto/create-org.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

@Injectable()
export class OrgsService {
  constructor(private readonly prisma: PrismaService) {}

  async createOrg(userId: string, dto: CreateOrgDto) {
    return this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({ data: { name: dto.name } });
      await tx.membership.create({
        data: { userId, orgId: org.id, role: Role.OWNER },
      });
      return org;
    });
  }

  async listMyOrgs(userId: string) {
    const memberships = await this.prisma.membership.findMany({
      where: { userId },
      select: { role: true, org: true },
      orderBy: { createdAt: 'asc' },
    });
    return memberships.map((m) => ({ ...m.org, role: m.role }));
  }

  async listMembers(orgId: string) {
    return this.prisma.membership.findMany({
      where: { orgId },
      select: {
        id: true,
        role: true,
        createdAt: true,
        user: { select: { id: true, email: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async inviteMember(orgId: string, invitedById: string, dto: InviteMemberDto) {
    const email = dto.email.toLowerCase();

    const existingMember = await this.prisma.membership.findFirst({
      where: { orgId, user: { email } },
    });
    if (existingMember) {
      throw new ConflictException(
        'This user is already a member of the organization',
      );
    }

    const token = randomBytes(32).toString('hex');
    const invitation = await this.prisma.invitation.create({
      data: {
        orgId,
        email,
        role: dto.role ?? Role.MEMBER,
        token,
        invitedById,
        expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      },
    });

    // No email provider wired up yet (out of scope for MVP per roadmap) —
    // returning the token directly stands in for "sending" the invite link.
    return invitation;
  }

  async listInvitations(orgId: string) {
    return this.prisma.invitation.findMany({
      where: { orgId, acceptedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  async acceptInvitation(userId: string, userEmail: string, token: string) {
    const invitation = await this.prisma.invitation.findUnique({
      where: { token },
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }
    if (invitation.acceptedAt) {
      throw new ConflictException('Invitation has already been accepted');
    }
    if (invitation.expiresAt < new Date()) {
      throw new BadRequestException('Invitation has expired');
    }
    if (invitation.email !== userEmail.toLowerCase()) {
      throw new ForbiddenException(
        'This invitation was issued to a different email address',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const membership = await tx.membership.upsert({
        where: { userId_orgId: { userId, orgId: invitation.orgId } },
        create: { userId, orgId: invitation.orgId, role: invitation.role },
        update: {},
      });
      await tx.invitation.update({
        where: { id: invitation.id },
        data: { acceptedAt: new Date() },
      });
      return membership;
    });
  }

  async removeMember(
    orgId: string,
    requesterRole: Role,
    requesterUserId: string,
    membershipId: string,
  ) {
    const target = await this.prisma.membership.findFirst({
      where: { id: membershipId, orgId },
    });
    if (!target) {
      throw new NotFoundException('Membership not found');
    }

    if (target.role === Role.OWNER && requesterRole !== Role.OWNER) {
      throw new ForbiddenException('Only an owner can remove another owner');
    }

    if (target.role === Role.OWNER) {
      await this.assertNotLastOwner(orgId, target.id);
    }

    if (target.userId === requesterUserId && target.role === Role.OWNER) {
      await this.assertNotLastOwner(orgId, target.id);
    }

    await this.prisma.membership.delete({ where: { id: target.id } });
  }

  async updateMemberRole(
    orgId: string,
    membershipId: string,
    dto: UpdateMemberRoleDto,
  ) {
    const target = await this.prisma.membership.findFirst({
      where: { id: membershipId, orgId },
    });
    if (!target) {
      throw new NotFoundException('Membership not found');
    }

    if (target.role === Role.OWNER) {
      // dto.role is always ADMIN|MEMBER (OWNER isn't assignable here), so this is always a demotion.
      await this.assertNotLastOwner(orgId, target.id);
    }

    return this.prisma.membership.update({
      where: { id: target.id },
      data: { role: dto.role },
    });
  }

  async deleteOrg(orgId: string) {
    await this.prisma.organization.delete({ where: { id: orgId } });
  }

  /** Throws if `excludingMembershipId` is the org's only remaining OWNER. */
  private async assertNotLastOwner(
    orgId: string,
    excludingMembershipId: string,
  ) {
    const otherOwners = await this.prisma.membership.count({
      where: { orgId, role: Role.OWNER, id: { not: excludingMembershipId } },
    });
    if (otherOwners === 0) {
      throw new BadRequestException(
        "Cannot remove the organization's only owner",
      );
    }
  }
}
