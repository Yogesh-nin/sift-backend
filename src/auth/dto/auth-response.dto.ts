import { ApiProperty } from '@nestjs/swagger';

/** The user as it appears in API responses — never carries passwordHash (see SafeUser). */
export class UserDto {
  @ApiProperty({ example: 'cmslmefn400001o69iqzesnks' })
  id: string;

  @ApiProperty({ example: 'alice@example.com' })
  email: string;

  @ApiProperty({ example: 'Alice', nullable: true })
  name: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Set when the account is linked to Google.',
  })
  googleId: string | null;

  @ApiProperty({ example: '2026-08-09T09:48:50.224Z' })
  createdAt: Date;

  @ApiProperty({ example: '2026-08-09T09:48:50.224Z' })
  updatedAt: Date;
}

export class AuthResponseDto {
  @ApiProperty({
    description:
      'Short-lived JWT. Send as `Authorization: Bearer <token>`. Expires in `expiresIn` seconds.',
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  })
  accessToken: string;

  @ApiProperty({
    description:
      'Opaque long-lived token. Store it privately and exchange it at `POST /auth/refresh` for a new pair. ' +
      'Each refresh **replaces** it — keep the newest one, because replaying a spent token is treated as theft and ends the session.',
    example: 'k7Qw1s0nHh3rXG2pV9d4LcYbA6mZtR8uJfE5oNiWqSg',
  })
  refreshToken: string;

  @ApiProperty({
    description: 'Access token lifetime in seconds.',
    example: 900,
  })
  expiresIn: number;

  @ApiProperty({ type: UserDto })
  user: UserDto;
}

/** One live session in GET /auth/sessions. */
export class SessionDto {
  @ApiProperty({
    description:
      'Session id — stable for the life of the session, unlike the refresh token itself. Pass it to `DELETE /auth/sessions/{sessionId}`.',
    example: '0f6a1e9c-6b41-4f0e-9c2a-1c3d5e7f9a1b',
  })
  id: string;

  @ApiProperty({
    description: 'True for the session this request was made from.',
    example: false,
  })
  current: boolean;

  @ApiProperty({
    description:
      'User-Agent seen when the session was last refreshed. Client-supplied, so treat it as a hint, not proof.',
    example: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)',
    nullable: true,
  })
  userAgent: string | null;

  @ApiProperty({ example: '203.0.113.42', nullable: true })
  ipAddress: string | null;

  @ApiProperty({
    description: 'When this session began — its first login.',
    example: '2026-08-01T09:48:50.224Z',
  })
  startedAt: Date;

  @ApiProperty({
    description:
      'When it was last refreshed. Requests made with an unexpired access token are invisible here, so this is accurate to one access-token lifetime.',
    example: '2026-08-10T07:12:03.001Z',
  })
  lastActiveAt: Date;

  @ApiProperty({ example: '2026-09-09T07:12:03.001Z' })
  expiresAt: Date;
}

/** Response of POST /auth/logout-all. */
export class LogoutAllResponseDto {
  @ApiProperty({
    description: 'How many sessions were still live and have now been ended.',
    example: 3,
  })
  revokedSessions: number;
}

class OrgSummaryDto {
  @ApiProperty({ example: 'cmslmefn900011o69547n3lje' })
  id: string;

  @ApiProperty({ example: 'Acme' })
  name: string;
}

class MembershipSummaryDto {
  @ApiProperty({ enum: ['OWNER', 'ADMIN', 'MEMBER'], example: 'OWNER' })
  role: string;

  @ApiProperty({ type: OrgSummaryDto })
  org: OrgSummaryDto;
}

/** Response of GET /auth/me — the caller plus the orgs they belong to. */
export class CurrentUserDto {
  @ApiProperty({ example: 'cmslmefn400001o69iqzesnks' })
  id: string;

  @ApiProperty({ example: 'alice@example.com' })
  email: string;

  @ApiProperty({ example: 'Alice', nullable: true })
  name: string | null;

  @ApiProperty({ example: '2026-08-09T09:48:50.224Z' })
  createdAt: Date;

  @ApiProperty({
    example: true,
    description:
      'Whether this address has actually been proven to belong to the account — by clicking the confirmation link, redeeming an invitation sent to it, or signing in with Google. While false, invitations addressed to it cannot be listed or accepted by id.',
  })
  emailVerified: boolean;

  @ApiProperty({
    type: [MembershipSummaryDto],
    description: 'Every org the user belongs to, with their role in each.',
  })
  memberships: MembershipSummaryDto[];
}

/** Response of POST /auth/verify-email. */
export class VerifyEmailResponseDto {
  @ApiProperty({ example: 'alice@example.com' })
  email: string;

  @ApiProperty({ example: true })
  emailVerified: boolean;
}
