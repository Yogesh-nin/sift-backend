import { Module } from '@nestjs/common';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { HnswSupportService } from './hnsw-support.service';

/**
 * No `imports`, and that is not an oversight: `PrismaModule` and
 * `EmbeddingProviderModule` are both `@Global()`, so `PrismaService` and
 * `EmbeddingProvider` inject directly. The provider module was made global in M3
 * for exactly this — search and M5's chat both need to embed a query.
 *
 * Note it deliberately does *not* import `EmbeddingsModule`. Search reads what
 * the pipeline wrote and never enqueues, so the dependency arrow documented in
 * `documents.module.ts` (documents → embeddings, never back) stays a one-way
 * arrow with search hanging off neither end.
 *
 * `exports: [SearchService]` is there for M5: RAG retrieval calls this service
 * in-process rather than issuing an HTTP request to itself.
 *
 * `HnswSupportService` is a provider with no consumers on purpose — it exists for
 * its `onModuleInit`, which refuses to let the process start against a database
 * that cannot honour the iterative-scan setting every search depends on.
 */
@Module({
  controllers: [SearchController],
  providers: [SearchService, HnswSupportService],
  exports: [SearchService],
})
export class SearchModule {}
