import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { Role } from '../../generated/prisma/enums';

// OWNER is deliberately excluded — ownership transfer isn't supported via this endpoint.
const ASSIGNABLE_ROLES = [Role.ADMIN, Role.MEMBER] as const;

export class UpdateMemberRoleDto {
  @ApiProperty({
    enum: ASSIGNABLE_ROLES,
    example: Role.ADMIN,
    description:
      'OWNER is not assignable here. Demoting the last remaining OWNER is rejected with 400.',
  })
  @IsIn(ASSIGNABLE_ROLES)
  role: (typeof ASSIGNABLE_ROLES)[number];
}
