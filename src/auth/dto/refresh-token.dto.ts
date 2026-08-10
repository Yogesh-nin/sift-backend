import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Body of both POST /auth/refresh and POST /auth/logout.
 *
 * The token travels in the body rather than a query string so it stays out of access
 * logs, proxy logs, and `Referer` headers — the same reasoning as the OAuth callback
 * putting it in a URL fragment.
 */
export class RefreshTokenDto {
  @ApiProperty({
    description: 'The refresh token from the most recent auth response.',
    example: 'k7Qw1s0nHh3rXG2pV9d4LcYbA6mZtR8uJfE5oNiWqSg',
  })
  @IsString()
  @IsNotEmpty()
  // Bounded so a multi-megabyte body can't be pushed through to a database lookup.
  // Real tokens are 43 characters (32 random bytes, base64url).
  @MaxLength(512)
  refreshToken: string;
}
