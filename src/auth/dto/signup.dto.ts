import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Signup collects identity only. Which organization the new account lands in is
 * decided server-side by whether an invitation token is present:
 *
 *   without token — an organization is created and the user becomes its OWNER
 *   with token    — the user joins the inviting organization at the invited role
 *
 * There is deliberately no `orgName` field. The Google OAuth callback is a redirect
 * with no request body, so it could never carry one; accepting it here would mean
 * two entry points that provision organizations differently. Instead both derive a
 * placeholder name and expose `PATCH /orgs/:orgId` to change it.
 */
export class SignupDto {
  @ApiProperty({ example: 'alice@example.com', format: 'email' })
  @IsEmail()
  email: string;

  @ApiProperty({
    example: 'correct-horse-battery',
    minLength: 8,
    maxLength: 72,
    description:
      'Capped at 72 bytes because bcrypt silently ignores anything beyond that.',
  })
  @IsString()
  @MinLength(8)
  // bcrypt ignores everything past 72 bytes. Without this, two long passwords
  // sharing a 72-byte prefix would authenticate interchangeably — reject rather
  // than silently truncate.
  @MaxLength(72)
  password: string;

  @ApiProperty({ example: 'Alice' })
  @IsString()
  @MinLength(1)
  name: string;

  @ApiPropertyOptional({
    example: 'ecd735f750f80ce51683cd53f720a4d20b081d05227f3c528ca3d0233ff12883',
    description:
      'Token from an invitation email. Supply it to join the inviting organization instead of creating a new one. Must have been issued to the same email address used here.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  invitationToken?: string;
}
