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
    description: 'JWT bearer token. Send as `Authorization: Bearer <token>`.',
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  })
  accessToken: string;

  @ApiProperty({ type: UserDto })
  user: UserDto;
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
    type: [MembershipSummaryDto],
    description: 'Every org the user belongs to, with their role in each.',
  })
  memberships: MembershipSummaryDto[];
}
