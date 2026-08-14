import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  EmbeddingProvider,
  EmbeddingTask,
} from '../embeddings/embedding-provider';
import { toVectorLiteral } from '../embeddings/vector-literal';
import { SearchQueryDto } from './dto/search-query.dto';
import { SearchResultsDto } from './dto/search-response.dto';
import {
  DEFAULT_SEARCH_LIMIT,
  HNSW_ITERATIVE_SCAN,
  HNSW_MAX_SCAN_TUPLES,
  SEARCH_STATEMENT_TIMEOUT_MS,
  SEARCH_TRANSACTION_MAX_WAIT_MS,
  SEARCH_TRANSACTION_TIMEOUT_MS,
  efSearchFor,
} from './search.constants';

/** One row as the raw query returns it, before it is shaped for the wire. */
interface SearchRow {
  id: string;
  documentId: string;
  chunkIndex: number;
  content: string;
  tokenCount: number;
  distance: number;
  title: string;
  contentHash: string;
  embeddedContentHash: string | null;
}

/**
 * Semantic search over an organization's chunks.
 *
 * This is the first — and still the only — approximate-nearest-neighbour query in
 * the codebase, and it is the query D-47 denormalised `chunks.orgId` for. There is
 * nowhere in `ORDER BY embedding <=> $1 LIMIT k` to hang a join, and omitting the
 * tenant filter produces no type error and no test failure that isn't written on
 * purpose — it produces another organization's document text, ranked and returned.
 * `orgId` appears twice in the statement below and both are load-bearing.
 *
 * M5's chat retrieval will call `search()` directly rather than going over HTTP,
 * which is why the return shape is a flat ranked list of chunks: that is what goes
 * into a prompt. A search UI can group by document; a prompt cannot ungroup.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: EmbeddingProvider,
  ) {}

  async search(
    orgId: string,
    query: SearchQueryDto,
  ): Promise<SearchResultsDto> {
    const limit = query.limit ?? DEFAULT_SEARCH_LIMIT;

    // `QUERY`, not `DOCUMENT`. The model is asymmetric — it embeds a question and
    // the passage answering it into deliberately different regions — so using the
    // document task type here does not fail, it just retrieves worse, which is the
    // kind of bug that never gets found because nothing looks broken.
    //
    // A provider outage surfaces as the ServiceUnavailableException the provider
    // already throws. Letting it propagate is right: a 503 says "try again", which
    // is true, where an empty result set would say "your organization has nothing
    // about this", which is false.
    const [vector] = await this.provider.embed([query.q], EmbeddingTask.QUERY);
    const literal = toVectorLiteral(vector);

    const rows = await this.prisma.$transaction(
      async (tx) => {
        // These settings are session-scoped, which is why the query runs inside a
        // transaction at all: with a connection pool, a bare `SET` would land on
        // whichever connection happened to serve it and then leak into unrelated
        // queries on that connection. `set_config(..., is_local => true)` is
        // `SET LOCAL` expressed as a *function*, so the values go as bound
        // parameters and this file needs no `$executeRawUnsafe` anywhere.
        //
        // One statement rather than four. Being functions, they compose into a
        // single `SELECT` — and since each of these costs a full round trip and
        // almost no server time (measured at 0.05–0.3ms each), the round trips are
        // the only thing worth optimising. Four became one.
        await tx.$queryRaw`
        SELECT set_config('hnsw.iterative_scan', ${HNSW_ITERATIVE_SCAN}, true),
               set_config('hnsw.ef_search', ${String(efSearchFor(limit))}, true),
               set_config('hnsw.max_scan_tuples', ${String(HNSW_MAX_SCAN_TUPLES)}, true),
               set_config('statement_timeout', ${String(SEARCH_STATEMENT_TIMEOUT_MS)}, true)
      `;

        // `<=>` specifically: the index is `chunks_embedding_hnsw_idx USING hnsw
        // (embedding vector_cosine_ops)`, and `<->` or `<#>` would not match the
        // operator class — the query would still be correct and would sequentially
        // scan every chunk in the database to get there.
        //
        // `MATERIALIZED` stops the planner inlining the ANN scan into the join,
        // which would let it reshape the query and reach the LIMIT by a different
        // route than the index.
        //
        // The vector travels as an ordinary string parameter; the `::vector` cast is
        // the only literal SQL. Same shape as the INSERT in EmbeddingsService.
        return tx.$queryRaw<SearchRow[]>`
        WITH hits AS MATERIALIZED (
          SELECT c."id",
                 c."documentId",
                 c."chunkIndex",
                 c."content",
                 c."tokenCount",
                 c."embedding" <=> ${literal}::vector AS distance
            FROM "chunks" c
           WHERE c."orgId" = ${orgId}
             AND c."embedding" IS NOT NULL
           ORDER BY c."embedding" <=> ${literal}::vector
           LIMIT ${limit}
        )
        SELECT h."id",
               h."documentId",
               h."chunkIndex",
               h."content",
               h."tokenCount",
               h."distance",
               d."title",
               d."contentHash",
               d."embeddedContentHash"
          FROM hits h
          JOIN "documents" d
            ON d."id" = h."documentId"
           AND d."orgId" = ${orgId}
         ORDER BY h."distance" ASC
      `;
      },
      {
        // Explicit rather than inherited, so the ceiling on a search is a number
        // in this repository instead of a Prisma default nobody chose. The
        // statement timeout above is deliberately lower — see the constants.
        timeout: SEARCH_TRANSACTION_TIMEOUT_MS,
        maxWait: SEARCH_TRANSACTION_MAX_WAIT_MS,
      },
    );

    return {
      // A directionless vector makes pgvector return NaN, and `JSON.stringify`
      // turns NaN into `null` — which would put `"score": null` on the wire
      // against a DTO promising a number. The provider now refuses to produce
      // such a vector, so this only covers rows written before it did; dropping
      // them is right either way, since a chunk that cannot be ranked is not a
      // search result.
      data: rows
        .filter((row) => Number.isFinite(row.distance))
        .map((row) => ({
          id: row.id,
          // A true cosine similarity, because every stored vector is unit length —
          // `normalize()` in the provider guarantees that, including for the
          // truncated Matryoshka output which arrives at norm ~0.586.
          score: 1 - row.distance,
          chunkIndex: row.chunkIndex,
          content: row.content,
          tokenCount: row.tokenCount,
          document: {
            id: row.documentId,
            title: row.title,
            // D-52's definition reused rather than a second flag: two recorded
            // facts compared, so a worker that died mid-run leaves this honest.
            stale: row.contentHash !== row.embeddedContentHash,
          },
        })),
      // Search does not paginate — see the DTO. Present so the envelope matches
      // the list endpoints and clients keep one code path.
      nextCursor: null,
    };
  }
}
