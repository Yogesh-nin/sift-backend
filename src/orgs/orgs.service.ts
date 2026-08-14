import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Invitation } from '../generated/prisma/client';
import { Role } from '../generated/prisma/enums';
import { CreateOrgDto } from './dto/create-org.dto';
import { UpdateOrgDto } from './dto/update-org.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { assertInvitationUsable } from './invitation-validation';
import { MAX_DOCUMENTS_PER_ORG } from '../documents/documents.constants';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * The service-layer half of `EmailVerifiedGuard`, for the two operations that
 * authorize purely on an email address.
 *
 * Duplicating the guard's check looks redundant and isn't: the guard protects a
 * *route*, and a route decorator is exactly the kind of thing that gets forgotten
 * when a second caller appears. The same argument the project already makes for
 * org scoping — enforce it where the data is touched, not only at the edge.
 */
function assertEmailVerified(emailVerified: boolean): void {
  if (!emailVerified) {
    throw new ForbiddenException(
      'Confirm your email address before using invitations addressed to it',
    );
  }
}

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

  /**
   * `orgId` has already been verified against the caller's memberships by
   * OrgMembershipGuard, so this can update by primary key — but note the org is
   * *the* tenant boundary here, not a row inside one, so there is no second
   * scoping column to filter on.
   */
  async updateOrg(orgId: string, dto: UpdateOrgDto) {
    return this.prisma.organization.update({
      where: { id: orgId },
      data: { name: dto.name },
    });
  }

  /**
   * One organization plus its counts.
   *
   * `orgId` arrives verified by OrgMembershipGuard, so this reads by primary key —
   * the org *is* the tenant boundary here, not a row inside one. The 404 is
   * defensive: membership implies the organization exists.
   *
   * `_count` rather than two extra round trips, and rather than `include`ing the
   * relations and taking `.length` — which would pull every membership row and
   * every document row across the wire to produce two integers.
   */
  async getOrg(orgId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: {
        id: true,
        name: true,
        plan: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { memberships: true, documents: true } },
      },
    });
    if (!org) {
      throw new NotFoundException('Organization not found');
    }

    const { _count, ...rest } = org;
    return {
      ...rest,
      memberCount: _count.memberships,
      documentCount: _count.documents,
      documentLimit: MAX_DOCUMENTS_PER_ORG,
    };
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

  /**
   * Invitations addressed to the caller, so someone who created an account without
   * clicking the invite link (or signed in with Google, which cannot carry the
   * token through the OAuth redirect) can still find and redeem them.
   *
   * The `select` is explicit and omits `token` on purpose. The token is a secret
   * meant for the email channel; re-emitting it over the API would put a bearer
   * credential into response logs and browser history for no gain, since the
   * caller can already redeem these by id. Expired invitations are filtered out
   * rather than shown and then rejected on accept.
   */
  async listMyInvitations(userEmail: string, emailVerified: boolean) {
    assertEmailVerified(emailVerified);
    return this.prisma.invitation.findMany({
      where: {
        email: userEmail.toLowerCase(),
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: {
        id: true,
        role: true,
        createdAt: true,
        expiresAt: true,
        org: { select: { id: true, name: true } },
        invitedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async acceptInvitationByToken(
    userId: string,
    userEmail: string,
    token: string,
  ) {
    const invitation = await this.prisma.invitation.findUnique({
      where: { token },
    });
    return this.redeemInvitation(userId, userEmail, invitation, 'holds-token');
  }

  /**
   * Redeeming one listed by `listMyInvitations`, which deliberately doesn't hand
   * back tokens.
   *
   * Safe without the token *only because the caller's address is verified*. The
   * authorization here is `assertInvitationUsable`'s email comparison, and that
   * comparison is worth exactly what the address is worth: with no verification,
   * registering a colleague's email and accepting their invitation is a four-step
   * privilege escalation into someone else's organization. Hence the required
   * `emailVerified` argument rather than a check the caller can forget.
   */
  async acceptInvitationById(
    userId: string,
    userEmail: string,
    emailVerified: boolean,
    invitationId: string,
  ) {
    assertEmailVerified(emailVerified);
    const invitation = await this.prisma.invitation.findUnique({
      where: { id: invitationId },
    });
    return this.redeemInvitation(
      userId,
      userEmail,
      invitation,
      'verified-email',
    );
  }

  /**
   * `proof` records *how* the caller established the address is theirs, and is
   * required rather than inferred so neither redemption path can be added later
   * without answering the question.
   *
   *   `holds-token`    — the token was delivered to that inbox and they have it,
   *                      which is itself proof; this path also upgrades the
   *                      account to verified.
   *   `verified-email` — no token, so the email must already be proven; the
   *                      caller asserts that above.
   */
  private async redeemInvitation(
    userId: string,
    userEmail: string,
    invitation: Invitation | null,
    proof: 'holds-token' | 'verified-email',
  ) {
    // Shared with the signup-through-invite path in AuthService.
    assertInvitationUsable(invitation, userEmail);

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

      // Redeeming a token that was mailed to this address demonstrates access to
      // the inbox just as well as clicking a verification link does, so don't
      // make them do it twice. Scoped to still-unverified rows so an already
      // verified account keeps its original timestamp.
      if (proof === 'holds-token') {
        await tx.user.updateMany({
          where: { id: userId, emailVerifiedAt: null },
          data: { emailVerifiedAt: new Date() },
        });
      }

      return membership;
    });
  }

  async removeMember(orgId: string, requesterRole: Role, membershipId: string) {
    const target = await this.prisma.membership.findFirst({
      where: { id: membershipId, orgId },
    });
    if (!target) {
      throw new NotFoundException('Membership not found');
    }

    if (target.role === Role.OWNER && requesterRole !== Role.OWNER) {
      throw new ForbiddenException('Only an owner can remove another owner');
    }

    // Covers both removing someone else and an owner removing themselves.
    if (target.role === Role.OWNER) {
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
