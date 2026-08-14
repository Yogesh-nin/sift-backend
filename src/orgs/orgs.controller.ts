import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { OrgsService } from './orgs.service';
import { CreateOrgDto } from './dto/create-org.dto';
import { UpdateOrgDto } from './dto/update-org.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { AcceptInvitationDto } from './dto/accept-invitation.dto';
import { OrgDetailDto } from './dto/org-detail-response.dto';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { EmailVerifiedGuard } from '../common/guards/email-verified.guard';
import type { AuthenticatedUser } from '../common/types/request-context';
import { Role } from '../generated/prisma/enums';

/**
 * Every `:orgId` route runs OrgMembershipGuard first, which verifies the caller's
 * membership against the database and rejects with 403 otherwise. The path param
 * is a claim, never a trusted value.
 *
 * That guard and RolesGuard are both registered globally in AppModule, so the
 * routes below carry `@Roles()` metadata but no `@UseGuards` — the `:orgId` param
 * is what opts a route into membership verification. This is deliberate: when the
 * guards were attached per route, a controller that forgot one was silently
 * unprotected, and `CurrentOrg` handed the service an `undefined` orgId that
 * Prisma drops from the WHERE clause rather than rejecting.
 */
@ApiTags('organizations')
@ApiBearerAuth('bearer')
@ApiResponse({
  status: 401,
  description: 'Missing, expired, or invalid token.',
  type: ErrorResponseDto,
})
@Controller('orgs')
export class OrgsController {
  constructor(private readonly orgsService: OrgsService) {}

  @Post()
  @ApiOperation({ summary: 'Create an organization (creator becomes OWNER)' })
  @ApiResponse({ status: 201, description: 'The created organization.' })
  createOrg(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateOrgDto) {
    return this.orgsService.createOrg(user.id, dto);
  }

  @Get()
  @ApiOperation({
    summary: 'List the organizations the caller belongs to',
    description: "Each entry includes the caller's role in that organization.",
  })
  @ApiResponse({
    status: 200,
    description: 'Organizations with the caller’s role.',
  })
  listMyOrgs(@CurrentUser() user: AuthenticatedUser) {
    return this.orgsService.listMyOrgs(user.id);
  }

  @Get('invitations/mine')
  @UseGuards(EmailVerifiedGuard)
  @ApiOperation({
    summary: 'List invitations addressed to the caller',
    description:
      'How a user who signed up without clicking their invite link — or through Google, where the token cannot survive the OAuth redirect — discovers a pending invitation. Expired and already-accepted invitations are omitted. The invitation token is deliberately **not** returned; redeem these by id.\n\n' +
      '**Requires a confirmed email address.** This route answers "what has been sent to *you*", and until the address is proven, "you" is just a string typed at signup.',
  })
  @ApiResponse({
    status: 200,
    description: 'Pending invitations, with the inviting org and inviter.',
  })
  @ApiResponse({
    status: 403,
    description: 'Email address is not confirmed yet.',
    type: ErrorResponseDto,
  })
  listMyInvitations(@CurrentUser() user: AuthenticatedUser) {
    return this.orgsService.listMyInvitations(user.email, user.emailVerified);
  }

  @Post('invitations/:invitationId/accept')
  @UseGuards(EmailVerifiedGuard)
  @ApiParam({ name: 'invitationId' })
  @ApiOperation({
    summary: 'Accept an invitation listed by /orgs/invitations/mine',
    description:
      'Authorization is the email match, exactly as for the token form — an id belonging to someone else’s invitation is a 403.\n\n' +
      '**Requires a confirmed email address**, because that match is the *only* thing standing between the caller and the organization. Without a token to present, an unproven address is not evidence of anything. Use `POST /orgs/invitations/accept` if you still have the invite link.',
  })
  @ApiResponse({ status: 201, description: 'The membership that was created.' })
  @ApiResponse({
    status: 400,
    description: 'Invitation has expired.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Invitation was issued to a different email address, or the caller’s own address is not confirmed yet.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No invitation matches that id.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'Invitation has already been accepted.',
    type: ErrorResponseDto,
  })
  acceptInvitationById(
    @CurrentUser() user: AuthenticatedUser,
    @Param('invitationId') invitationId: string,
  ) {
    return this.orgsService.acceptInvitationById(
      user.id,
      user.email,
      user.emailVerified,
      invitationId,
    );
  }

  @Post('invitations/accept')
  @ApiOperation({
    summary: 'Accept an invitation by token',
    description:
      'Only succeeds if the token is unexpired, unused, and was issued to the authenticated user’s own email address.',
  })
  @ApiResponse({ status: 201, description: 'The membership that was created.' })
  @ApiResponse({
    status: 400,
    description: 'Invitation has expired.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Invitation was issued to a different email address.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No invitation matches that token.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'Invitation has already been accepted.',
    type: ErrorResponseDto,
  })
  acceptInvitation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AcceptInvitationDto,
  ) {
    return this.orgsService.acceptInvitationByToken(
      user.id,
      user.email,
      dto.token,
    );
  }

  @Get(':orgId')
  @ApiParam({
    name: 'orgId',
    description: 'Verified against the caller’s memberships.',
  })
  @ApiOperation({
    summary: 'Read one organization, with its counts',
    description:
      'Any member. `GET /orgs` already returns names and roles, so this exists for the counts — chiefly `documentCount`, which a client cannot derive: the document list is keyset-paginated, so it holds one page and no total.\n\n`documentLimit` ships with it so a client can warn before a create hits the `402` rather than after.',
  })
  @ApiResponse({
    status: 200,
    description: 'The organization.',
    type: OrgDetailDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Caller is not a member of this organization.',
    type: ErrorResponseDto,
  })
  getOrg(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.getOrg(org.orgId);
  }

  @Patch(':orgId')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiParam({
    name: 'orgId',
    description: 'Verified against the caller’s memberships.',
  })
  @ApiOperation({
    summary: 'Rename an organization',
    description:
      'OWNER or ADMIN only. Signup derives a placeholder name from the user, so this is how an organization gets its real one.',
  })
  @ApiResponse({ status: 200, description: 'The updated organization.' })
  @ApiResponse({
    status: 403,
    description: 'Caller is not a member, or lacks the OWNER/ADMIN role.',
    type: ErrorResponseDto,
  })
  updateOrg(@CurrentOrg() org: { orgId: string }, @Body() dto: UpdateOrgDto) {
    return this.orgsService.updateOrg(org.orgId, dto);
  }

  @Get(':orgId/members')
  @ApiParam({
    name: 'orgId',
    description: 'Verified against the caller’s memberships.',
  })
  @ApiOperation({ summary: 'List members of an organization' })
  @ApiResponse({ status: 200, description: 'Members with their roles.' })
  @ApiResponse({
    status: 403,
    description: 'Caller is not a member of this organization.',
    type: ErrorResponseDto,
  })
  listMembers(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.listMembers(org.orgId);
  }

  @Post(':orgId/invitations')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiParam({ name: 'orgId' })
  @ApiOperation({
    summary: 'Invite someone by email',
    description:
      'OWNER or ADMIN only. No mailer is wired up yet, so the invitation token is returned directly in the response as an MVP stand-in for emailing a link.',
  })
  @ApiResponse({
    status: 201,
    description: 'The created invitation, including its token.',
  })
  @ApiResponse({
    status: 403,
    description: 'Caller is not a member, or lacks the OWNER/ADMIN role.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: 'That user is already a member.',
    type: ErrorResponseDto,
  })
  inviteMember(
    @CurrentOrg() org: { orgId: string },
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InviteMemberDto,
  ) {
    return this.orgsService.inviteMember(org.orgId, user.id, dto);
  }

  @Get(':orgId/invitations')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiParam({ name: 'orgId' })
  @ApiOperation({ summary: 'List pending invitations (OWNER/ADMIN only)' })
  @ApiResponse({ status: 200, description: 'Unaccepted invitations.' })
  @ApiResponse({
    status: 403,
    description: 'Caller is not a member, or lacks the OWNER/ADMIN role.',
    type: ErrorResponseDto,
  })
  listInvitations(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.listInvitations(org.orgId);
  }

  @Delete(':orgId/members/:membershipId')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiParam({ name: 'orgId' })
  @ApiParam({ name: 'membershipId' })
  @ApiOperation({
    summary: 'Remove a member',
    description:
      'OWNER or ADMIN only. An ADMIN cannot remove an OWNER, and the last remaining OWNER cannot be removed at all.',
  })
  @ApiResponse({ status: 200, description: 'Member removed.' })
  @ApiResponse({
    status: 400,
    description: 'Would remove the organization’s only OWNER.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Insufficient role, or an ADMIN attempting to remove an OWNER.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No such membership in this organization.',
    type: ErrorResponseDto,
  })
  removeMember(
    @CurrentOrg() org: { orgId: string; role: Role },
    @Param('membershipId') membershipId: string,
  ) {
    return this.orgsService.removeMember(org.orgId, org.role, membershipId);
  }

  @Patch(':orgId/members/:membershipId/role')
  @Roles(Role.OWNER)
  @ApiParam({ name: 'orgId' })
  @ApiParam({ name: 'membershipId' })
  @ApiOperation({
    summary: 'Change a member’s role',
    description:
      'OWNER only. Cannot grant OWNER, and cannot demote the last remaining OWNER.',
  })
  @ApiResponse({ status: 200, description: 'The updated membership.' })
  @ApiResponse({
    status: 400,
    description: 'Would demote the organization’s only OWNER.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Caller is not an OWNER of this organization.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No such membership in this organization.',
    type: ErrorResponseDto,
  })
  updateMemberRole(
    @CurrentOrg() org: { orgId: string },
    @Param('membershipId') membershipId: string,
    @Body() dto: UpdateMemberRoleDto,
  ) {
    return this.orgsService.updateMemberRole(org.orgId, membershipId, dto);
  }

  @Delete(':orgId')
  @Roles(Role.OWNER)
  @ApiParam({ name: 'orgId' })
  @ApiOperation({
    summary: 'Delete an organization',
    description:
      'OWNER only. Cascades to memberships, invitations, documents, and chat sessions.',
  })
  @ApiResponse({ status: 200, description: 'Organization deleted.' })
  @ApiResponse({
    status: 403,
    description: 'Caller is not an OWNER of this organization.',
    type: ErrorResponseDto,
  })
  deleteOrg(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.deleteOrg(org.orgId);
  }
}
