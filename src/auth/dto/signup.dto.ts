import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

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

  @ApiProperty({
    example: 'Acme',
    description:
      'An organization is created alongside the account; the signing-up user becomes its OWNER.',
  })
  @IsString()
  @MinLength(1)
  orgName: string;
}
