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
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { AcceptInvitationDto } from './dto/accept-invitation.dto';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { OrgMembershipGuard } from '../common/guards/org-membership.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import type { AuthenticatedUser } from '../common/types/request-context';
import { Role } from '../generated/prisma/enums';

/**
 * Every `:orgId` route runs OrgMembershipGuard first, which verifies the caller's
 * membership against the database and rejects with 403 otherwise. The path param
 * is a claim, never a trusted value.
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

  @Post('invitations/accept')
  @ApiOperation({
    summary: 'Accept an invitation',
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
    return this.orgsService.acceptInvitation(user.id, user.email, dto.token);
  }

  @Get(':orgId/members')
  @UseGuards(OrgMembershipGuard)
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
  @UseGuards(OrgMembershipGuard, RolesGuard)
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
  @UseGuards(OrgMembershipGuard, RolesGuard)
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
  @UseGuards(OrgMembershipGuard, RolesGuard)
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
  @UseGuards(OrgMembershipGuard, RolesGuard)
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
  @UseGuards(OrgMembershipGuard, RolesGuard)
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
