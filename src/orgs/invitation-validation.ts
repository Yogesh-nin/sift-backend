import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Invitation } from '../generated/prisma/client';

/**
 * The rules an invitation must satisfy before it can be redeemed.
 *
 * A pure function rather than a service method because two different flows need it —
 * an existing user accepting an invite, and a brand-new user signing up through one —
 * and the second happens mid-transaction before a user row exists. Keeping the checks
 * in one place means the two paths can't drift apart.
 *
 * The email check is the security-critical one: without it the token alone would be a
 * bearer credential, redeemable by anyone who obtained it.
 */
export function assertInvitationUsable(
  invitation: Invitation | null,
  userEmail: string,
): asserts invitation is Invitation {
  if (!invitation) {
    throw new NotFoundException('Invitation not found');
  }
  if (invitation.acceptedAt) {
    throw new ConflictException('Invitation has already been accepted');
  }
  if (invitation.expiresAt < new Date()) {
    throw new BadRequestException('Invitation has expired');
  }
  if (invitation.email !== userEmail.toLowerCase()) {
    throw new ForbiddenException(
      'This invitation was issued to a different email address',
    );
  }
}
