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
}

/** Attached to `req.orgId` / `req.role` by OrgMembershipGuard after verifying membership in the DB. */
export interface OrgContext {
  orgId: string;
  role: Role;
}
