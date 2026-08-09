import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional } from 'class-validator';
import { Role } from '../../generated/prisma/enums';

// Invitations can only grant ADMIN or MEMBER — ownership transfer is a separate,
// more deliberate action and isn't exposed through the invite flow. Inviting is an
// ADMIN capability, so allowing OWNER here would be privilege escalation.
const INVITABLE_ROLES = [Role.ADMIN, Role.MEMBER] as const;

export class InviteMemberDto {
  @ApiProperty({ example: 'bob@example.com', format: 'email' })
  @IsEmail()
  email: string;

  @ApiProperty({
    enum: INVITABLE_ROLES,
    default: Role.MEMBER,
    required: false,
    description:
      'OWNER is deliberately not invitable — inviting is an ADMIN capability, so granting ownership through it would be privilege escalation.',
  })
  @IsOptional()
  @IsIn(INVITABLE_ROLES)
  role?: (typeof INVITABLE_ROLES)[number];
}
