import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  EMBEDDING_QUEUE,
  EMBEDDING_WORKER_CONCURRENCY,
} from './embeddings.constants';
import {
  EmbeddingJobPayload,
  EmbeddingQueueService,
  isEmbedDocumentJob,
} from './embedding-queue.service';
import { EmbedOutcome, EmbeddingsService } from './embeddings.service';
import { ReconcileReport, ReconcilerService } from './reconciler.service';

/**
 * The BullMQ side of the pipeline: job lifecycle only.
 *
 * All of the interesting logic lives in `EmbeddingsService`, which knows nothing
 * about jobs. What is left here is the part that is genuinely about the queue —
 * when to retry, when to give up, and when a finished job needs to schedule
 * another one.
 */
@Processor(EMBEDDING_QUEUE, { concurrency: EMBEDDING_WORKER_CONCURRENCY })
export class EmbeddingProcessor extends WorkerHost {
  private readonly logger = new Logger('EmbeddingProcessor');

  constructor(
    private readonly embeddings: EmbeddingsService,
    private readonly queue: EmbeddingQueueService,
    private readonly reconciler: ReconcilerService,
  ) {
    super();
  }

  async process(
    job: Job<EmbeddingJobPayload>,
  ): Promise<EmbedOutcome | ReconcileReport> {
    // One worker serves both job types on this queue; the name is what separates
    // them. The reconcile job carries no payload and returns a different shape, so
    // it is dispatched before anything reads `job.data`.
    if (!isEmbedDocumentJob(job)) {
      return this.reconciler.reconcile();
    }

    const { documentId, orgId } = job.data;

    // Read before attempting, so a failure can be attributed to the version this
    // attempt actually worked on. Reading it *after* the failure instead would
    // fetch whatever is current — including an edit saved in the meantime — and
    // `markFailed`'s hash guard, which exists precisely to avoid condemning a
    // version nobody tried, would be satisfied by construction and protect nothing.
    const attemptedHash = await this.embeddings.currentContentHash(
      documentId,
      orgId,
    );

    try {
      return await this.embeddings.embedDocument(documentId, orgId);
    } catch (error) {
      const attempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade >= attempts - 1;

      if (isFinalAttempt && attemptedHash) {
        // Only now does the document become visibly FAILED. Marking it on the first
        // attempt would flash FAILED at anyone watching, then quietly go READY when
        // a retry succeeds — a status that lies twice rather than once.
        await this.embeddings.markFailed(documentId, orgId, attemptedHash);
        this.logger.error(
          `Embedding failed permanently for document ${documentId} after ${attempts} attempts`,
        );
      }

      // Rethrown either way: BullMQ decides whether a retry is left.
      throw error;
    }
  }

  /**
   * Close the coalescing gap.
   *
   * `enqueue` deduplicates on the document id, which means an edit that arrives
   * while this job is *active* is silently dropped — the id is still taken. So
   * every completed job asks the one question that settles it: is the stored
   * embedding still current for the content that is in the row right now? If not,
   * something changed under us and the follow-up is queued here, where the job has
   * already been removed and its id is free again.
   *
   * This is the fast path, not the guarantee. If this process dies between the
   * commit and this handler, nothing here runs — which is why the reconciler sweeps
   * for stale documents independently. Two mechanisms for one property, because the
   * property is that no edit is ever left unembedded, and CLAUDE.md is explicit
   * that stale embeddings are a real bug rather than a nice-to-have.
   */
  @OnWorkerEvent('completed')
  async onCompleted(job: Job<EmbeddingJobPayload>): Promise<void> {
    // The reconcile job shares this queue and carries no document, so it must not
    // fall into a staleness check that would read undefined ids.
    if (!isEmbedDocumentJob(job)) {
      return;
    }

    const { documentId, orgId } = job.data;

    try {
      if (await this.embeddings.isStale(documentId, orgId)) {
        this.logger.log(
          `Document ${documentId} changed while embedding; re-queueing`,
        );
        await this.queue.enqueue(documentId, orgId);
      }
    } catch (error) {
      // Never allowed to throw: this runs outside the job's own error handling, and
      // an exception here would be an unhandled rejection rather than a failed job.
      // The reconciler covers whatever this misses.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Post-completion staleness check failed for ${documentId}: ${message}`,
      );
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<EmbeddingJobPayload> | undefined, error: Error): void {
    const subject =
      job && isEmbedDocumentJob(job)
        ? `document ${job.data.documentId}`
        : 'reconcile';
    this.logger.warn(`Job failed (${subject}): ${error.message}`);
  }
}
