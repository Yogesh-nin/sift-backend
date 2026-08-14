import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { EmbeddingStatus } from '../generated/prisma/enums';
import { chunkMarkdown } from './chunk-markdown';
import { EmbeddingProvider, EmbeddingTask } from './embedding-provider';

/**
 * What one pass of the worker did, returned so the caller can react without
 * re-reading the database.
 */
export type EmbedOutcome =
  /** Chunks were replaced and the document is current. */
  | { status: 'embedded'; chunks: number }
  /** The document was deleted before the job ran. Not an error. */
  | { status: 'not-found' }
  /** Already embedded at this exact content hash — nothing to do. */
  | { status: 'already-current' }
  /**
   * The content changed while this job was embedding the previous version. The
   * work is discarded rather than written, and the caller re-queues.
   */
  | { status: 'superseded' };

/** pgvector's text input format: `[0.1,0.2,...]`. */
function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

/**
 * Turning a document into chunk rows with vectors attached.
 *
 * Deliberately separate from the BullMQ processor. Everything here is ordinary
 * async code against Prisma and an injected provider, so it can be driven directly
 * from a test with no Redis, no job lifecycle and no timing — while the processor
 * stays thin enough to be obviously correct by reading it.
 *
 * Every method takes `orgId` and puts it in the WHERE clause, per CLAUDE.md's
 * non-negotiable rule. That the worker gets its `orgId` from a job payload rather
 * than from a request guard changes nothing about the requirement — and the
 * composite foreign key on `chunks` means a mismatched pair is rejected by
 * Postgres rather than quietly writing a chunk into the wrong tenant (D-47).
 */
@Injectable()
export class EmbeddingsService {
  private readonly logger = new Logger('EmbeddingsService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: EmbeddingProvider,
  ) {}

  /**
   * Embed one document and atomically replace its chunks.
   *
   * The shape of this is: read the content and remember its hash, do the slow
   * network work *outside* any transaction, then commit only if the content is
   * still what was read. Holding a transaction open across a multi-second API call
   * would pin a connection and a row lock for the duration — under any real load
   * that is how a connection pool is exhausted.
   *
   * The cost of not holding a lock is that the content can change underneath, which
   * is what the compare-and-swap on `contentHash` exists to catch. It is the same
   * shape as `RefreshTokenService`'s rotation and the document version check in
   * D-51: the condition lives in the UPDATE's WHERE clause, because read-then-write
   * is not atomic no matter how close together the two statements are.
   */
  async embedDocument(
    documentId: string,
    orgId: string,
  ): Promise<EmbedOutcome> {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: {
        id: true,
        content: true,
        contentHash: true,
        embeddedContentHash: true,
        embeddingStatus: true,
      },
    });

    // A deleted document is a completed job, not a failed one. Retrying would never
    // succeed, and a queue full of permanently failing jobs for rows that no longer
    // exist obscures the failures that matter.
    if (!document) {
      return { status: 'not-found' };
    }

    // Idempotent by design: the reconciler, a manual re-embed, and a duplicate
    // delivery can all arrive for a document that is already current. Re-embedding
    // it would burn quota to produce identical rows.
    if (
      document.contentHash === document.embeddedContentHash &&
      document.embeddingStatus === EmbeddingStatus.READY
    ) {
      return { status: 'already-current' };
    }

    const contentHash = document.contentHash;

    // Marked PROCESSING only if the content is still the version being worked on.
    // Scoped by orgId as well as id, so a job carrying a mismatched pair touches
    // nothing at all.
    //
    // `embeddingStartedAt` is the reconciler's only signal that a worker took this
    // document and never came back. It cannot use `updatedAt` for that, because
    // `updatedAt` deliberately no longer moves for background writes — see the
    // migration 20260814160000_embedding_state_does_not_touch_updated_at.
    await this.prisma.document.updateMany({
      where: { id: documentId, orgId, contentHash },
      data: {
        embeddingStatus: EmbeddingStatus.PROCESSING,
        embeddingStartedAt: new Date(),
      },
    });

    const chunks = chunkMarkdown(document.content);

    // An empty document is legitimately zero chunks. It still has to reach READY
    // with its hash recorded, or it stays PENDING forever and the reconciler picks
    // it up again on every single pass.
    if (chunks.length === 0) {
      const written = await this.commit(documentId, orgId, contentHash, [], []);
      return written
        ? { status: 'embedded', chunks: 0 }
        : { status: 'superseded' };
    }

    const vectors = await this.provider.embed(
      chunks.map((chunk) => chunk.content),
      EmbeddingTask.DOCUMENT,
    );

    const written = await this.commit(
      documentId,
      orgId,
      contentHash,
      chunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        content: chunk.content,
        tokenCount: chunk.tokenCount,
      })),
      vectors,
    );

    if (!written) {
      // Someone saved an edit while the embedding call was in flight. The vectors
      // just computed describe text nobody is storing any more, so they are thrown
      // away rather than written over the newer content's chunks.
      this.logger.log(
        `Document ${documentId} changed during embedding; discarding stale vectors`,
      );
      return { status: 'superseded' };
    }

    return { status: 'embedded', chunks: chunks.length };
  }

  /**
   * Replace a document's chunks and mark it current, in one transaction.
   *
   * Returns false if the compare-and-swap found the content had moved on, in which
   * case nothing at all is written — the CAS runs *first* precisely so a superseded
   * job cannot delete the chunks belonging to the newer version before discovering
   * it should not have.
   */
  private async commit(
    documentId: string,
    orgId: string,
    contentHash: string,
    chunks: { chunkIndex: number; content: string; tokenCount: number }[],
    vectors: number[][],
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.document.updateMany({
        where: { id: documentId, orgId, contentHash },
        data: {
          embeddedContentHash: contentHash,
          embeddingStatus: EmbeddingStatus.READY,
        },
      });

      if (claimed.count === 0) {
        return false;
      }

      // Delete-then-insert rather than diffing. Chunk boundaries shift when content
      // changes, so "which chunks are unchanged" is not a cheap question, and the
      // unique index on (documentId, chunkIndex) makes a partial replace a
      // constraint violation rather than a silently duplicated position.
      await tx.chunk.deleteMany({ where: { documentId, orgId } });

      if (chunks.length === 0) {
        return true;
      }

      // Raw SQL because Prisma cannot write an `Unsupported` column. One statement
      // for the whole document rather than a row at a time — every value is still a
      // bound parameter, the `::vector` cast being the only literal SQL here.
      //
      // `AT TIME ZONE 'UTC'` is not decoration. `clock_timestamp()` is a
      // `timestamptz`, and storing it in a `timestamp without time zone` column
      // converts it to the *server's local* time — while Prisma reads that column
      // as UTC. Writing it bare put chunk timestamps hours out on any server not
      // running in UTC. See migration 20260814170000_timestamps_are_stored_in_utc.
      //
      // `gen_random_uuid()::text` lets Postgres mint the ids: nothing reads or
      // parses a chunk id, and generating them in the database keeps this a single
      // self-contained statement.
      const rows = chunks.map(
        (chunk, i) => Prisma.sql`(
          gen_random_uuid()::text,
          ${orgId},
          ${documentId},
          ${chunk.chunkIndex},
          ${chunk.content},
          ${chunk.tokenCount},
          ${toVectorLiteral(vectors[i])}::vector,
          (clock_timestamp() AT TIME ZONE 'UTC')
        )`,
      );

      await tx.$executeRaw`
        INSERT INTO "chunks" (
          "id", "orgId", "documentId", "chunkIndex",
          "content", "tokenCount", "embedding", "createdAt"
        )
        VALUES ${Prisma.join(rows)}
      `;

      return true;
    });
  }

  /**
   * Record that embedding failed, without clobbering a newer version.
   *
   * Guarded on `contentHash` for the same reason the success path is: if the user
   * has saved an edit since this attempt began, that new version is PENDING and
   * deserves its own attempt. Marking the document FAILED here would apply this
   * job's verdict to content it never looked at.
   *
   * `embeddedContentHash` is deliberately untouched, so it keeps pointing at
   * whatever was last successfully embedded. Chunks from the previous version stay
   * in place and stay searchable — stale results beat no results, and the staleness
   * remains visible because the two hashes still differ (D-52).
   */
  async markFailed(
    documentId: string,
    orgId: string,
    contentHash: string,
  ): Promise<void> {
    await this.prisma.document.updateMany({
      where: { id: documentId, orgId, contentHash },
      data: { embeddingStatus: EmbeddingStatus.FAILED },
    });
  }

  /** The content hash a job should attribute its failure to. */
  async currentContentHash(
    documentId: string,
    orgId: string,
  ): Promise<string | null> {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: { contentHash: true },
    });
    return document?.contentHash ?? null;
  }

  /**
   * Is this document's stored embedding still current?
   *
   * The definition from D-52, in one place: a comparison of two recorded facts
   * rather than a flag anybody has to remember to set.
   */
  async isStale(documentId: string, orgId: string): Promise<boolean> {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: { contentHash: true, embeddedContentHash: true },
    });
    if (!document) {
      return false;
    }
    return document.contentHash !== document.embeddedContentHash;
  }
}
