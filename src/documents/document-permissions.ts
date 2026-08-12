import { ForbiddenException } from '@nestjs/common';
import { Role } from '../generated/prisma/enums';

/**
 * Who may modify a document.
 *
 * A pure function rather than a `@Roles()` decorator because the rule isn't
 * expressible as one: `RolesGuard` knows the caller's role and nothing else, and
 * this rule also depends on *who wrote the document*. Keeping it here rather than
 * inline in the service follows the same pattern as `assertInvitationUsable` and
 * `defaultOrgName` — the branching logic that's worth unit-testing lives in a
 * function you can call directly, without a Prisma mock.
 *
 * The rule: **anyone in the org can write documents; only the author, or an
 * ADMIN/OWNER, can change or delete one.**
 *
 * The roadmap's placeholder was MEMBER read-only. That was rejected: in a
 * knowledge base where only admins can add knowledge, the knowledge doesn't get
 * added. This is deliberately *not* a per-document permission system either
 * (explicitly out of scope) — there is no grant table and nothing to configure,
 * just one authorship predicate plus the org roles that already exist.
 */
export function canMutateDocument(
  actorUserId: string,
  actorRole: Role,
  documentCreatedById: string,
): boolean {
  if (actorRole === Role.OWNER || actorRole === Role.ADMIN) {
    return true;
  }
  return actorUserId === documentCreatedById;
}

/**
 * Throws `ForbiddenException` unless `canMutateDocument` allows it.
 *
 * 403 and not 404 here, deliberately, and it is the one place in this module that
 * admits a document exists: the caller is a verified member of the organization
 * that owns it, so they can already see it in the list and read it. Hiding it at
 * this point would conceal nothing and produce a confusing "it vanished" client.
 * Cross-*org* access is the case that must not leak existence, and that is handled
 * by scoping on `orgId` in the WHERE clause instead — see DocumentsService.
 */
export function assertCanMutateDocument(
  actorUserId: string,
  actorRole: Role,
  documentCreatedById: string,
): void {
  if (!canMutateDocument(actorUserId, actorRole, documentCreatedById)) {
    throw new ForbiddenException(
      'Only the author, or an admin or owner, can modify this document',
    );
  }
}
