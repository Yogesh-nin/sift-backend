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
import { OrgsService } from './orgs.service';
import { CreateOrgDto } from './dto/create-org.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { AcceptInvitationDto } from './dto/accept-invitation.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { OrgMembershipGuard } from '../common/guards/org-membership.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import type { AuthenticatedUser } from '../common/types/request-context';
import { Role } from '../generated/prisma/enums';

@Controller('orgs')
export class OrgsController {
  constructor(private readonly orgsService: OrgsService) {}

  @Post()
  createOrg(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateOrgDto) {
    return this.orgsService.createOrg(user.id, dto);
  }

  @Get()
  listMyOrgs(@CurrentUser() user: AuthenticatedUser) {
    return this.orgsService.listMyOrgs(user.id);
  }

  @Post('invitations/accept')
  acceptInvitation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AcceptInvitationDto,
  ) {
    return this.orgsService.acceptInvitation(user.id, user.email, dto.token);
  }

  @Get(':orgId/members')
  @UseGuards(OrgMembershipGuard)
  listMembers(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.listMembers(org.orgId);
  }

  @Post(':orgId/invitations')
  @UseGuards(OrgMembershipGuard, RolesGuard)
  @Roles(Role.OWNER, Role.ADMIN)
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
  listInvitations(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.listInvitations(org.orgId);
  }

  @Delete(':orgId/members/:membershipId')
  @UseGuards(OrgMembershipGuard, RolesGuard)
  @Roles(Role.OWNER, Role.ADMIN)
  removeMember(
    @CurrentOrg() org: { orgId: string; role: Role },
    @CurrentUser() user: AuthenticatedUser,
    @Param('membershipId') membershipId: string,
  ) {
    return this.orgsService.removeMember(
      org.orgId,
      org.role,
      user.id,
      membershipId,
    );
  }

  @Patch(':orgId/members/:membershipId/role')
  @UseGuards(OrgMembershipGuard, RolesGuard)
  @Roles(Role.OWNER)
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
  deleteOrg(@CurrentOrg() org: { orgId: string }) {
    return this.orgsService.deleteOrg(org.orgId);
  }
}
