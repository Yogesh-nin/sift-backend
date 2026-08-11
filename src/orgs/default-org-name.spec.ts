import { defaultOrgName } from './default-org-name';

describe('defaultOrgName', () => {
  it('names the org after the user', () => {
    expect(defaultOrgName('Alice', 'alice@example.com')).toBe(
      "Alice's Organization",
    );
  });

  it('falls back to the email when there is no name', () => {
    // Google may return a profile with no display name, and the signup DTO's
    // name is optional at the database level.
    expect(defaultOrgName(null, 'alice@example.com')).toBe(
      "alice@example.com's Organization",
    );
    expect(defaultOrgName(undefined, 'alice@example.com')).toBe(
      "alice@example.com's Organization",
    );
  });

  it('treats a whitespace-only name as absent', () => {
    // MinLength(1) on the DTO accepts '   ', which would otherwise produce
    // "   's Organization".
    expect(defaultOrgName('   ', 'alice@example.com')).toBe(
      "alice@example.com's Organization",
    );
  });

  it('trims surrounding whitespace', () => {
    expect(defaultOrgName('  Alice  ', 'alice@example.com')).toBe(
      "Alice's Organization",
    );
  });
});
