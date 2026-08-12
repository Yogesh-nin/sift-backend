import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingStatus, Role } from '../generated/prisma/enums';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import { assertCanMutateDocument } from './document-permissions';
import { decodeCursor, encodeCursor } from './document-cursor';
import { hashContent } from './content-hash';
import { DEFAULT_PAGE_SIZE } from './documents.constants';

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
  createdBy: { select: { id: true, name: true, email: true } },
} as const;

/** The list endpoint's projection is the summary *without* `content` — see DocumentSummaryDto. */
const DETAIL_SELECT = { ...SUMMARY_SELECT, content: true } as const;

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
  constructor(private readonly prisma: PrismaService) {}

  async create(orgId: string, createdById: string, dto: CreateDocumentDto) {
    return this.prisma.document.create({
      data: {
        orgId,
        createdById,
        title: dto.title,
        content: dto.content,
        contentHash: hashContent(dto.content),
        // embeddingStatus defaults to PENDING and embeddedContentHash stays null:
        // a brand-new document has no chunks, and saying otherwise would make it
        // invisible to search forever once M3 starts trusting these columns.
      },
      select: DETAIL_SELECT,
    });
  }

  /**
   * Keyset pagination over `(createdAt DESC, id DESC)`.
   *
   * The predicate is the lexicographic "strictly before this point" comparison
   * written out as an OR, because Prisma has no row-value syntax: either the
   * timestamp is older, or it ties and the id breaks the tie. The tiebreaker is
   * not optional — `createdAt` is not unique, and two documents created in the
   * same millisecond would otherwise straddle a page boundary and get dropped or
   * repeated.
   *
   * One row beyond the page is fetched to decide whether a next page exists,
   * which is why the client must follow `nextCursor` rather than infer more pages
   * from a full page.
   */
  async list(orgId: string, query: ListDocumentsQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;

    const rows = await this.prisma.document.findMany({
      where: {
        orgId,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      select: SUMMARY_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    const last = data.at(-1);

    return {
      data,
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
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
        version: { increment: 1 },
      },
    });

    if (result.count === 0) {
      // The CAS failed. Distinguish the two causes rather than guessing: the row
      // may also have been deleted between the read above and this write.
      const stillExists = await this.prisma.document.findFirst({
        where: { id: documentId, orgId },
        select: { id: true },
      });
      if (!stillExists) {
        throw new NotFoundException('Document not found');
      }
      throw new ConflictException(
        'This document has been modified since you loaded it — reload and reapply your changes',
      );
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
    await this.prisma.document.deleteMany({ where: { id: documentId, orgId } });
  }
}
