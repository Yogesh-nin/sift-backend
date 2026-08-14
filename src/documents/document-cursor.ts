import { BadRequestException } from '@nestjs/common';

/**
 * Keyset pagination cursors for the document list.
 *
 * The list is ordered by `(<sort column> DESC, id DESC)` and a cursor names the
 * last row of the previous page, so the next page is "everything strictly after
 * this point in that ordering". `id` is in the key only as a tiebreaker: neither
 * timestamp is unique, and two documents sharing a millisecond would otherwise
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
 * the parts and treating the result as meaningless keeps the ordering an
 * implementation detail. It is *not* a security measure: base64 is not encryption,
 * and the tenant filter is what actually contains the query.
 *
 * **Why the sort order is inside the cursor.** Two orderings mean a cursor is only
 * meaningful against the one it was minted for: a `(updatedAt, id)` position
 * replayed against a `(createdAt, id)` walk silently skips and repeats rows, and
 * every symptom of that looks like a pagination bug rather than a client mistake.
 * Carrying the sort makes the mismatch detectable, and `decodeCursor` requires the
 * expected sort as an argument so the check cannot be forgotten at a call site.
 */
export const DOCUMENT_SORTS = ['created', 'updated'] as const;

export type DocumentSort = (typeof DOCUMENT_SORTS)[number];

export const DEFAULT_DOCUMENT_SORT: DocumentSort = 'created';

/** The column each sort walks. Keep in step with the indexes in the schema. */
export const SORT_COLUMN: Record<DocumentSort, 'createdAt' | 'updatedAt'> = {
  created: 'createdAt',
  updated: 'updatedAt',
};

export interface DocumentCursor {
  sort: DocumentSort;
  /** The sort column's value on the last row of the previous page. */
  sortValue: Date;
  id: string;
}

const SEPARATOR = '|';

export function encodeCursor(cursor: DocumentCursor): string {
  return Buffer.from(
    [cursor.sort, cursor.sortValue.toISOString(), cursor.id].join(SEPARATOR),
    'utf8',
  ).toString('base64url');
}

function isDocumentSort(value: string): value is DocumentSort {
  return (DOCUMENT_SORTS as readonly string[]).includes(value);
}

/**
 * A malformed cursor is a 400, not a silent fall back to page one. Quietly
 * restarting the list would make a client bug look like a server that repeats
 * pages forever.
 *
 * `expectedSort` is the ordering the *current* request asked for. A cursor minted
 * under the other one is rejected rather than reinterpreted — see the note above
 * on why reinterpreting it corrupts the walk.
 */
export function decodeCursor(
  raw: string,
  expectedSort: DocumentSort,
): DocumentCursor {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');

  // Split on the *first two* separators rather than all of them, so the id keeps
  // whatever it contains. cuid()s never contain '|', but consuming the remainder
  // means a future id format can't quietly corrupt pagination — the same property
  // the two-field version of this codec had.
  const first = decoded.indexOf(SEPARATOR);
  const second = first === -1 ? -1 : decoded.indexOf(SEPARATOR, first + 1);
  if (second === -1) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  const sort = decoded.slice(0, first);
  const id = decoded.slice(second + 1);
  const sortValue = new Date(decoded.slice(first + 1, second));

  if (!isDocumentSort(sort) || Number.isNaN(sortValue.getTime()) || !id) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  if (sort !== expectedSort) {
    throw new BadRequestException(
      'This cursor was issued for a different sort order — start the list again to change ordering',
    );
  }

  return { sort, sortValue, id };
}
