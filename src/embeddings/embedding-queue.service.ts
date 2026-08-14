import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  EMBED_DOCUMENT_JOB,
  EMBEDDING_JOB_ATTEMPTS,
  EMBEDDING_JOB_BACKOFF_MS,
  EMBEDDING_QUEUE,
  RECONCILE_INTERVAL_MS,
  RECONCILE_JOB,
} from './embeddings.constants';

export interface EmbedDocumentJob {
  documentId: string;
  orgId: string;
}

/** The reconcile job needs no payload — it discovers its own work. */
export type ReconcileJob = Record<string, never>;

/**
 * Both job types share one queue, so the queue's payload is their union and the
 * job *name* is the discriminator. `isEmbedDocumentJob` below is what turns that
 * name check into a narrowing the compiler accepts, rather than a cast that
 * asserts it without checking.
 */
export type EmbeddingJobPayload = EmbedDocumentJob | ReconcileJob;

export function isEmbedDocumentJob(job: {
  name: string;
  data: EmbeddingJobPayload;
}): job is { name: string; data: EmbedDocumentJob } {
  return job.name === EMBED_DOCUMENT_JOB;
}

/**
 * The producer half of the embedding pipeline.
 *
 * Kept separate from the worker so the document write path depends only on
 * "something will embed this eventually", not on any of the machinery that does.
 */
@Injectable()
export class EmbeddingQueueService implements OnModuleInit {
  private readonly logger = new Logger('EmbeddingQueue');

  constructor(
    @InjectQueue(EMBEDDING_QUEUE)
    private readonly queue: Queue<EmbeddingJobPayload>,
  ) {}

  /**
   * Schedule the reconciler: once now, then every interval.
   *
   * BullMQ stores the schedule in Redis keyed by name, so every replica upserting
   * the same one on boot converges on a single schedule rather than N of them.
   * That is the reason this is a job scheduler and not a `setInterval` in the
   * process — three replicas with timers would run three sweeps.
   *
   * **The one-off boot pass is separate on purpose.** A scheduler created with
   * `every` does not fire until a full interval has elapsed (`immediately` is a
   * cron-only option, verified by reading BullMQ's own types after the first
   * version of this silently recovered nothing for five minutes). Boot is exactly
   * when wreckage exists — a deploy or crash is what strands PROCESSING rows in the
   * first place — so waiting out an interval before looking is the wrong way round.
   *
   * The boot job carries a fixed id, so several replicas starting together produce
   * one sweep between them rather than one each.
   */
  async onModuleInit(): Promise<void> {
    try {
      // `upsertJobScheduler`, not `add({ repeat })` — BullMQ v6 removed the old
      // repeat option in favour of named job schedulers. The name is the identity,
      // so upserting on every boot converges instead of stacking a duplicate
      // schedule per restart, which is what the previous API made easy to get wrong.
      await this.queue.upsertJobScheduler(
        RECONCILE_JOB,
        { every: RECONCILE_INTERVAL_MS },
        {
          name: RECONCILE_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: true },
        },
      );

      await this.queue.add(
        RECONCILE_JOB,
        {},
        {
          jobId: `${RECONCILE_JOB}-boot`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    } catch (error) {
      // Failing to schedule must not stop the app booting. The reconciler is a
      // safety net; an API that refuses to serve requests because its safety net
      // could not be hung is strictly worse than one running without it and saying
      // so loudly.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Could not schedule the reconcile job: ${message}. ` +
          `Embedding still works; recovery from a lost job does not.`,
      );
    }
  }

  /**
   * Queue a document for embedding, coalescing repeated requests.
   *
   * **`jobId` is the document id.** BullMQ refuses to add a job whose id already
   * exists, so ten edits in a minute produce one queued job rather than ten — which
   * is the M-2 audit requirement carried over from M2.2, and the layer that
   * actually bounds embedding spend. The `@Throttle` ceilings on the write routes
   * cap how fast a client can ask; this caps how much work asking produces.
   *
   * **Two retention settings are load-bearing and look like observability choices.**
   * `removeOnComplete` and `removeOnFail` must both be true, because a retained job
   * keeps its id, and a kept id means every future `add` for that document is
   * silently ignored. Keeping the last N completed jobs — the conventional, sensible
   * default — would mean a document could be embedded exactly once and never
   * re-embedded again, with no error anywhere. The durable record of an embedding
   * attempt is the `embeddingStatus` column on the document, not a job in Redis, so
   * nothing is actually lost by discarding them.
   *
   * **What this cannot do**, stated plainly: a job that is currently *active* also
   * still holds its id, so an edit landing mid-embed is dropped here. That is why
   * the worker re-checks the content hash after it finishes, and why the reconciler
   * exists as the backstop. Coalescing is an optimisation; neither of those is.
   */
  async enqueue(documentId: string, orgId: string): Promise<void> {
    try {
      await this.queue.add(
        EMBED_DOCUMENT_JOB,
        { documentId, orgId },
        {
          jobId: documentId,
          removeOnComplete: true,
          removeOnFail: true,
          attempts: EMBEDDING_JOB_ATTEMPTS,
          backoff: { type: 'exponential', delay: EMBEDDING_JOB_BACKOFF_MS },
        },
      );
    } catch (error) {
      // Enqueueing is deliberately not allowed to fail the user's write.
      //
      // The document is already committed with embeddingStatus PENDING, and PENDING
      // is exactly what the reconciler looks for — so a Redis outage delays
      // embedding rather than rejecting a save the user has every right to make.
      // This is the dual-write problem stated honestly: the database and the queue
      // are two systems, no transaction spans them, and the resolution is that the
      // database is the source of truth and the queue is a hint.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Could not enqueue embedding for document ${documentId}: ${message}. ` +
          `It stays PENDING and the reconciler will pick it up.`,
      );
    }
  }
}
