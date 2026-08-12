import { createHash } from 'node:crypto';

/**
 * SHA-256 of a document's content, hex-encoded.
 *
 * Must stay byte-for-byte compatible with the SQL used to backfill the column in
 * `20260812090000_add_document_versioning_and_embedding_state`
 * (`encode(sha256(convert_to(content, 'UTF8')), 'hex')`), or a document written
 * before the migration and edited after it would look changed when it wasn't.
 *
 * SHA-256 rather than a cheaper non-cryptographic hash because the comparison
 * `contentHash != embeddedContentHash` is what decides whether stored embeddings
 * are still valid. A collision there means silently serving search results built
 * from text the document no longer contains, and the cost of hashing 100kB is
 * irrelevant next to the embedding call it guards.
 */
export function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
