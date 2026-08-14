import { Test, TestingModule } from '@nestjs/testing';
import { EmbeddingsService } from './embeddings.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingProvider, FakeEmbeddingProvider } from './embedding-provider';
import { EmbeddingStatus } from '../generated/prisma/enums';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const DOC = 'doc-1';
const HASH = 'content-hash-v1';

describe('EmbeddingsService', () => {
  let service: EmbeddingsService;
  let provider: EmbeddingProvider;
  let embedSpy: jest.SpyInstance;

  let tx: {
    document: { updateMany: jest.Mock };
    chunk: { deleteMany: jest.Mock };
    $executeRaw: jest.Mock;
  };
  let prisma: {
    document: { findFirst: jest.Mock; updateMany: jest.Mock };
    chunk: { deleteMany: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    tx = {
      document: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      chunk: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };

    prisma = {
      document: {
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      chunk: { deleteMany: jest.fn() },
      // Runs the callback against the transactional client, which is what lets a
      // test observe the ordering of statements inside the transaction.
      $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)),
    };

    provider = new FakeEmbeddingProvider();
    embedSpy = jest.spyOn(provider, 'embed');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmbeddingsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingProvider, useValue: provider },
      ],
    }).compile();

    service = module.get(EmbeddingsService);
  });

  const readyDocument = (overrides = {}) => ({
    id: DOC,
    content: '# Title\n\nSome content here.',
    contentHash: HASH,
    embeddedContentHash: null,
    embeddingStatus: EmbeddingStatus.PENDING,
    ...overrides,
  });

  describe('tenant scoping', () => {
    /**
     * The worker gets its orgId from a job payload rather than a request guard,
     * which changes nothing about CLAUDE.md's rule: it still belongs in the WHERE.
     */
    it('scopes the initial read by org', async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await service.embedDocument(DOC, OTHER_ORG);

      expect(prisma.document.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: DOC, orgId: OTHER_ORG },
        }),
      );
    });

    it('puts orgId in every write, not just the read', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());

      await service.embedDocument(DOC, ORG);

      expect(prisma.document.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ orgId: ORG }),
        }),
      );
      expect(tx.document.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ orgId: ORG }),
        }),
      );
      expect(tx.chunk.deleteMany).toHaveBeenCalledWith({
        where: { documentId: DOC, orgId: ORG },
      });
    });
  });

  describe('work it should not do', () => {
    /**
     * A deleted document is a completed job, not a failed one — retrying could
     * never succeed, and a queue of permanently failing jobs for rows that no
     * longer exist buries the failures that matter.
     */
    it('reports a deleted document as not-found without embedding', async () => {
      prisma.document.findFirst.mockResolvedValue(null);

      await expect(service.embedDocument(DOC, ORG)).resolves.toEqual({
        status: 'not-found',
      });
      expect(embedSpy).not.toHaveBeenCalled();
    });

    /**
     * The reconciler, a manual re-embed and a duplicate delivery can all arrive
     * for a document that is already current. Re-embedding burns quota to produce
     * identical rows.
     */
    it('skips a document already embedded at this exact hash', async () => {
      prisma.document.findFirst.mockResolvedValue(
        readyDocument({
          embeddedContentHash: HASH,
          embeddingStatus: EmbeddingStatus.READY,
        }),
      );

      await expect(service.embedDocument(DOC, ORG)).resolves.toEqual({
        status: 'already-current',
      });
      expect(embedSpy).not.toHaveBeenCalled();
      expect(prisma.document.updateMany).not.toHaveBeenCalled();
    });

    /**
     * Matching hashes but a non-READY status means a previous attempt wrote the
     * hash and then something went wrong. It must not be treated as current.
     */
    it('does not skip when hashes match but the status is FAILED', async () => {
      prisma.document.findFirst.mockResolvedValue(
        readyDocument({
          embeddedContentHash: HASH,
          embeddingStatus: EmbeddingStatus.FAILED,
        }),
      );

      const result = await service.embedDocument(DOC, ORG);

      expect(result.status).toBe('embedded');
      expect(embedSpy).toHaveBeenCalled();
    });
  });

  describe('the compare-and-swap', () => {
    it('claims the document on its content hash before deleting anything', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());

      await service.embedDocument(DOC, ORG);

      expect(tx.document.updateMany).toHaveBeenCalledWith({
        where: { id: DOC, orgId: ORG, contentHash: HASH },
        data: {
          embeddedContentHash: HASH,
          embeddingStatus: EmbeddingStatus.READY,
        },
      });

      // Ordering is the point: the claim has to happen before the delete, or a
      // superseded job destroys the newer version's chunks and only then finds
      // out it should not have.
      const claimOrder = tx.document.updateMany.mock.invocationCallOrder[0];
      const deleteOrder = tx.chunk.deleteMany.mock.invocationCallOrder[0];
      expect(claimOrder).toBeLessThan(deleteOrder);
    });

    it('discards its work when the content changed mid-flight', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());
      // The CAS matches nothing: someone saved an edit while we were embedding.
      tx.document.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.embedDocument(DOC, ORG)).resolves.toEqual({
        status: 'superseded',
      });

      // Nothing at all is written — most importantly, the newer version's chunks
      // are left alone.
      expect(tx.chunk.deleteMany).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('marks PROCESSING only for the version it is working on', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());

      await service.embedDocument(DOC, ORG);

      expect(prisma.document.updateMany).toHaveBeenCalledWith({
        where: { id: DOC, orgId: ORG, contentHash: HASH },
        data: expect.objectContaining({
          embeddingStatus: EmbeddingStatus.PROCESSING,
          embeddingStartedAt: expect.any(Date),
        }),
      });
    });
  });

  describe('chunking and writing', () => {
    it('embeds chunk text as documents, not as queries', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());

      await service.embedDocument(DOC, ORG);

      expect(embedSpy).toHaveBeenCalledWith(
        expect.any(Array),
        'RETRIEVAL_DOCUMENT',
      );
    });

    it('sends every chunk in one call rather than one call per chunk', async () => {
      prisma.document.findFirst.mockResolvedValue(
        readyDocument({
          content: Array.from(
            { length: 30 },
            (_, i) => `## Section ${i}\n\n${'filler words here. '.repeat(40)}`,
          ).join('\n\n'),
        }),
      );

      const result = await service.embedDocument(DOC, ORG);

      expect(result).toMatchObject({ status: 'embedded' });
      expect(embedSpy).toHaveBeenCalledTimes(1);
      expect((embedSpy.mock.calls[0][0] as string[]).length).toBeGreaterThan(1);
      // One INSERT for the whole document, not a statement per chunk.
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    /**
     * An empty document is legitimately zero chunks. It still has to reach READY
     * with its hash recorded, or it stays PENDING and the reconciler rediscovers
     * it on every single pass, forever.
     */
    it('marks an empty document READY with zero chunks and no embedding call', async () => {
      prisma.document.findFirst.mockResolvedValue(
        readyDocument({ content: '   \n\n  ' }),
      );

      await expect(service.embedDocument(DOC, ORG)).resolves.toEqual({
        status: 'embedded',
        chunks: 0,
      });
      expect(embedSpy).not.toHaveBeenCalled();
      expect(tx.document.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            embeddingStatus: EmbeddingStatus.READY,
          }),
        }),
      );
      // Old chunks still have to go, or an emptied document keeps answering
      // searches from content that is no longer there.
      expect(tx.chunk.deleteMany).toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('replaces rather than appends', async () => {
      prisma.document.findFirst.mockResolvedValue(readyDocument());

      await service.embedDocument(DOC, ORG);

      const deleteOrder = tx.chunk.deleteMany.mock.invocationCallOrder[0];
      const insertOrder = tx.$executeRaw.mock.invocationCallOrder[0];
      expect(deleteOrder).toBeLessThan(insertOrder);
    });
  });

  describe('markFailed', () => {
    /**
     * Guarded on the hash so a job cannot condemn a version it never looked at.
     * If the user saved an edit since this attempt began, that version is PENDING
     * and deserves its own attempt.
     */
    it('only marks the version the attempt was made against', async () => {
      await service.markFailed(DOC, ORG, HASH);

      expect(prisma.document.updateMany).toHaveBeenCalledWith({
        where: { id: DOC, orgId: ORG, contentHash: HASH },
        data: { embeddingStatus: EmbeddingStatus.FAILED },
      });
    });

    /**
     * Chunks from the last good version stay in place and stay searchable —
     * stale results beat no results, and the staleness is still visible because
     * the two hashes continue to differ.
     */
    it('does not clear embeddedContentHash or delete chunks', async () => {
      await service.markFailed(DOC, ORG, HASH);

      const data = prisma.document.updateMany.mock.calls[0][0].data as Record<
        string,
        unknown
      >;
      expect(data).not.toHaveProperty('embeddedContentHash');
      expect(prisma.chunk.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('isStale', () => {
    it('is true when the hashes differ', async () => {
      prisma.document.findFirst.mockResolvedValue({
        contentHash: 'a',
        embeddedContentHash: 'b',
      });
      await expect(service.isStale(DOC, ORG)).resolves.toBe(true);
    });

    it('is false when they match', async () => {
      prisma.document.findFirst.mockResolvedValue({
        contentHash: 'a',
        embeddedContentHash: 'a',
      });
      await expect(service.isStale(DOC, ORG)).resolves.toBe(false);
    });

    /**
     * A deleted document is not stale — reporting it as such would make the
     * worker's post-completion check re-queue a document that no longer exists,
     * every time.
     */
    it('is false for a document that no longer exists', async () => {
      prisma.document.findFirst.mockResolvedValue(null);
      await expect(service.isStale(DOC, ORG)).resolves.toBe(false);
    });

    it('is scoped by org', async () => {
      prisma.document.findFirst.mockResolvedValue(null);
      await service.isStale(DOC, OTHER_ORG);

      expect(prisma.document.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: DOC, orgId: OTHER_ORG } }),
      );
    });
  });
});
