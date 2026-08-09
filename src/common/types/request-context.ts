import { Role } from '../../generated/prisma/enums';

/** Attached to `req.user` by JwtAuthGuard after verifying the access token. */
export interface AuthenticatedUser {
  id: string;
  email: string;
}

/** Attached to `req.orgId` / `req.role` by OrgMembershipGuard after verifying membership in the DB. */
export interface OrgContext {
  orgId: string;
  role: Role;
}
