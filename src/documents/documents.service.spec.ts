import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { DocumentsService } from './documents.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingStatus, Role } from '../generated/prisma/enums';
import { hashContent } from './content-hash';
import { encodeCursor } from './document-cursor';
import { MAX_DOCUMENTS_PER_ORG } from './documents.constants';
import { EmbeddingQueueService } from '../embeddings/embedding-queue.service';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const AUTHOR = 'user-author';
const OTHER_USER = 'user-other';
const DOC = 'doc-1';

describe('DocumentsService', () => {
  let service: DocumentsService;
  let embeddingQueue: { enqueue: jest.Mock };
  let prisma: {
    document: {
      create: jest.Mock;
      count: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      updateMany: jest.Mock;
      deleteMany: jest.Mock;
    };
    chunk: { findMany: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      document: {
        create: jest.fn(),
        // Every create checks the org's quota first, so this needs a default that
        // is under the ceiling or every create test fails on the wrong assertion.
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      chunk: { findMany: jest.fn().mockResolvedValue([]) },
    };
    embeddingQueue = { enqueue: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DocumentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingQueueService, useValue: embeddingQueue },
      ],
    }).compile();

    service = module.get<DocumentsService>(DocumentsService);
  });

  describe('create', () => {
    it('stores the org from the argument and hashes the content', async () => {
      prisma.document.create.mockResolvedValue({ id: DOC });

      await service.create(ORG, AUTHOR, {
        title: 'Onboarding',
        content: 'hello',
      });

      expect(prisma.document.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orgId: ORG,
            createdById: AUTHOR,
            contentHash: hashContent('hello'),
          }),
        }),
      );
    });

    it('never selects the author password hash', async () => {
      prisma.document.create.mockResolvedValue({ id: DOC });

      await service.create(ORG, AUTHOR, { title: 't', content: 'c' });

      // D-08: an `include: { createdBy: true }` here would put passwordHash on
      // the wire. Assert the projection is explicit rather than trusting review.
      const args = prisma.document.create.mock.calls[0][0];
      expect(args.include).toBeUndefined();
      expect(args.select.createdBy.select).toEqual({
        id: true,
        name: true,
        email: true,
      });
    });

    it('leaves a new document unembedded rather than claiming it is indexed', async () => {
      prisma.document.create.mockResolvedValue({ id: DOC });

      await service.create(ORG, AUTHOR, { title: 't', content: 'c' });

      // Setting embeddedContentHash here would make the document permanently and
      // invisibly stale — it would equal contentHash, so nothing would ever
      // enqueue it.
      const { data } = prisma.document.create.mock.calls[0][0];
      expect(data.embeddedContentHash).toBeUndefined();
      expect(data.embeddingStatus).toBeUndefined();
    });

    it('leaves updatedById null on a document nobody has edited', async () => {
      prisma.document.create.mockResolvedValue({ id: DOC });

      await service.create(ORG, AUTHOR, { title: 't', content: 'c' });

      // Seeding this with the author would make "last edited by" a restatement of
      // "created by", and there would be no way to tell an unedited document from
      // one the author edited afterwards.
      const { data } = prisma.document.create.mock.calls[0][0];
      expect(data.updatedById).toBeUndefined();
    });

    describe('quota', () => {
      it('refuses a create once the org is at its ceiling', async () => {
        prisma.document.count.mockResolvedValue(MAX_DOCUMENTS_PER_ORG);

        await expect(
          service.create(ORG, AUTHOR, { title: 't', content: 'c' }),
        ).rejects.toThrow(HttpException);
        expect(prisma.document.create).not.toHaveBeenCalled();
      });

      it('answers 402, never 403', async () => {
        // 403 on an org-scoped route means "not a member", which clients act on by
        // redirecting to the org picker. Answering a quota with it would eject a
        // legitimate member and blame membership for a billing limit.
        prisma.document.count.mockResolvedValue(MAX_DOCUMENTS_PER_ORG);

        await expect(
          service.create(ORG, AUTHOR, { title: 't', content: 'c' }),
        ).rejects.toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED });
      });

      it('counts only this org, not every document in the database', async () => {
        prisma.document.create.mockResolvedValue({ id: DOC });

        await service.create(ORG, AUTHOR, { title: 't', content: 'c' });

        expect(prisma.document.count).toHaveBeenCalledWith({
          where: { orgId: ORG },
        });
      });

      it('allows the create that lands exactly on the last slot', async () => {
        prisma.document.count.mockResolvedValue(MAX_DOCUMENTS_PER_ORG - 1);
        prisma.document.create.mockResolvedValue({ id: DOC });

        await expect(
          service.create(ORG, AUTHOR, { title: 't', content: 'c' }),
        ).resolves.toBeDefined();
      });
    });
  });

  describe('list', () => {
    const row = (id: string, createdAt: Date, updatedAt = createdAt) => ({
      id,
      title: id,
      version: 1,
      embeddingStatus: EmbeddingStatus.PENDING,
      createdAt,
      updatedAt,
      createdBy: { id: AUTHOR, name: null, email: 'a@example.com' },
      updatedBy: null,
    });

    it('scopes to the org in the WHERE clause', async () => {
      prisma.document.findMany.mockResolvedValue([]);

      await service.list(ORG, {});

      expect(prisma.document.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ orgId: ORG }),
        }),
      );
    });

    it('omits content from the projection', async () => {
      prisma.document.findMany.mockResolvedValue([]);

      await service.list(ORG, {});

      // A page of 100 documents at the maximum length would otherwise be ~10MB.
      const args = prisma.document.findMany.mock.calls[0][0];
      expect(args.select.content).toBeUndefined();
      expect(args.select.title).toBe(true);
    });

    it('fetches one row beyond the page to detect a next page', async () => {
      prisma.document.findMany.mockResolvedValue([]);

      await service.list(ORG, { limit: 5 });

      expect(prisma.document.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 6 }),
      );
    });

    it('returns exactly `limit` rows and a cursor when more exist', async () => {
      const base = new Date('2026-08-12T10:00:00.000Z');
      prisma.document.findMany.mockResolvedValue([
        row('d1', base),
        row('d2', base),
        row('d3', base), // the probe row
      ]);

      const page = await service.list(ORG, { limit: 2 });

      expect(page.data.map((d) => d.id)).toEqual(['d1', 'd2']);
      // The cursor names the last *returned* row, not the probe.
      expect(page.nextCursor).toBe(
        encodeCursor({ sort: 'created', sortValue: base, id: 'd2' }),
      );
    });

    it('returns a null cursor on the last page', async () => {
      prisma.document.findMany.mockResolvedValue([
        row('d1', new Date('2026-08-12T10:00:00.000Z')),
      ]);

      const page = await service.list(ORG, { limit: 2 });

      expect(page.data).toHaveLength(1);
      expect(page.nextCursor).toBeNull();
    });

    it('returns a null cursor when a page is exactly full', async () => {
      // The probe row is what distinguishes "full page, no more" from "full page,
      // more to come" — without it a client would fetch one empty page forever.
      prisma.document.findMany.mockResolvedValue([
        row('d1', new Date('2026-08-12T10:00:00.000Z')),
        row('d2', new Date('2026-08-12T09:00:00.000Z')),
      ]);

      const page = await service.list(ORG, { limit: 2 });

      expect(page.data).toHaveLength(2);
      expect(page.nextCursor).toBeNull();
    });

    it('translates a cursor into a tie-broken keyset predicate', async () => {
      const createdAt = new Date('2026-08-12T10:00:00.000Z');
      prisma.document.findMany.mockResolvedValue([]);

      await service.list(ORG, {
        cursor: encodeCursor({
          sort: 'created',
          sortValue: createdAt,
          id: 'd2',
        }),
      });

      expect(prisma.document.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            orgId: ORG,
            OR: [
              { createdAt: { lt: createdAt } },
              { createdAt, id: { lt: 'd2' } },
            ],
          },
        }),
      );
    });

    it('keeps the org filter alongside the cursor predicate', async () => {
      // Regression guard: a cursor spread that replaced `where` instead of
      // extending it would page across every tenant at once.
      prisma.document.findMany.mockResolvedValue([]);

      await service.list(ORG, {
        cursor: encodeCursor({
          sort: 'created',
          sortValue: new Date(),
          id: 'd2',
        }),
      });

      const { where } = prisma.document.findMany.mock.calls[0][0];
      expect(where.orgId).toBe(ORG);
    });

    describe('title search', () => {
      it('filters case-insensitively on title only', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, { q: 'onboarding' });

        const { where } = prisma.document.findMany.mock.calls[0][0];
        expect(where.title).toEqual({
          contains: 'onboarding',
          mode: 'insensitive',
        });
        // Content is not searched here — that is M4's job, and a `contains` over
        // 100kB bodies would be a very different performance story.
        expect(where.content).toBeUndefined();
      });

      it('keeps the org filter while searching', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, { q: 'anything' });

        expect(prisma.document.findMany.mock.calls[0][0].where.orgId).toBe(ORG);
      });

      it('applies no title filter when q is absent', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, {});

        expect(
          prisma.document.findMany.mock.calls[0][0].where.title,
        ).toBeUndefined();
      });
    });

    describe('sort order', () => {
      it('walks createdAt by default', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, {});

        expect(prisma.document.findMany.mock.calls[0][0].orderBy).toEqual([
          { createdAt: 'desc' },
          { id: 'desc' },
        ]);
      });

      it('walks updatedAt when asked, keeping the id tiebreaker', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, { sort: 'updated' });

        // The tiebreaker is not decoration: without it two documents saved in the
        // same millisecond straddle a page boundary.
        expect(prisma.document.findMany.mock.calls[0][0].orderBy).toEqual([
          { updatedAt: 'desc' },
          { id: 'desc' },
        ]);
      });

      it('builds the keyset predicate over the column it is sorting by', async () => {
        const updatedAt = new Date('2026-08-12T10:00:00.000Z');
        prisma.document.findMany.mockResolvedValue([]);

        await service.list(ORG, {
          sort: 'updated',
          cursor: encodeCursor({
            sort: 'updated',
            sortValue: updatedAt,
            id: 'd2',
          }),
        });

        const { where } = prisma.document.findMany.mock.calls[0][0];
        expect(where.OR).toEqual([
          { updatedAt: { lt: updatedAt } },
          { updatedAt, id: { lt: 'd2' } },
        ]);
      });

      it('mints a cursor from the sort column, not always createdAt', async () => {
        const createdAt = new Date('2026-08-12T09:00:00.000Z');
        const updatedAt = new Date('2026-08-12T11:00:00.000Z');
        prisma.document.findMany.mockResolvedValue([
          row('d1', createdAt, updatedAt),
          row('d2', createdAt, updatedAt), // probe
        ]);

        const page = await service.list(ORG, { limit: 1, sort: 'updated' });

        // Encoding createdAt here would hand the client a position that does not
        // exist in the ordering it is walking.
        expect(page.nextCursor).toBe(
          encodeCursor({ sort: 'updated', sortValue: updatedAt, id: 'd1' }),
        );
      });

      it('rejects a cursor minted under the other ordering', async () => {
        prisma.document.findMany.mockResolvedValue([]);

        await expect(
          service.list(ORG, {
            sort: 'updated',
            cursor: encodeCursor({
              sort: 'created',
              sortValue: new Date(),
              id: 'd2',
            }),
          }),
        ).rejects.toThrow(BadRequestException);
        expect(prisma.document.findMany).not.toHaveBeenCalled();
      });
    });
  });

  describe('findOne', () => {
    it('scopes by org in the query rather than checking afterwards', async () => {
      prisma.document.findFirst.mockResolvedValue({ id: DOC });

      await service.findOne(ORG, DOC);

      expect(prisma.document.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: DOC, orgId: ORG } }),
      );
    });

    it("reports another org's document as not found", async () => {
      // Cross-org isolation. The query returns nothing because orgId is in the
      // WHERE clause, so 404 is indistinguishable from an id that never existed —
      // no 403, which would confirm the document is real.
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(service.findOne(OTHER_ORG, DOC)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  /**
   * What gets queued is what gets paid for. Every content change costs a Gemini
   * call, so the rule that a title-only edit does not re-embed is a cost control,
   * not a micro-optimisation — and it is invisible unless asserted, because a
   * needless re-embed produces a correct result too.
   */
  describe('embedding enqueue', () => {
    const existing = {
      id: DOC,
      createdById: AUTHOR,
      contentHash: hashContent('original'),
    };

    const succeedingUpdate = () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC });
      prisma.document.updateMany.mockResolvedValue({ count: 1 });
    };

    it('queues a newly created document', async () => {
      prisma.document.create.mockResolvedValue({ id: DOC });

      await service.create(ORG, AUTHOR, { title: 't', content: 'hello' });

      expect(embeddingQueue.enqueue).toHaveBeenCalledWith(DOC, ORG);
    });

    it('queues an edit that changes the content', async () => {
      succeedingUpdate();

      await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
        version: 1,
        content: 'genuinely different',
      });

      expect(embeddingQueue.enqueue).toHaveBeenCalledWith(DOC, ORG);
    });

    it('does not queue a title-only edit', async () => {
      succeedingUpdate();

      await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
        version: 1,
        title: 'Renamed',
      });

      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    it('does not queue a PATCH that resends byte-identical content', async () => {
      succeedingUpdate();

      await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
        version: 1,
        content: 'original',
      });

      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    /**
     * A rejected write must not schedule work. Queueing on a 409 would let a client
     * retrying a stale version repeatedly buy embedding runs for a document it
     * never managed to change.
     */
    it('does not queue when the version compare-and-swap fails', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC, version: 9, updatedAt: new Date() });
      prisma.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
          version: 1,
          content: 'new content',
        }),
      ).rejects.toThrow(ConflictException);

      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    it('does not queue when the quota rejects the create', async () => {
      prisma.document.count.mockResolvedValue(MAX_DOCUMENTS_PER_ORG);

      await expect(
        service.create(ORG, AUTHOR, { title: 't', content: 'c' }),
      ).rejects.toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED });

      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });
  });

  describe('listChunks', () => {
    it("reports another org's document as not found, and never queries chunks", async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(service.listChunks(OTHER_ORG, DOC)).rejects.toThrow(
        NotFoundException,
      );
      // The 404 has to come before the chunk read. Querying chunks by documentId
      // alone would answer for a document in another tenant.
      expect(prisma.chunk.findMany).not.toHaveBeenCalled();
    });

    it('scopes the chunk query by org as well as document', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        embeddingStatus: EmbeddingStatus.READY,
        contentHash: 'h',
        embeddedContentHash: 'h',
      });

      await service.listChunks(ORG, DOC);

      expect(prisma.chunk.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { documentId: DOC, orgId: ORG },
          orderBy: { chunkIndex: 'asc' },
        }),
      );
    });

    it('never selects the embedding vector', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        embeddingStatus: EmbeddingStatus.READY,
        contentHash: 'h',
        embeddedContentHash: 'h',
      });

      await service.listChunks(ORG, DOC);

      const select = prisma.chunk.findMany.mock.calls[0][0].select as Record<
        string,
        unknown
      >;
      expect(select).not.toHaveProperty('embedding');
      expect(Object.keys(select).sort()).toEqual([
        'chunkIndex',
        'content',
        'createdAt',
        'id',
        'tokenCount',
      ]);
    });

    it('reports staleness by comparing the two hashes', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        embeddingStatus: EmbeddingStatus.PENDING,
        contentHash: 'new-hash',
        embeddedContentHash: 'old-hash',
      });
      prisma.chunk.findMany.mockResolvedValue([
        {
          id: 'c0',
          chunkIndex: 0,
          content: 'a',
          tokenCount: 10,
          createdAt: new Date(),
        },
        {
          id: 'c1',
          chunkIndex: 1,
          content: 'b',
          tokenCount: 15,
          createdAt: new Date(),
        },
      ]);

      const result = await service.listChunks(ORG, DOC);

      expect(result.stale).toBe(true);
      expect(result.chunkCount).toBe(2);
      expect(result.totalTokens).toBe(25);
    });

    it('is not stale when both hashes agree', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        embeddingStatus: EmbeddingStatus.READY,
        contentHash: 'same',
        embeddedContentHash: 'same',
      });

      expect((await service.listChunks(ORG, DOC)).stale).toBe(false);
    });

    /**
     * A never-embedded document has `embeddedContentHash: null`, which must read
     * as stale rather than as "matches nothing, so fine".
     */
    it('treats a never-embedded document as stale', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        embeddingStatus: EmbeddingStatus.PENDING,
        contentHash: 'h',
        embeddedContentHash: null,
      });

      expect((await service.listChunks(ORG, DOC)).stale).toBe(true);
    });
  });

  describe('requestReembed', () => {
    const existing = { id: DOC, createdById: AUTHOR };

    it("reports another org's document as not found", async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(
        service.requestReembed(OTHER_ORG, AUTHOR, Role.OWNER, DOC),
      ).rejects.toThrow(NotFoundException);
      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    /**
     * The same predicate as editing, not a role check — re-embedding is a
     * consequence of writing, so whoever may edit may retry the indexing.
     */
    it('rejects a MEMBER re-embedding a document they did not write', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);

      await expect(
        service.requestReembed(ORG, OTHER_USER, Role.MEMBER, DOC),
      ).rejects.toThrow(ForbiddenException);
      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    it('allows the author, who is only a MEMBER', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.requestReembed(ORG, AUTHOR, Role.MEMBER, DOC),
      ).resolves.toMatchObject({ embeddingStatus: EmbeddingStatus.PENDING });
      expect(embeddingQueue.enqueue).toHaveBeenCalledWith(DOC, ORG);
    });

    it('allows an ADMIN who did not write it', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.requestReembed(ORG, OTHER_USER, Role.ADMIN, DOC),
      ).resolves.toBeDefined();
    });

    /**
     * The PROCESSING guard lives in the UPDATE's WHERE clause, not in a read
     * beforehand — two clicks a millisecond apart must not both pass.
     */
    it('guards against double-processing inside the write, not before it', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await service.requestReembed(ORG, AUTHOR, Role.MEMBER, DOC);

      expect(prisma.document.updateMany).toHaveBeenCalledWith({
        where: {
          id: DOC,
          orgId: ORG,
          embeddingStatus: { not: EmbeddingStatus.PROCESSING },
        },
        data: { embeddingStatus: EmbeddingStatus.PENDING },
      });
    });

    it('answers 409 when the document is already being embedded', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);
      prisma.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.requestReembed(ORG, AUTHOR, Role.MEMBER, DOC),
      ).rejects.toThrow(ConflictException);
      expect(embeddingQueue.enqueue).not.toHaveBeenCalled();
    });

    /**
     * `embeddedContentHash` records what was last successfully embedded. Clearing
     * it here would destroy the only fact that keeps staleness detectable if this
     * attempt fails too.
     */
    it('does not clear embeddedContentHash', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await service.requestReembed(ORG, AUTHOR, Role.MEMBER, DOC);

      const data = prisma.document.updateMany.mock.calls[0][0].data as Record<
        string,
        unknown
      >;
      expect(data).not.toHaveProperty('embeddedContentHash');
    });
  });

  describe('update', () => {
    const existing = {
      id: DOC,
      createdById: AUTHOR,
      contentHash: hashContent('original'),
    };

    it("reports another org's document as not found, before any permission check", async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(
        service.update(OTHER_ORG, AUTHOR, Role.OWNER, DOC, { version: 1 }),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.document.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a MEMBER editing a document they did not write', async () => {
      prisma.document.findFirst.mockResolvedValue(existing);

      await expect(
        service.update(ORG, OTHER_USER, Role.MEMBER, DOC, { version: 1 }),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.document.updateMany).not.toHaveBeenCalled();
    });

    it('allows an ADMIN to edit a document someone else wrote', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC });
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.update(ORG, OTHER_USER, Role.ADMIN, DOC, { version: 1 }),
      ).resolves.toBeDefined();
    });

    it('compare-and-swaps on version inside the WHERE clause', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC });
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
        version: 4,
        title: 'New title',
      });

      // The version must be part of the UPDATE's predicate, not compared in
      // application code — read-then-write is not atomic.
      expect(prisma.document.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: DOC, orgId: ORG, version: 4 },
        }),
      );
      const { data } = prisma.document.updateMany.mock.calls[0][0];
      expect(data.version).toEqual({ increment: 1 });
    });

    it('returns 409 when the version no longer matches', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        // The re-check after the failed CAS: the row is still there, so this is a
        // conflict rather than a deletion.
        .mockResolvedValue({ id: DOC, version: 7 });
      prisma.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.update(ORG, AUTHOR, Role.MEMBER, DOC, { version: 1 }),
      ).rejects.toThrow(ConflictException);
    });

    it('tells the loser of the CAS what the version actually is now', async () => {
      // Without this the client's only move on a 409 is another GET, and it still
      // could not tell the user *what* changed underneath them.
      const updatedAt = new Date('2026-08-12T12:00:00.000Z');
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC, version: 7, updatedAt });
      prisma.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.update(ORG, AUTHOR, Role.MEMBER, DOC, { version: 1 }),
      ).rejects.toMatchObject({
        response: { details: { currentVersion: 7, updatedAt } },
      });
    });

    it('records who saved the edit', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC });
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await service.update(ORG, OTHER_USER, Role.ADMIN, DOC, {
        version: 1,
        title: 'Moderated',
      });

      const { data } = prisma.document.updateMany.mock.calls[0][0];
      expect(data.updatedById).toBe(OTHER_USER);
    });

    it('records the editor on a title-only edit too', async () => {
      // "Who last touched this" is a fact about the document regardless of which
      // field moved — tying it to content changes only would leave a rename
      // attributed to whoever last edited the body.
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue({ id: DOC });
      prisma.document.updateMany.mockResolvedValue({ count: 1 });

      await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
        version: 1,
        title: 'Renamed',
      });

      expect(prisma.document.updateMany.mock.calls[0][0].data.updatedById).toBe(
        AUTHOR,
      );
    });

    it('returns 404, not 409, when the row was deleted mid-update', async () => {
      prisma.document.findFirst
        .mockResolvedValueOnce(existing)
        .mockResolvedValue(null);
      prisma.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.update(ORG, AUTHOR, Role.MEMBER, DOC, { version: 1 }),
      ).rejects.toThrow(NotFoundException);
    });

    describe('embedding staleness', () => {
      beforeEach(() => {
        prisma.document.findFirst
          .mockResolvedValueOnce(existing)
          .mockResolvedValue({ id: DOC });
        prisma.document.updateMany.mockResolvedValue({ count: 1 });
      });

      it('marks the document PENDING when the content actually changes', async () => {
        await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
          version: 1,
          content: 'rewritten',
        });

        const { data } = prisma.document.updateMany.mock.calls[0][0];
        expect(data.content).toBe('rewritten');
        expect(data.contentHash).toBe(hashContent('rewritten'));
        expect(data.embeddingStatus).toBe(EmbeddingStatus.PENDING);
      });

      it('preserves embeddedContentHash so staleness stays detectable', async () => {
        await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
          version: 1,
          content: 'rewritten',
        });

        // Clearing it would lose the record of what was actually embedded, which
        // is the other half of the `contentHash != embeddedContentHash` test.
        const { data } = prisma.document.updateMany.mock.calls[0][0];
        expect('embeddedContentHash' in data).toBe(false);
      });

      it('does not re-embed on a title-only edit', async () => {
        await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
          version: 1,
          title: 'Renamed',
        });

        const { data } = prisma.document.updateMany.mock.calls[0][0];
        expect(data.title).toBe('Renamed');
        expect(data.embeddingStatus).toBeUndefined();
        expect(data.content).toBeUndefined();
      });

      it('does not re-embed when identical content is resent', async () => {
        // A client that PATCHes the whole document on every keystroke-save would
        // otherwise burn an embedding job each time the user changed nothing.
        await service.update(ORG, AUTHOR, Role.MEMBER, DOC, {
          version: 1,
          content: 'original',
        });

        const { data } = prisma.document.updateMany.mock.calls[0][0];
        expect(data.embeddingStatus).toBeUndefined();
        expect(data.content).toBeUndefined();
      });
    });
  });

  describe('remove', () => {
    it("reports another org's document as not found", async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(
        service.remove(OTHER_ORG, AUTHOR, Role.OWNER, DOC),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.document.deleteMany).not.toHaveBeenCalled();
    });

    it('rejects a MEMBER deleting a document they did not write', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        createdById: AUTHOR,
      });

      await expect(
        service.remove(ORG, OTHER_USER, Role.MEMBER, DOC),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.document.deleteMany).not.toHaveBeenCalled();
    });

    it('keeps the org filter on the statement that actually deletes', async () => {
      prisma.document.findFirst.mockResolvedValue({
        id: DOC,
        createdById: AUTHOR,
      });
      prisma.document.deleteMany.mockResolvedValue({ count: 1 });

      await service.remove(ORG, AUTHOR, Role.MEMBER, DOC);

      // Not `delete({ where: { id } })`: the guarantee belongs in the mutating
      // statement, where a later refactor of the fetch above cannot drop it.
      expect(prisma.document.deleteMany).toHaveBeenCalledWith({
        where: { id: DOC, orgId: ORG },
      });
    });
  });
});
