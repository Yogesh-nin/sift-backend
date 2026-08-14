import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EMBEDDING_QUEUE } from './embeddings.constants';
import { redisConnectionOptions } from './redis-connection';
import { EmbeddingQueueService } from './embedding-queue.service';
import { EmbeddingsService } from './embeddings.service';
import { EmbeddingProcessor } from './embedding.processor';
import { EmbeddingProviderModule } from './embedding-provider.module';
import { ReconcilerService } from './reconciler.service';

/**
 * Whether this process consumes jobs, as opposed to only producing them.
 *
 * Read from the environment here rather than through `ConfigService`, because a
 * module's provider list is fixed when the class is defined — there is no point
 * later at which a provider can be withdrawn. Joi validates the variable at boot
 * so a typo still fails loudly.
 *
 * Two uses, and only one of them is about tests:
 *
 *   * **Deployment.** Running the worker inside the API process is a deliberate
 *     simplification for a project this size, not a claim that it scales. Setting
 *     this to `false` on the web dynos and `true` on a worker dyno splits them
 *     with no code change — the same module, minus the consumer.
 *   * **Tests.** The e2e suite drives `EmbeddingsService` directly so its
 *     assertions are deterministic. With a live worker also consuming the queue,
 *     documents created over HTTP get embedded concurrently and the suite ends up
 *     racing itself — which is exactly how it failed the first time this ran.
 */
const WORKER_ENABLED = process.env.EMBEDDING_WORKER_ENABLED !== 'false';

/**
 * The embedding pipeline: queue, worker, and the service that does the work.
 */
@Module({
  imports: [
    EmbeddingProviderModule,
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        // Options, not a constructed IORedis instance — BullMQ only closes
        // connections it created, so handing it one of ours leaks the socket
        // through shutdown. See redis-connection.ts.
        connection: redisConnectionOptions(
          config.getOrThrow<string>('REDIS_URL'),
        ),
      }),
    }),
    BullModule.registerQueue({ name: EMBEDDING_QUEUE }),
  ],
  providers: [
    EmbeddingQueueService,
    EmbeddingsService,
    ReconcilerService,
    // Producing is always available; consuming is opt-out.
    ...(WORKER_ENABLED ? [EmbeddingProcessor] : []),
  ],
  // Exported for the document write path (which enqueues), and for M4's search,
  // which needs the same provider to embed a query.
  exports: [EmbeddingQueueService, EmbeddingsService],
})
export class EmbeddingsModule {}
