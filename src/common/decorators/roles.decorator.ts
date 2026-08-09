import { SetMetadata } from '@nestjs/common';
import { Role } from '../../generated/prisma/enums';

export const ROLES_KEY = 'roles';

/** Restricts a route to the given org roles. Requires OrgMembershipGuard to have run first. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
