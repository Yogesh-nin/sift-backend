import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/**
 * Body of POST /auth/verify-email.
 *
 * The token arrives in the body rather than a query string for the same reason
 * the refresh token does — query strings land in access logs, proxy logs and
 * `Referer` headers. The emailed link puts it in the URL, and the frontend page
 * is expected to lift it out and POST it here.
 */
export class VerifyEmailDto {
  @ApiProperty({
    description: 'The token from the confirmation link.',
    example: 'Qw1s0nHh3rXG2pV9d4LcYbA6mZtR8uJfE5oNiWqSg7k',
  })
  @IsString()
  @IsNotEmpty()
  // Real tokens are 43 characters (32 random bytes, base64url); bounded so a huge
  // body can't be pushed through to a database lookup.
  @MaxLength(512)
  token: string;

  @ApiPropertyOptional({
    format: 'email',
    example: 'alice@sift.test',
    description:
      'Only consulted for the local-development test-address code, which is shared and therefore identifies nobody on its own. A real token is unique and self-identifying, so this field is ignored on the normal path — supplying it there changes nothing.',
  })
  @IsOptional()
  @IsEmail()
  email?: string;
}
