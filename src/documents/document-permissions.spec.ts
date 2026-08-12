import { ForbiddenException } from '@nestjs/common';
import {
  assertCanMutateDocument,
  canMutateDocument,
} from './document-permissions';
import { Role } from '../generated/prisma/enums';

const AUTHOR = 'user-author';
const SOMEONE_ELSE = 'user-other';

describe('canMutateDocument', () => {
  describe('MEMBER', () => {
    it('may modify a document they wrote', () => {
      expect(canMutateDocument(AUTHOR, Role.MEMBER, AUTHOR)).toBe(true);
    });

    it('may not modify a document someone else wrote', () => {
      expect(canMutateDocument(SOMEONE_ELSE, Role.MEMBER, AUTHOR)).toBe(false);
    });
  });

  // The whole point of the rule: elevated roles are not restricted to their own
  // documents, which is what makes moderating and cleaning up an org possible.
  describe.each([Role.ADMIN, Role.OWNER])('%s', (role) => {
    it('may modify a document they wrote', () => {
      expect(canMutateDocument(AUTHOR, role, AUTHOR)).toBe(true);
    });

    it('may modify a document someone else wrote', () => {
      expect(canMutateDocument(SOMEONE_ELSE, role, AUTHOR)).toBe(true);
    });
  });

  it('decides on the author, not on string similarity', () => {
    // Guards against a `startsWith`/`includes` style regression, which would let
    // "user-author-2" edit "user-author"'s documents.
    expect(canMutateDocument('user-author-2', Role.MEMBER, AUTHOR)).toBe(false);
  });
});

describe('assertCanMutateDocument', () => {
  it('is silent when permitted', () => {
    expect(() =>
      assertCanMutateDocument(AUTHOR, Role.MEMBER, AUTHOR),
    ).not.toThrow();
  });

  it('throws ForbiddenException when not', () => {
    expect(() =>
      assertCanMutateDocument(SOMEONE_ELSE, Role.MEMBER, AUTHOR),
    ).toThrow(ForbiddenException);
  });

  it('says who may edit, without naming the author', () => {
    // The message explains the rule so a client can render something useful, but
    // does not leak which specific user wrote the document.
    expect(() =>
      assertCanMutateDocument(SOMEONE_ELSE, Role.MEMBER, AUTHOR),
    ).toThrow(/only the author, or an admin or owner/i);
    expect(() =>
      assertCanMutateDocument(SOMEONE_ELSE, Role.MEMBER, AUTHOR),
    ).not.toThrow(new RegExp(AUTHOR));
  });
});
