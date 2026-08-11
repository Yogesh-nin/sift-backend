import { Role } from '../../generated/prisma/enums';

/** Attached to `req.user` by JwtAuthGuard after verifying the access token. */
export interface AuthenticatedUser {
  id: string;
  email: string;
  /**
   * Which session (refresh-token family) this access token belongs to, so the
   * caller can be told which entry in its own session list is the one it is using.
   * Absent on tokens issued before sessions existed, until they expire.
   */
  sessionId?: string;
  /**
   * Whether the address in `email` has actually been proven to belong to this
   * account. Read fresh from the user row on every request, not carried in the
   * token, so verifying takes effect immediately instead of at the next refresh.
   *
   * Anything that authorizes on an email address must consult this first — an
   * unverified address is a string the user typed (see docs/decisions.md D-42).
   */
  emailVerified: boolean;
}

/** Attached to `req.orgId` / `req.role` by OrgMembershipGuard after verifying membership in the DB. */
export interface OrgContext {
  orgId: string;
  role: Role;
}
