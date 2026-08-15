import { BadRequestException } from '@nestjs/common';
import { decodeSessionCursor, encodeSessionCursor } from './chat-cursor';

describe('session cursor', () => {
  it('round-trips a position', () => {
    const cursor = {
      updatedAt: new Date('2026-08-15T10:11:12.345Z'),
      id: 'clx123',
    };

    expect(decodeSessionCursor(encodeSessionCursor(cursor))).toEqual(cursor);
  });

  it('preserves millisecond precision', () => {
    // The ordering key is a timestamp written by clock_timestamp(), so two
    // sessions can differ by less than a second. A codec that rounded would make
    // the keyset boundary ambiguous and drop or repeat a row.
    const cursor = {
      updatedAt: new Date('2026-08-15T10:11:12.999Z'),
      id: 'clx123',
    };

    expect(
      decodeSessionCursor(encodeSessionCursor(cursor)).updatedAt.getTime(),
    ).toBe(cursor.updatedAt.getTime());
  });

  it('is opaque — not the bare id', () => {
    const encoded = encodeSessionCursor({
      updatedAt: new Date('2026-08-15T10:11:12.345Z'),
      id: 'clx123',
    });

    expect(encoded).not.toContain('clx123');
  });

  it('rejects a cursor with no separator', () => {
    const garbage = Buffer.from('nope', 'utf8').toString('base64url');
    expect(() => decodeSessionCursor(garbage)).toThrow(BadRequestException);
  });

  it('rejects an unparseable timestamp', () => {
    const bad = Buffer.from('not-a-date|clx123', 'utf8').toString('base64url');
    expect(() => decodeSessionCursor(bad)).toThrow(BadRequestException);
  });

  it('rejects an empty id', () => {
    const bad = Buffer.from('2026-08-15T10:11:12.345Z|', 'utf8').toString(
      'base64url',
    );
    expect(() => decodeSessionCursor(bad)).toThrow(BadRequestException);
  });

  it('rejects arbitrary non-base64 input rather than throwing something untyped', () => {
    // A client passing a document cursor here, or a truncated string, must get a
    // 400 — not a 500 from Buffer or Date.
    expect(() => decodeSessionCursor('!!!!')).toThrow(BadRequestException);
  });

  it('keeps an id containing the separator intact', () => {
    // cuid()s never contain '|', but consuming the remainder rather than
    // splitting on every separator means a future id format cannot quietly
    // corrupt pagination.
    const cursor = {
      updatedAt: new Date('2026-08-15T10:11:12.345Z'),
      id: 'we|ird|id',
    };

    expect(decodeSessionCursor(encodeSessionCursor(cursor)).id).toBe(
      'we|ird|id',
    );
  });
});
