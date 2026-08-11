/**
 * The name a brand-new account's organization gets when the user didn't pick one.
 *
 * A pure function, and deliberately not inlined at the call site, because both
 * signup paths (email/password and Google OAuth) must produce identical names —
 * an asymmetry here is exactly the kind of thing that goes unnoticed until a
 * user signs in the other way and lands somewhere that looks unfamiliar.
 *
 * This is a placeholder, not a considered name: the org is renameable through
 * `PATCH /orgs/:orgId` and the client is expected to prompt for a real one on
 * first run. Falling back to the email keeps the org identifiable when Google
 * returns no display name and the signup DTO's `name` was whitespace.
 */
export function defaultOrgName(
  userName: string | null | undefined,
  email: string,
): string {
  const label = userName?.trim() || email;
  return `${label}'s Organization`;
}
