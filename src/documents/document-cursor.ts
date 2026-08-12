import { BadRequestException } from '@nestjs/common';

/**
 * Keyset pagination cursors for the document list.
 *
 * The list is ordered by `(createdAt DESC, id DESC)` and a cursor names the last
 * row of the previous page, so the next page is "everything strictly after this
 * point in that ordering". `id` is in the key only as a tiebreaker: `createdAt`
 * alone is not unique, and two documents sharing a millisecond would otherwise
 * make a page boundary ambiguous — dropping or repeating a row.
 *
 * **Why keyset rather than OFFSET.** Offset counts rows from the start on every
 * request, so an insert while a client is paginating shifts everything down and
 * the client sees a row twice; a delete makes it skip one. Keyset is anchored to
 * a value, not a position, so concurrent writes can't shuffle a page under it.
 *
 * **Why an opaque encoding rather than the raw id.** Prisma's `cursor:` option
 * would take a bare document id, which invites a client to pass an id it found
 * somewhere else and makes the pagination key part of the API contract. Encoding
 * both halves and treating the result as meaningless keeps the ordering an
 * implementation detail — switching to `(updatedAt, id)` later is then a
 * server-side change, not a breaking one. It is *not* a security measure: base64
 * is not encryption, and the tenant filter is what actually contains the query.
 */
export interface DocumentCursor {
  createdAt: Date;
  id: string;
}

export function encodeCursor(cursor: DocumentCursor): string {
  return Buffer.from(
    `${cursor.createdAt.toISOString()}|${cursor.id}`,
    'utf8',
  ).toString('base64url');
}

/**
 * A malformed cursor is a 400, not a silent fall back to page one. Quietly
 * restarting the list would make a client bug look like a server that repeats
 * pages forever.
 */
export function decodeCursor(raw: string): DocumentCursor {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const separator = decoded.indexOf('|');
  if (separator === -1) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  const createdAt = new Date(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(createdAt.getTime()) || id.length === 0) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  return { createdAt, id };
}
