import { BadRequestException } from '@nestjs/common';
import { decodeCursor, encodeCursor } from './document-cursor';

describe('document cursor', () => {
  it('round-trips a cursor without losing precision', () => {
    // Millisecond precision matters: the tiebreaker only kicks in on an exact
    // timestamp match, so a codec that truncated to seconds would silently make
    // ties common and page boundaries unstable.
    const cursor = {
      sort: 'created' as const,
      sortValue: new Date('2026-08-12T10:20:30.456Z'),
      id: 'doc_abc123',
    };

    const decoded = decodeCursor(encodeCursor(cursor), 'created');

    expect(decoded.sortValue.toISOString()).toBe('2026-08-12T10:20:30.456Z');
    expect(decoded.id).toBe('doc_abc123');
    expect(decoded.sort).toBe('created');
  });

  it('round-trips the updated ordering too', () => {
    const decoded = decodeCursor(
      encodeCursor({
        sort: 'updated',
        sortValue: new Date('2026-08-12T10:20:30.456Z'),
        id: 'doc_xyz',
      }),
      'updated',
    );

    expect(decoded.sort).toBe('updated');
    expect(decoded.id).toBe('doc_xyz');
  });

  it('produces a token with nothing readable in it', () => {
    // Not a security property — base64 is not encryption. The point is that the
    // token is opaque *by contract*, so clients don't start parsing it and the
    // sort order stays changeable.
    const encoded = encodeCursor({
      sort: 'created',
      sortValue: new Date('2026-08-12T10:20:30.456Z'),
      id: 'doc_abc123',
    });

    expect(encoded).not.toContain('doc_abc123');
    expect(encoded).not.toContain('2026');
    // base64url specifically: cursors travel in a query string, and '+' and '/'
    // would need escaping there.
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('survives an id containing the separator', () => {
    // cuid()s never contain '|', but consuming the remainder after the second
    // separator — rather than splitting on all of them — means an id format
    // change can't quietly corrupt pagination.
    const decoded = decodeCursor(
      encodeCursor({
        sort: 'created',
        sortValue: new Date(0),
        id: 'weird|id|value',
      }),
      'created',
    );

    expect(decoded.id).toBe('weird|id|value');
  });

  /**
   * The check that makes two sort orders safe to offer at all.
   *
   * A `(updatedAt, id)` position replayed against a `(createdAt, id)` walk is not
   * merely wrong, it is wrong *quietly*: the comparison still type-checks and
   * still returns rows, just the wrong ones — skipping some and repeating others.
   * Rejecting the mismatch is what turns that into a client error someone can see.
   */
  it('refuses a cursor issued under the other sort order', () => {
    const fromUpdated = encodeCursor({
      sort: 'updated',
      sortValue: new Date('2026-08-12T10:20:30.456Z'),
      id: 'doc_abc123',
    });

    expect(() => decodeCursor(fromUpdated, 'created')).toThrow(
      BadRequestException,
    );
    expect(() => decodeCursor(fromUpdated, 'created')).toThrow(
      /different sort order/i,
    );
  });

  describe('rejects rather than silently restarting', () => {
    // Falling back to page one on a bad cursor would turn a client bug into an
    // infinite loop that looks like a server repeating pages forever.
    it.each([
      ['not base64 at all', '!!!not-a-cursor!!!'],
      ['no separators', Buffer.from('nopipe').toString('base64url')],
      [
        'only one separator (the pre-sort cursor format)',
        Buffer.from('2026-08-12T10:20:30.456Z|doc_1').toString('base64url'),
      ],
      [
        'an unknown sort name',
        Buffer.from('sideways|2026-08-12T10:20:30.456Z|doc_1').toString(
          'base64url',
        ),
      ],
      [
        'an unparseable date',
        Buffer.from('created|never|doc_1').toString('base64url'),
      ],
      [
        'an empty id',
        Buffer.from('created|2026-08-12T10:20:30.456Z|').toString('base64url'),
      ],
      ['empty after decoding', Buffer.from('').toString('base64url')],
    ])('%s', (_label, raw) => {
      expect(() => decodeCursor(raw, 'created')).toThrow(BadRequestException);
    });
  });
});
