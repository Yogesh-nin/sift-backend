import { escapeLikeTerm } from './like-pattern';

describe('escapeLikeTerm', () => {
  it('escapes the wildcards that made ?q= match everything', () => {
    // The regression this exists for: unescaped, `%` and `_` are LIKE wildcards,
    // so searching for either returned the organization's entire document list.
    expect(escapeLikeTerm('%')).toBe('\\%');
    expect(escapeLikeTerm('_')).toBe('\\_');
  });

  it('escapes the escape character itself', () => {
    expect(escapeLikeTerm('\\')).toBe('\\\\');
  });

  it('does not double-escape the backslashes it adds', () => {
    // The ordering trap: escaping `\` after `%` would turn the `\` this function
    // just inserted into `\\`, and the pattern would search for a literal
    // backslash followed by a percent sign rather than a literal percent sign.
    expect(escapeLikeTerm('100%')).toBe('100\\%');
    expect(escapeLikeTerm('a_b%c')).toBe('a\\_b\\%c');
  });

  it('leaves ordinary search terms untouched', () => {
    expect(escapeLikeTerm('Onboarding checklist')).toBe('Onboarding checklist');
    expect(escapeLikeTerm('')).toBe('');
  });

  it('leaves characters that are not LIKE metacharacters alone', () => {
    // Notably `*` and `?`, which people expect to be wildcards and are not, and
    // the regex metacharacters — this is a LIKE pattern, not a regex.
    expect(escapeLikeTerm('a*b?c.d[e]')).toBe('a*b?c.d[e]');
  });

  it('handles a term that is nothing but metacharacters', () => {
    expect(escapeLikeTerm('%_\\')).toBe('\\%\\_\\\\');
  });
});
