import { IsEmail, IsIn, IsOptional } from 'class-validator';
import { Role } from '../../generated/prisma/enums';

// Invitations can only grant ADMIN or MEMBER — ownership transfer is a separate,
// more deliberate action and isn't exposed through the invite flow.
const INVITABLE_ROLES = [Role.ADMIN, Role.MEMBER] as const;

export class InviteMemberDto {
  @IsEmail()
  email: string;

  @IsOptional()
  @IsIn(INVITABLE_ROLES)
  role?: (typeof INVITABLE_ROLES)[number];
}
