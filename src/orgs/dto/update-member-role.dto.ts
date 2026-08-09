import { IsIn } from 'class-validator';
import { Role } from '../../generated/prisma/enums';

// OWNER is deliberately excluded — ownership transfer isn't supported via this endpoint.
const ASSIGNABLE_ROLES = [Role.ADMIN, Role.MEMBER] as const;

export class UpdateMemberRoleDto {
  @IsIn(ASSIGNABLE_ROLES)
  role: (typeof ASSIGNABLE_ROLES)[number];
}
