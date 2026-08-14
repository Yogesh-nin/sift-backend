import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { EmbeddingStatus, Role } from '../generated/prisma/enums';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { assertCanMutateDocument } from './document-permissions';
import {
  DEFAULT_DOCUMENT_SORT,
  decodeCursor,
  encodeCursor,
  type DocumentCursor,
  type DocumentSort,
} from './document-cursor';
import { hashContent } from './content-hash';
import { escapeLikeTerm } from './like-pattern';
import {
  DEFAULT_PAGE_SIZE,
  MAX_DOCUMENTS_PER_ORG,
} from './documents.constants';
import { EmbeddingQueueService } from '../embeddings/embedding-queue.service';

/** Author/editor projection. Never `include: { createdBy: true }` — see below. */
const PERSON_SELECT = { id: true, name: true, email: true } as const;

/**
 * Every field the API ever returns for a document, written out explicitly.
 *
 * Not `include: { createdBy: true }`, which would serialize the author's
 * `passwordHash` — the exact bug D-08 records escaping through `/auth/signup`.
 * `contentHash` and `embeddedContentHash` are internal bookkeeping and stay off
 * the wire; `embeddingStatus` is the part of that state a client can act on.
 */
const SUMMARY_SELECT = {
  id: true,
  title: true,
  version: true,
  embeddingStatus: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: PERSON_SELECT },
  updatedBy: { select: PERSON_SELECT },
} as const;

/** The list endpoint's projection is the summary *without* `content` — see DocumentSummaryDto. */
const DETAIL_SELECT = { ...SUMMARY_SELECT, content: true } as const;

/**
 * The "strictly past this point" half of the keyset walk, written out per sort
 * order rather than with a computed key.
 *
 * A computed `{ [column]: … }` over a union of column names widens to an index
 * signature, which Prisma's `WhereInput` rightly refuses — and casting past that
 * would remove the one check that catches a column name the index doesn't cover.
 */
function keysetPredicate(cursor: DocumentCursor): Prisma.DocumentWhereInput {
  const { sortValue, id } = cursor;
  return cursor.sort === 'updated'
    ? {
        OR: [
          { updatedAt: { lt: sortValue } },
          { updatedAt: sortValue, id: { lt: id } },
        ],
      }
    : {
        OR: [
          { createdAt: { lt: sortValue } },
          { createdAt: sortValue, id: { lt: id } },
        ],
      };
}

function orderFor(
  sort: DocumentSort,
): Prisma.DocumentOrderByWithRelationInput[] {
  return sort === 'updated'
    ? [{ updatedAt: 'desc' }, { id: 'desc' }]
    : [{ createdAt: 'desc' }, { id: 'desc' }];
}

/**
 * Documents are the first tenant-owned resource users create in bulk, so this is
 * where CLAUDE.md's non-negotiable rule gets its real workout: **every method
 * takes `orgId` and puts it in the WHERE clause**, rather than fetching by
 * primary key and comparing afterwards.
 *
 * That distinction is not stylistic. `findUnique({ where: { id } })` followed by
 * `if (doc.orgId !== orgId) throw` leaks existence through timing and through
 * whichever branch someone forgets to write; scoping in the query means a
 * document belonging to another organization is simply not found, and the 404 is
 * indistinguishable from one for an id that never existed.
 *
 * `orgId` itself is never taken from the request body or a query parameter — it
 * arrives already verified against the caller's memberships by
 * `OrgMembershipGuard` (see D-44), via `@CurrentOrg()`.
 */
@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddingQueue: EmbeddingQueueService,
  ) {}

  async create(orgId: string, createdById: string, dto: CreateDocumentDto) {
    await this.assertUnderQuota(orgId);

    const document = await this.prisma.document.create({
      data: {
        orgId,
        createdById,
        title: dto.title,
        content: dto.content,
        contentHash: hashContent(dto.content),
        // `updatedById` stays null: nobody has edited this yet, and seeding it
        // with the author would make "last edited by" meaningless (D-57).
        //
        // embeddingStatus defaults to PENDING and embeddedContentHash stays null:
        // a brand-new document has no chunks, and saying otherwise would make it
        // invisible to search forever once M3 starts trusting these columns.
      },
      select: DETAIL_SELECT,
    });

    // Enqueued after the write has committed, never inside a transaction with it.
    // A job queued from inside an open transaction can be picked up by a worker
    // before the row is visible to any other connection, and the worker then finds
    // nothing — a "document not found" that depends entirely on timing.
    await this.embeddingQueue.enqueue(document.id, orgId);

    return document;
  }

  /**
   * Keyset pagination over `(<sort column> DESC, id DESC)`.
   *
   * The predicate is the lexicographic "strictly before this point" comparison
   * written out as an OR, because Prisma has no row-value syntax: either the
   * timestamp is older, or it ties and the id breaks the tie. The tiebreaker is
   * not optional — neither timestamp is unique, and two documents written in the
   * same millisecond would otherwise straddle a page boundary and get dropped or
   * repeated.
   *
   * One row beyond the page is fetched to decide whether a next page exists,
   * which is why the client must follow `nextCursor` rather than infer more pages
   * from a full page.
   *
   * `q` filters on title with a case-insensitive `contains`, which is a sequential
   * scan of whatever the `orgId` index narrowed to. That is deliberate and bounded
   * rather than accidental: a knowledge base's per-tenant document count is small,
   * and the real answer to searching *content* is M4's vector search, not a wider
   * `LIKE`.
   */
  async list(orgId: string, query: ListDocumentsQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const sort = query.sort ?? DEFAULT_DOCUMENT_SORT;
    // Decoding with the *requested* sort is what rejects a cursor minted under
    // the other ordering, instead of walking it and silently skipping rows.
    const cursor = query.cursor ? decodeCursor(query.cursor, sort) : null;

    const rows = await this.prisma.document.findMany({
      where: {
        orgId,
        // Escaped, because `contains` interpolates the term into a LIKE pattern
        // without escaping it — `q=%` otherwise matched every document in the
        // org, and a literal `%` or `_` in a real search matched the wrong rows.
        ...(query.q
          ? {
              title: { contains: escapeLikeTerm(query.q), mode: 'insensitive' },
            }
          : {}),
        ...(cursor ? keysetPredicate(cursor) : {}),
      },
      select: SUMMARY_SELECT,
      orderBy: orderFor(sort),
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    const last = data.at(-1);

    return {
      data,
      nextCursor:
        hasMore && last
          ? encodeCursor({
              sort,
              sortValue: sort === 'updated' ? last.updatedAt : last.createdAt,
              id: last.id,
            })
          : null,
    };
  }

  async findOne(orgId: string, documentId: string) {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: DETAIL_SELECT,
    });
    if (!document) {
      throw new NotFoundException('Document not found');
    }
    return document;
  }

  /**
   * Compare-and-swap on `version` — the same shape `RefreshTokenService` uses to
   * settle concurrent rotations, and for the same reason: read-then-write is not
   * atomic, so the check has to happen *inside* the UPDATE's WHERE clause.
   *
   * Two people editing from the same starting version produce one 200 and one
   * 409, instead of both succeeding and the later write silently discarding the
   * earlier one's paragraphs.
   */
  async update(
    orgId: string,
    actorUserId: string,
    actorRole: Role,
    documentId: string,
    dto: UpdateDocumentDto,
  ) {
    const existing = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: { id: true, createdById: true, contentHash: true },
    });
    if (!existing) {
      throw new NotFoundException('Document not found');
    }

    assertCanMutateDocument(actorUserId, actorRole, existing.createdById);

    // A PATCH that omits `content`, or resends exactly what is already stored,
    // must not invalidate embeddings — re-embedding an unchanged document is a
    // wasted Gemini call and needless search downtime while it reindexes. The
    // hash is what makes "unchanged" a fact rather than a guess about intent.
    const nextContentHash =
      dto.content === undefined ? null : hashContent(dto.content);
    const contentChanged =
      nextContentHash !== null && nextContentHash !== existing.contentHash;

    const result = await this.prisma.document.updateMany({
      where: { id: documentId, orgId, version: dto.version },
      data: {
        ...(dto.title === undefined ? {} : { title: dto.title }),
        ...(contentChanged
          ? {
              content: dto.content,
              contentHash: nextContentHash,
              // Back to PENDING so M3's worker picks it up. `embeddedContentHash`
              // is deliberately left alone: it records what was actually embedded,
              // and keeping it is what makes `contentHash != embeddedContentHash`
              // mean "stale" rather than merely "not currently indexed".
              embeddingStatus: EmbeddingStatus.PENDING,
            }
          : {}),
        // Set on every accepted PATCH, including a title-only one: "who last
        // touched this" is a fact about the document regardless of which field
        // moved. A request that the CAS rejects never reaches here.
        updatedById: actorUserId,
        version: { increment: 1 },
      },
    });

    if (result.count === 0) {
      // The CAS failed. Distinguish the two causes rather than guessing: the row
      // may also have been deleted between the read above and this write.
      const current = await this.prisma.document.findFirst({
        where: { id: documentId, orgId },
        select: { id: true, version: true, updatedAt: true },
      });
      if (!current) {
        throw new NotFoundException('Document not found');
      }
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'This document has been modified since you loaded it — reload and reapply your changes',
        // Handed back so the client can show *what* it is now and offer to retry
        // against it, rather than spending another round trip discovering that a
        // 409 it already received means "GET me again".
        details: {
          currentVersion: current.version,
          updatedAt: current.updatedAt,
        },
      });
    }

    // Only a real content change is re-embedded. A title-only edit, or a PATCH
    // resending byte-identical content, leaves the vectors valid — re-embedding
    // them would spend quota to produce the same rows and blank the document out
    // of search while it reindexed.
    if (contentChanged) {
      await this.embeddingQueue.enqueue(documentId, orgId);
    }

    return this.findOne(orgId, documentId);
  }

  async remove(
    orgId: string,
    actorUserId: string,
    actorRole: Role,
    documentId: string,
  ) {
    const existing = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: { id: true, createdById: true },
    });
    if (!existing) {
      throw new NotFoundException('Document not found');
    }

    assertCanMutateDocument(actorUserId, actorRole, existing.createdById);

    // Scoped delete rather than `delete({ where: { id } })`: the fetch above
    // already proved the tenant, but this keeps the guarantee in the statement
    // that actually mutates, where a later refactor cannot drop it.
    //
    // Hard delete, no `deletedAt`. A soft-delete column would mean every read
    // needs `deletedAt: null` *in addition to* `orgId` — doubling the number of
    // filters that can be forgotten, against the one rule this project won't
    // compromise on. Chunks go with it via ON DELETE CASCADE.
    const result = await this.prisma.document.deleteMany({
      where: { id: documentId, orgId },
    });

    // Zero rows means someone else deleted it between the read above and here.
    // Reported as 404 rather than silently returning 204, for consistency with
    // `update`, which goes to real trouble to distinguish a vanished row from a
    // version conflict. A delete that reports success without deleting anything
    // is the kind of small lie that costs an afternoon later.
    if (result.count === 0) {
      throw new NotFoundException('Document not found');
    }
  }

  /**
   * How a document was split for embedding.
   *
   * Readable by any member, unlike the write paths: it is a read of content they
   * can already fetch in full, rearranged. Refusing it to non-authors would
   * withhold an *explanation* of results the same person is allowed to see, which
   * protects nothing.
   *
   * The document is looked up first, scoped by `orgId`, and the chunk query is
   * scoped again. Querying chunks by `documentId` alone would have answered for
   * another tenant's document — the composite foreign key guarantees a chunk's
   * `orgId` matches its parent, which makes the second filter redundant against
   * the data and not against a mistake in this method.
   */
  async listChunks(orgId: string, documentId: string) {
    const document = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: {
        id: true,
        embeddingStatus: true,
        contentHash: true,
        embeddedContentHash: true,
      },
    });
    if (!document) {
      throw new NotFoundException('Document not found');
    }

    const chunks = await this.prisma.chunk.findMany({
      where: { documentId, orgId },
      // No `embedding`: it is 768 floats a client cannot use, and similarity
      // search belongs next to the index rather than in a browser.
      select: {
        id: true,
        chunkIndex: true,
        content: true,
        tokenCount: true,
        createdAt: true,
      },
      orderBy: { chunkIndex: 'asc' },
    });

    return {
      documentId: document.id,
      embeddingStatus: document.embeddingStatus,
      // D-52's definition, surfaced: two facts compared, not a flag.
      stale: document.contentHash !== document.embeddedContentHash,
      chunkCount: chunks.length,
      totalTokens: chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0),
      data: chunks,
    };
  }

  /**
   * Queue a document to be embedded again.
   *
   * Exists because `FAILED` is otherwise a dead end: the job's retries are spent,
   * the reconciler deliberately will not pick it up, and without this the only way
   * back is to edit the document — which means changing content you did not want
   * to change in order to fix indexing.
   *
   * **Permission is `assertCanMutateDocument`, the same predicate as editing**, and
   * not an ADMIN/OWNER role check. Re-embedding is a consequence of writing, and a
   * MEMBER who may create and edit a document but may not retry the indexing their
   * own edit triggered would be a strange place to draw a line.
   *
   * The PROCESSING guard is a compare-and-swap rather than a read-then-check, so
   * two clicks a millisecond apart cannot both pass. Note the guard is only
   * meaningful because the reconciler releases documents stranded in PROCESSING —
   * without it, a worker that died would make this endpoint refuse forever, exactly
   * when it is the thing someone needs.
   */
  async requestReembed(
    orgId: string,
    actorUserId: string,
    actorRole: Role,
    documentId: string,
  ) {
    const existing = await this.prisma.document.findFirst({
      where: { id: documentId, orgId },
      select: { id: true, createdById: true },
    });
    if (!existing) {
      throw new NotFoundException('Document not found');
    }

    assertCanMutateDocument(actorUserId, actorRole, existing.createdById);

    const claimed = await this.prisma.document.updateMany({
      where: {
        id: documentId,
        orgId,
        embeddingStatus: { not: EmbeddingStatus.PROCESSING },
      },
      // Deliberately not touching `embeddedContentHash`. It records what was last
      // successfully embedded, and clearing it would discard the one fact that
      // makes staleness detectable if this attempt also fails.
      data: { embeddingStatus: EmbeddingStatus.PENDING },
    });

    if (claimed.count === 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message:
          'This document is currently being embedded — wait for it to finish before retrying',
      });
    }

    await this.embeddingQueue.enqueue(documentId, orgId);

    return {
      documentId,
      embeddingStatus: EmbeddingStatus.PENDING,
    };
  }

  /**
   * Refuses a create once the organization is at its ceiling (D-56).
   *
   * A plain count-then-insert, not a serializable transaction. Two creates racing
   * at the boundary can both pass and leave the org one over — which is the right
   * trade here: this is a cost ceiling on background embedding work, not an
   * invariant anything reads back, and paying for transaction escalation on every
   * single document write to make the limit exact would cost more than the
   * overshoot it prevents. Contrast `assertNotLastOwner`, where being off by one
   * means an organization nobody can administer.
   */
  private async assertUnderQuota(orgId: string): Promise<void> {
    const count = await this.prisma.document.count({ where: { orgId } });
    if (count < MAX_DOCUMENTS_PER_ORG) {
      return;
    }

    // `HttpException` with an explicit body rather than a named subclass: Nest
    // ships no `PaymentRequiredException`, and the string form of the constructor
    // would put "HttpException" in the `error` field where the envelope promises
    // status text.
    throw new HttpException(
      {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        error: 'Payment Required',
        message: `This organization has reached its limit of ${MAX_DOCUMENTS_PER_ORG} documents. Delete some to add more.`,
        details: { limit: MAX_DOCUMENTS_PER_ORG },
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}
