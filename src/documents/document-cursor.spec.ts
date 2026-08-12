import { BadRequestException } from '@nestjs/common';
import { decodeCursor, encodeCursor } from './document-cursor';

describe('document cursor', () => {
  it('round-trips a cursor without losing precision', () => {
    // Millisecond precision matters: the tiebreaker only kicks in on an exact
    // timestamp match, so a codec that truncated to seconds would silently make
    // ties common and page boundaries unstable.
    const cursor = {
      createdAt: new Date('2026-08-12T10:20:30.456Z'),
      id: 'doc_abc123',
    };

    const decoded = decodeCursor(encodeCursor(cursor));

    expect(decoded.createdAt.toISOString()).toBe('2026-08-12T10:20:30.456Z');
    expect(decoded.id).toBe('doc_abc123');
  });

  it('produces a token with nothing readable in it', () => {
    // Not a security property — base64 is not encryption. The point is that the
    // token is opaque *by contract*, so clients don't start parsing it and the
    // sort order stays changeable.
    const encoded = encodeCursor({
      createdAt: new Date('2026-08-12T10:20:30.456Z'),
      id: 'doc_abc123',
    });

    expect(encoded).not.toContain('doc_abc123');
    expect(encoded).not.toContain('2026');
    // base64url specifically: cursors travel in a query string, and '+' and '/'
    // would need escaping there.
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('survives an id containing the separator', () => {
    // cuid()s never contain '|', but splitting on the first separator rather than
    // all of them means an id format change can't quietly corrupt pagination.
    const decoded = decodeCursor(
      encodeCursor({ createdAt: new Date(0), id: 'weird|id|value' }),
    );

    expect(decoded.id).toBe('weird|id|value');
  });

  describe('rejects rather than silently restarting', () => {
    // Falling back to page one on a bad cursor would turn a client bug into an
    // infinite loop that looks like a server repeating pages forever.
    it.each([
      ['not base64 at all', '!!!not-a-cursor!!!'],
      ['missing the separator', Buffer.from('nopipe').toString('base64url')],
      ['an unparseable date', Buffer.from('never|doc_1').toString('base64url')],
      [
        'an empty id',
        Buffer.from('2026-08-12T10:20:30.456Z|').toString('base64url'),
      ],
      ['empty after decoding', Buffer.from('').toString('base64url')],
    ])('%s', (_label, raw) => {
      expect(() => decodeCursor(raw)).toThrow(BadRequestException);
    });
  });
});
