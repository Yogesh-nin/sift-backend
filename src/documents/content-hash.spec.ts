import { hashContent } from './content-hash';

/**
 * These are pinned constants, not values read back from the implementation.
 *
 * The migration backfills the column with
 * `encode(sha256(convert_to(content, 'UTF8')), 'hex')`, so this function has to
 * be plain hex SHA-256 of the UTF-8 bytes and nothing else — no salt, no
 * normalisation, no trimming. Asserting against the implementation would happily
 * survive any of those creeping in; asserting against known vectors will not.
 *
 * If these ever disagree, every document written before the migration looks
 * edited the first time it is saved after it, and gets needlessly re-embedded.
 */
describe('hashContent', () => {
  it('matches the canonical SHA-256 vector for "abc"', () => {
    expect(hashContent('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hashes the empty string rather than returning empty', () => {
    // Empty content is allowed (a titled placeholder), and it still needs a hash
    // — `contentHash` is NOT NULL.
    expect(hashContent('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('hashes UTF-8 bytes, not UTF-16 code units', () => {
    // The database side converts to UTF-8 explicitly, so anything hashing the JS
    // string's internal representation would disagree on every non-ASCII document.
    expect(hashContent('é')).toBe(
      '4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c',
    );
    expect(hashContent('日本語')).toBe(
      '77710aedc74ecfa33685e33a6c7df5cc83004da1bdcef7fb280f5c2b2e97e0a5',
    );
  });

  it('distinguishes changes a naive comparison would miss', () => {
    expect(hashContent('a')).not.toBe(hashContent('a '));
    expect(hashContent('a\nb')).not.toBe(hashContent('a\r\nb'));
  });
});
