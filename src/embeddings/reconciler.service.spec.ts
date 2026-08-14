import { Test, TestingModule } from '@nestjs/testing';
import { ReconcilerService } from './reconciler.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingQueueService } from './embedding-queue.service';
import { EmbeddingStatus } from '../generated/prisma/enums';
import {
  PROCESSING_STALE_AFTER_MS,
  RECONCILE_BATCH_SIZE,
} from './embeddings.constants';

describe('ReconcilerService', () => {
  let service: ReconcilerService;
  let queue: { enqueue: jest.Mock };
  let prisma: {
    document: { updateMany: jest.Mock; findMany: jest.Mock };
    refreshToken: { deleteMany: jest.Mock };
  };

  beforeEach(async () => {
    prisma = {
      document: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      refreshToken: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    queue = { enqueue: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReconcilerService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingQueueService, useValue: queue },
      ],
    }).compile();

    service = module.get(ReconcilerService);
  });

  describe('releasing abandoned work', () => {
    it('returns PROCESSING documents older than the timeout to PENDING', async () => {
      const before = Date.now();
      await service.reconcile();

      const call = prisma.document.updateMany.mock.calls[0][0] as {
        where: {
          embeddingStatus: string;
          OR: { embeddingStartedAt: unknown }[];
        };
        data: { embeddingStatus: string };
      };

      expect(call.where.embeddingStatus).toBe(EmbeddingStatus.PROCESSING);
      expect(call.data).toEqual({ embeddingStatus: EmbeddingStatus.PENDING });

      const cutoff = (call.where.OR[0].embeddingStartedAt as { lt: Date }).lt;
      const expected = before - PROCESSING_STALE_AFTER_MS;
      expect(Math.abs(cutoff.getTime() - expected)).toBeLessThan(5_000);
    });

    /**
     * A PROCESSING row with no start time predates the column or was written by
     * a path that forgot to set it. It has no claim to be considered live, and
     * excluding it would strand the document permanently.
     */
    it('also sweeps PROCESSING rows with no start time at all', async () => {
      await service.reconcile();

      const call = prisma.document.updateMany.mock.calls[0][0] as {
        where: { OR: Record<string, unknown>[] };
      };
      expect(call.where.OR).toContainEqual({ embeddingStartedAt: null });
    });

    it('reports how many it released', async () => {
      prisma.document.updateMany.mockResolvedValue({ count: 3 });
      await expect(service.reconcile()).resolves.toMatchObject({ released: 3 });
    });
  });

  describe('re-queueing pending work', () => {
    it('queues every PENDING document it finds', async () => {
      prisma.document.findMany.mockResolvedValue([
        { id: 'doc-1', orgId: 'org-a' },
        { id: 'doc-2', orgId: 'org-b' },
      ]);

      const report = await service.reconcile();

      expect(queue.enqueue).toHaveBeenCalledWith('doc-1', 'org-a');
      expect(queue.enqueue).toHaveBeenCalledWith('doc-2', 'org-b');
      expect(report.requeued).toBe(2);
    });

    /**
     * Each document is queued with its own org. Carrying one org across the batch
     * would write chunks into the wrong tenant — except that the composite foreign
     * key would reject them, which is the point of D-47.
     */
    it('pairs each document with its own org', async () => {
      prisma.document.findMany.mockResolvedValue([
        { id: 'doc-1', orgId: 'org-a' },
        { id: 'doc-2', orgId: 'org-b' },
      ]);

      await service.reconcile();

      expect(queue.enqueue).not.toHaveBeenCalledWith('doc-2', 'org-a');
    });

    /**
     * Bounded, because a Redis outage during a bulk import could leave thousands
     * PENDING. Draining them all at once would hand the worker far more than the
     * embedding rate limit absorbs and turn a backlog into a wall of 429s.
     */
    it('takes a bounded batch, oldest first', async () => {
      await service.reconcile();

      expect(prisma.document.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { embeddingStatus: EmbeddingStatus.PENDING },
          take: RECONCILE_BATCH_SIZE,
          orderBy: { createdAt: 'asc' },
        }),
      );
    });

    /**
     * FAILED means the job's retries are already spent, so whatever is wrong is
     * not transient. Re-queueing them would rediscover the same failure every
     * five minutes forever; recovery is a deliberate act via the re-embed endpoint.
     */
    it('never re-queues FAILED documents', async () => {
      await service.reconcile();

      const where = prisma.document.findMany.mock.calls[0][0].where as {
        embeddingStatus: string;
      };
      expect(where.embeddingStatus).toBe(EmbeddingStatus.PENDING);
      expect(where.embeddingStatus).not.toBe(EmbeddingStatus.FAILED);
    });

    it('releases abandoned work before looking for pending work', async () => {
      await service.reconcile();

      // Order matters: a document released this pass should be picked up by the
      // same pass, not left waiting for the next one.
      expect(
        prisma.document.updateMany.mock.invocationCallOrder[0],
      ).toBeLessThan(prisma.document.findMany.mock.invocationCallOrder[0]);
    });
  });

  describe('pruning refresh tokens', () => {
    it('deletes tokens that have expired', async () => {
      prisma.refreshToken.deleteMany.mockResolvedValue({ count: 7 });

      const report = await service.reconcile();

      expect(report.tokensPruned).toBe(7);
      const where = prisma.refreshToken.deleteMany.mock.calls[0][0].where as {
        expiresAt: { lt: Date };
      };
      expect(where.expiresAt.lt).toBeInstanceOf(Date);
    });

    /**
     * The most important assertion in this file.
     *
     * Revoked-but-unexpired rows ARE the reuse detector from D-37: presenting one
     * is what tells the system a token leaked and the whole family must die.
     * Deleting them here would downgrade a detected theft to "unknown token",
     * indistinguishable from a typo — and every test would still pass, because
     * nothing else observes those rows.
     */
    it('keeps revoked-but-unexpired tokens, which are the reuse detector', async () => {
      await service.reconcile();

      const where = prisma.refreshToken.deleteMany.mock.calls[0][0]
        .where as Record<string, unknown>;
      expect(where).not.toHaveProperty('revokedAt');
      expect(Object.keys(where)).toEqual(['expiresAt']);
    });
  });

  describe('the report', () => {
    it('is all zeroes when there is nothing to do', async () => {
      await expect(service.reconcile()).resolves.toEqual({
        released: 0,
        requeued: 0,
        tokensPruned: 0,
      });
    });
  });
});
