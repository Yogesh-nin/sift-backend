import { User } from '../../generated/prisma/client';

/** A User with passwordHash stripped — never let the hash leave the service layer. */
export type SafeUser = Omit<User, 'passwordHash'>;

export function toSafeUser(user: User): SafeUser {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to exclude it
  const { passwordHash, ...safeUser } = user;
  return safeUser;
}
