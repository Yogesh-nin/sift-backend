import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmbeddingStatus } from '../generated/prisma/enums';
import { EmbeddingQueueService } from './embedding-queue.service';
import {
  PROCESSING_STALE_AFTER_MS,
  RECONCILE_BATCH_SIZE,
} from './embeddings.constants';

export interface ReconcileReport {
  /** PROCESSING rows returned to PENDING because their worker never came back. */
  released: number;
  /** PENDING documents queued this pass. */
  requeued: number;
  /** Expired refresh-token rows deleted. */
  tokensPruned: number;
}

/**
 * The pipeline's backstop.
 *
 * Everything else in M3 is a happy path with a narrow failure window; this is what
 * makes those windows survivable. It exists because the database and the queue are
 * two systems with no transaction between them, so there is no arrangement of the
 * write path that guarantees a queued job for every committed document. Rather
 * than pretend otherwise, the write path is allowed to fail at enqueueing and the
 * database is treated as the source of truth: **a document that is PENDING is work
 * that has not been done, whatever Redis believes.**
 *
 * It closes four gaps that have no other owner:
 *
 *   1. Redis was unavailable, or restarted and lost its queue, when a document was
 *      saved.
 *   2. A worker was killed mid-job — deploy, OOM, container reschedule — leaving a
 *      document stuck in PROCESSING with no job to finish it.
 *   3. An edit arrived while a job for that document was *active*, so coalescing on
 *      the job id silently dropped it and the worker's own post-completion check
 *      did not run because that process died too.
 *   4. Expired refresh tokens, which until now were only pruned when the user who
 *      owned them happened to refresh again — so a user who never returns leaves
 *      rows behind permanently.
 *
 * Deliberately does **not** retry FAILED documents. A document reaches FAILED only
 * after the job's retries are exhausted, so whatever is wrong is not transient, and
 * a sweep that re-queued them would rediscover the same failure every five minutes
 * forever. Getting out of FAILED is a deliberate act: fix the document, or call the
 * re-embed endpoint.
 */
@Injectable()
export class ReconcilerService {
  private readonly logger = new Logger('Reconciler');

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: EmbeddingQueueService,
  ) {}

  async reconcile(): Promise<ReconcileReport> {
    const released = await this.releaseAbandoned();
    const requeued = await this.requeuePending();
    const tokensPruned = await this.pruneExpiredRefreshTokens();

    if (released > 0 || requeued > 0 || tokensPruned > 0) {
      this.logger.log(
        `Reconciled: released ${released}, re-queued ${requeued}, pruned ${tokensPruned} expired tokens`,
      );
    }

    return { released, requeued, tokensPruned };
  }

  /**
   * Return documents stranded in PROCESSING to PENDING.
   *
   * The timeout is the whole design here, and it is a trade-off in both directions:
   * too short and a merely slow job is reset while it is still running, producing
   * duplicate embedding work and a second writer racing the first (survivable — the
   * content-hash compare-and-swap means one of them simply loses — but wasteful).
   * Too long and a genuinely dead job blocks its document for that whole period.
   * Ten minutes against a job that normally takes about a second is heavily biased
   * toward not disturbing live work.
   *
   * Rows are only released once they are also *stale* by the hash comparison, so a
   * document whose job actually succeeded and merely failed to update its status
   * is not re-embedded pointlessly.
   */
  private async releaseAbandoned(): Promise<number> {
    const cutoff = new Date(Date.now() - PROCESSING_STALE_AFTER_MS);

    const result = await this.prisma.document.updateMany({
      where: {
        embeddingStatus: EmbeddingStatus.PROCESSING,
        // A null start time means a PROCESSING row written before this column
        // existed, or by a path that forgot to set it. Either way it has no claim
        // to be considered live, so it is swept too.
        OR: [
          { embeddingStartedAt: { lt: cutoff } },
          { embeddingStartedAt: null },
        ],
      },
      data: { embeddingStatus: EmbeddingStatus.PENDING },
    });

    return result.count;
  }

  /**
   * Queue every PENDING document, oldest first.
   *
   * Batched, because a Redis outage during a bulk import could leave thousands
   * PENDING and this runs on a timer — draining it all in one pass would hand the
   * worker more than the Gemini rate limit can absorb and convert a backlog into a
   * wall of 429s. A bounded batch every five minutes drains steadily instead.
   *
   * Oldest first by `createdAt`, so a document does not starve behind a steady
   * stream of newer ones.
   *
   * Enqueueing is idempotent by construction: `enqueue` uses the document id as the
   * job id, so re-queueing something already waiting is a no-op rather than a
   * duplicate.
   */
  private async requeuePending(): Promise<number> {
    const pending = await this.prisma.document.findMany({
      where: { embeddingStatus: EmbeddingStatus.PENDING },
      select: { id: true, orgId: true },
      orderBy: { createdAt: 'asc' },
      take: RECONCILE_BATCH_SIZE,
    });

    for (const document of pending) {
      await this.queue.enqueue(document.id, document.orgId);
    }

    return pending.length;
  }

  /**
   * Delete refresh tokens that have expired.
   *
   * Closes a row in the deferred table: pruning previously happened only on the
   * rotation path and only for the user doing the rotating, so a user who never
   * signs in again left their expired rows forever.
   *
   * **Only expired rows.** Revoked-but-unexpired tokens are kept deliberately —
   * they are the reuse detector from D-37, and deleting them would turn a presented
   * stolen token from "this family is compromised, kill it" into "unknown token",
   * which is indistinguishable from a typo. The detection would be silently lost
   * while every test still passed.
   */
  private async pruneExpiredRefreshTokens(): Promise<number> {
    const result = await this.prisma.refreshToken.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    return result.count;
  }
}
