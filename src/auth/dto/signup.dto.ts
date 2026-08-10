import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/**
 * Signup has two shapes, distinguished by whether an invitation token is present:
 *
 *   without token — create a new organization and become its OWNER (`orgName` required)
 *   with token    — join the inviting organization at the invited role (`orgName` rejected)
 *
 * Keeping both on one endpoint means an invited user never has to create a throwaway
 * organization just to get an account.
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
    example: 'Acme',
    description:
      'Name of a new organization to create; the signing-up user becomes its OWNER. Required unless `invitationToken` is supplied, and rejected when it is.',
  })
  @ValidateIf((dto: SignupDto) => dto.invitationToken === undefined)
  @IsString()
  @MinLength(1)
  orgName?: string;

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
