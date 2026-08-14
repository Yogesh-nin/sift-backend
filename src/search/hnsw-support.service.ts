import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  ITERATIVE_SCAN_SETTING,
  assertIterativeScanSupported,
} from './hnsw-support';

/**
 * Proves at startup that the database can actually honour D-71's iterative scan.
 *
 * Runs as `onModuleInit`, so it fires for every process that loads `AppModule` —
 * the API, the worker-only deployment, and the e2e harness alike. That is
 * deliberate: chunks written by a worker exist to be searched, so a deployment
 * that cannot search correctly is worth stopping wherever it is noticed.
 *
 * **Two statements, one connection, in this order.** pgvector defines its
 * `hnsw.*` settings when its library is loaded into a session, and loading is
 * lazy — it happens on the session's first vector operation, not at connect. So
 * asking whether the setting exists before touching a vector always answers "no",
 * on every version, and would fail a perfectly good database. The vector
 * expression below is not a smoke test; it is what makes the question askable.
 *
 * The transaction is what pins both statements to the same connection. Without
 * it the pool is free to answer the two queries from two different sessions, and
 * the second one would be asking about a session where nothing had loaded the
 * library — the same false negative, arrived at less obviously.
 *
 * One probe is enough for the whole pool. Whether pgvector defines the setting is
 * a property of the extension installed in the database, not of a connection;
 * every other connection loads the same library the same way on its own first
 * vector operation.
 */
@Injectable()
export class HnswSupportService implements OnModuleInit {
  private readonly logger = new Logger('HnswSupportService');

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    const probe = await this.prisma.$transaction(async (tx) => {
      const versions = await tx.$queryRaw<{ version: string }[]>`
        SELECT extversion AS version FROM pg_extension WHERE extname = 'vector'
      `;

      // Loads pgvector into this session, which is what defines its settings.
      // Must precede the pg_settings read — see the class comment.
      await tx.$queryRaw`SELECT '[1,0]'::vector <=> '[0,1]'::vector AS distance`;

      // `EXISTS`, not `count(*)`: the pg driver adapter returns int8 as BigInt,
      // and BigInt makes JSON.stringify throw. A boolean sidesteps it entirely.
      const settings = await tx.$queryRaw<{ defined: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_settings WHERE name = ${ITERATIVE_SCAN_SETTING}
        ) AS defined
      `;

      return {
        extensionVersion: versions[0]?.version ?? null,
        settingDefined: settings[0]?.defined ?? false,
      };
    });

    assertIterativeScanSupported(probe);

    this.logger.log(
      `pgvector ${probe.extensionVersion ?? 'unknown'} supports ${ITERATIVE_SCAN_SETTING}`,
    );
  }
}
