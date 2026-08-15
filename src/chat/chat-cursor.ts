import { BadRequestException } from '@nestjs/common';

/**
 * Keyset pagination cursor for the chat session list.
 *
 * Deliberately a separate, simpler codec than `document-cursor.ts` rather than a
 * shared generic one. That file carries a `sort` field because documents offer two
 * orderings and D-54 found that replaying a cursor under the wrong one silently
 * returns plausible, wrong rows. Sessions offer exactly one ordering, so there is
 * no mismatch to detect, and generalising the two would mean either a sort field
 * that is always the same value or a type parameter earning nothing.
 *
 * **Why `updatedAt` and not `createdAt`.** Documents default to newest-created
 * because editing a document should not reshuffle a list someone is reading.
 * A conversation is the opposite: "most recently active" is the only ordering a
 * chat list can sensibly have, and a session rising to the top when you reply in
 * it is the expected behaviour rather than a surprise.
 *
 * That does mean a session can move under a paginating client — reply to an old
 * conversation mid-walk and it jumps to page one, so the walk may miss it. This is
 * the hazard D-50 avoided by not sorting documents on `updatedAt`, accepted here
 * because the alternative is worse and because the row that moves is one the
 * client just acted on, so its absence further down is not a surprise either.
 */
export interface SessionCursor {
  updatedAt: Date;
  id: string;
}

const SEPARATOR = '|';

export function encodeSessionCursor(cursor: SessionCursor): string {
  return Buffer.from(
    [cursor.updatedAt.toISOString(), cursor.id].join(SEPARATOR),
    'utf8',
  ).toString('base64url');
}

/**
 * A malformed cursor is a 400, not a silent restart from page one — quietly
 * returning the first page again would make a client bug present as a server that
 * paginates forever.
 */
export function decodeSessionCursor(raw: string): SessionCursor {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');

  // Split on the first separator only, so the id keeps whatever it contains.
  // cuid()s never contain '|', but consuming the remainder means a future id
  // format cannot quietly corrupt pagination.
  const boundary = decoded.indexOf(SEPARATOR);
  if (boundary === -1) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  const updatedAt = new Date(decoded.slice(0, boundary));
  const id = decoded.slice(boundary + 1);

  if (Number.isNaN(updatedAt.getTime()) || !id) {
    throw new BadRequestException('Malformed pagination cursor');
  }

  return { updatedAt, id };
}
