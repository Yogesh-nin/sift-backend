import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, embedNow, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';
import { Prisma } from '../../src/generated/prisma/client';
import {
  EmbeddingProvider,
  EmbeddingTask,
} from '../../src/embeddings/embedding-provider';
import { toVectorLiteral } from '../../src/embeddings/vector-literal';
import {
  HNSW_ITERATIVE_SCAN,
  HNSW_MAX_SCAN_TUPLES,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_RESULTS,
} from '../../src/search/search.constants';

const PASSWORD = 'password123';

/**
 * The decoy corpus, and the candidate-list size the D-47 tests run it against.
 *
 * The trap is not about corpus size in the abstract — it is about the candidate
 * list filling up with rows the tenant filter then throws away. What matters is
 * that the decoys outnumber `hnsw.ef_search`, so the two numbers are chosen
 * together and the *ratio* is what reproduces the bug.
 *
 * Shrinking the candidate list is equivalent to growing the corpus and is orders
 * of magnitude cheaper, which matters here for a specific reason: every insert
 * maintains the HNSW graph, Jest runs these suites in parallel against one
 * Postgres, and other suites' `beforeAll` hooks have a 5s timeout. Seeding
 * thousands of vectors reproduced the trap and made *unrelated* files fail on
 * setup — the whole e2e suite otherwise finishes in about seven seconds.
 *
 * The production query keeps `HNSW_EF_SEARCH` (100). This narrower list is a test
 * instrument for observing the mechanism, not a claim about how search is tuned.
 */
const DECOY_CHUNKS = 120;
const TEST_EF_SEARCH = 10;

interface Hit {
  id: string;
  score: number;
  chunkIndex: number;
  content: string;
  tokenCount: number;
  document: { id: string; title: string; stale: boolean };
}

/**
 * Semantic search, end to end against the real database and the real HNSW index.
 *
 * Its own spec file for the usual throttler reason — `SEARCH_RATE_LIMIT` is 30/min
 * because every search embeds the query with a paid model, which is tighter than
 * the global 100/min and would be exhausted by another suite sharing the file.
 *
 * Request budget for this file:
 *   signup             : 3 (alice, mallory, dave)   -> 7 spare
 *   GET    /search     : ~16 of 30                  -> 14 spare
 *   POST   /documents  : 4 of 20                    -> 16 spare
 *   PATCH  /documents  : 1 of 40                    -> 39 spare
 *   all requests       : ~30 of the global 100
 *
 * **What the fake provider can and cannot prove here.** Vectors come from
 * `FakeEmbeddingProvider` — SHA-256 derived, deterministic, unit length, and
 * carrying no meaning. So nothing below asserts that a *relevant* document ranks
 * first; that would be asserting a property of a hash function, and it is verified
 * by hand against real Gemini instead. What is assertable, and is what actually
 * goes wrong in a multi-tenant vector search, is: does the tenant filter hold, and
 * does the index return the rows that exist. Determinism turns out to be an
 * advantage for the first of those — see the isolation test.
 */
describe('Search (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();

  const emails = {
    alice: `alice-${suffix}@example.com`,
    mallory: `mallory-${suffix}@example.com`,
    dave: `dave-${suffix}@example.com`,
  };

  let aliceToken: string;
  let malloryToken: string;
  let daveToken: string;
  let orgA: string;
  let orgB: string;
  let orgEmpty: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** The query every test searches with, and the vector the fake provider gives it. */
  const QUERY = 'reimbursement policy for travel';
  let queryVector: number[];

  const SHARED_DOC = [
    '# Employee Handbook',
    '',
    '## Expenses',
    '',
    'Receipts must be submitted within thirty days of the expense being incurred.',
    '',
    '## Travel',
    '',
    'Book flights through the company portal wherever possible.',
  ].join('\n');

  const signup = async (email: string, name: string): Promise<string> => {
    const res = await request(server)
      .post('/api/v1/auth/signup')
      .send({ email, password: PASSWORD, name })
      .expect(201);
    return res.body.accessToken as string;
  };

  const firstOrgOf = async (token: string): Promise<string> => {
    const res = await request(server)
      .get('/api/v1/orgs')
      .set(auth(token))
      .expect(200);
    return res.body[0].id as string;
  };

  const createDoc = async (
    token: string,
    orgId: string,
    title: string,
    content: string,
  ): Promise<string> => {
    const res = await request(server)
      .post(`/api/v1/orgs/${orgId}/documents`)
      .set(auth(token))
      .send({ title, content })
      .expect(201);
    return res.body.id as string;
  };

  const search = (token: string, orgId: string, query: string) =>
    request(server)
      .get(`/api/v1/orgs/${orgId}/search`)
      .query(query)
      .set(auth(token));

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    aliceToken = await signup(emails.alice, `Alice ${suffix}`);
    malloryToken = await signup(emails.mallory, `Mallory ${suffix}`);
    daveToken = await signup(emails.dave, `Dave ${suffix}`);

    orgA = await firstOrgOf(aliceToken);
    orgB = await firstOrgOf(malloryToken);
    orgEmpty = await firstOrgOf(daveToken);

    [queryVector] = await app
      .get(EmbeddingProvider)
      .embed([QUERY], EmbeddingTask.QUERY);
  }, 60_000);

  afterAll(async () => {
    // Cascades reach the decoy corpus too: its org carries the suffix, deleting
    // an org deletes its documents, and chunks cascade from documents.
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('tenant isolation', () => {
    let docA: string;
    let docB: string;

    beforeAll(async () => {
      // The *same text* in both organizations. The fake provider is a pure
      // function of the text, so these two documents produce byte-identical
      // vectors — there is no distance between them for the index to use.
      // The only thing that can separate them is the orgId filter, which makes
      // this the strongest isolation assertion available with a fake provider.
      docA = await createDoc(aliceToken, orgA, 'Handbook', SHARED_DOC);
      docB = await createDoc(malloryToken, orgB, 'Handbook', SHARED_DOC);
      await embedNow(app, docA, orgA);
      await embedNow(app, docB, orgB);
    }, 60_000);

    it('returns only the searching org’s chunks, never the identical ones next door', async () => {
      const res = await search(aliceToken, orgA, `q=${QUERY}`).expect(200);

      const hits: Hit[] = res.body.data;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((h) => h.document.id === docA)).toBe(true);
      expect(hits.some((h) => h.document.id === docB)).toBe(false);
    });

    it('gives the other org its own copy, not the first org’s', async () => {
      const res = await search(malloryToken, orgB, `q=${QUERY}`).expect(200);

      const hits: Hit[] = res.body.data;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((h) => h.document.id === docB)).toBe(true);
    });

    it('refuses a search against an org the caller does not belong to', async () => {
      await search(aliceToken, orgB, `q=${QUERY}`).expect(403);
    });

    it('requires a token', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/search`)
        .query(`q=${QUERY}`)
        .expect(401);
    });

    it('never puts a vector on the wire', async () => {
      const res = await search(aliceToken, orgA, `q=${QUERY}`).expect(200);

      expect(JSON.stringify(res.body)).not.toContain('embedding');
    });

    it('links every hit back to a document the caller can read', async () => {
      const res = await search(aliceToken, orgA, `q=${QUERY}`).expect(200);

      const hit: Hit = res.body.data[0];
      expect(hit).toMatchObject({
        id: expect.any(String),
        score: expect.any(Number),
        chunkIndex: expect.any(Number),
        content: expect.any(String),
        tokenCount: expect.any(Number),
        document: { id: docA, title: 'Handbook', stale: false },
      });
      expect(res.body.nextCursor).toBeNull();

      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${hit.document.id}`)
        .set(auth(aliceToken))
        .expect(200);
    });

    it('ranks hits by descending similarity', async () => {
      const res = await search(
        aliceToken,
        orgA,
        `q=${QUERY}&limit=${MAX_SEARCH_RESULTS}`,
      ).expect(200);

      const scores = (res.body.data as Hit[]).map((h) => h.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    });

    it('honours limit', async () => {
      const res = await search(aliceToken, orgA, `q=${QUERY}&limit=1`).expect(
        200,
      );

      expect(res.body.data).toHaveLength(1);
    });
  });

  /**
   * The trap D-47 left for this milestone, and the reason M4 is more than a
   * `SELECT`.
   *
   * pgvector's HNSW index applies `WHERE` *after* walking its candidate list. A
   * tenant sharing an index with a much larger one gets a candidate list made
   * entirely of the other tenant's rows, all of which the filter then discards —
   * so the query returns **nothing**, while that tenant's documents sit in the
   * table perfectly well indexed. It reads exactly like "search is broken".
   *
   * **What writing this test established, which the decision record did not say.**
   * The trap only bites when the planner actually chooses the HNSW index. Written
   * the obvious way, this block failed its own honesty check: with three chunks in
   * orgA the planner ignored HNSW entirely and used `chunks_orgId_idx`, the plain
   * btree on the tenant column, filtering first and sorting three rows. That plan
   * has no candidate list and therefore no trap — it is exact.
   *
   * So the exposure is narrower than "small tenant in a large corpus": it is a
   * tenant whose *own* row count is large enough that filter-then-sort looks
   * expensive, inside a corpus large enough that it is. Below that line the btree
   * path quietly saves us. `hnsw.iterative_scan` is insurance for above it, and it
   * costs nothing when the planner picks the btree anyway.
   *
   * That is why the tests below force the ANN path with `enable_sort`/
   * `enable_seqscan`, and shrink the candidate list rather than growing the corpus
   * (see `TEST_EF_SEARCH`). Forcing a plan in a test is not cheating here — it is
   * the only way to observe the mechanism at a size that fits in a test suite, and
   * the alternative (seeding until the planner flips on its own) would be
   * asserting the planner's cost model rather than pgvector's filtering behaviour.
   */
  describe('a small tenant in a large corpus (D-47)', () => {
    let decoyOrgId: string;
    let docSmall: string;

    /** A unit vector a hair away from `base` — close enough to crowd it out. */
    const near = (base: number[]): number[] => {
      const jittered = base.map((x) => x + (Math.random() - 0.5) * 0.01);
      const norm = Math.sqrt(jittered.reduce((s, x) => s + x * x, 0));
      return jittered.map((x) => Number((x / norm).toFixed(6)));
    };

    beforeAll(async () => {
      docSmall = await createDoc(
        aliceToken,
        orgA,
        'Fire safety',
        '# Fire safety\n\nAssembly point is the car park behind the building.',
      );
      await embedNow(app, docSmall, orgA);

      // The decoy org has no members at all, so it is unreachable over the API.
      // It exists only as corpus mass in the shared index — which is precisely
      // what the other tenant is, from orgA's point of view.
      const alice = await prisma.user.findUniqueOrThrow({
        where: { email: emails.alice },
      });
      const decoyOrg = await prisma.organization.create({
        data: { name: `Decoy corpus ${suffix}` },
      });
      decoyOrgId = decoyOrg.id;
      const decoyDoc = await prisma.document.create({
        data: {
          orgId: decoyOrgId,
          title: 'Decoy',
          content: 'decoy',
          contentHash: 'decoy-hash',
          createdById: alice.id,
        },
      });

      // Written straight to the table rather than over HTTP: hundreds of
      // documents would blow every rate limit in the app and take minutes, and
      // none of the request path is what this test is about.
      const BATCH = 100;
      for (let start = 0; start < DECOY_CHUNKS; start += BATCH) {
        const values = Array.from(
          { length: Math.min(BATCH, DECOY_CHUNKS - start) },
          (_, i) => Prisma.sql`(
            gen_random_uuid()::text,
            ${decoyOrgId},
            ${decoyDoc.id},
            ${start + i},
            ${'decoy chunk'},
            1,
            ${toVectorLiteral(near(queryVector))}::vector,
            (clock_timestamp() AT TIME ZONE 'UTC')
          )`,
        );
        await prisma.$executeRaw`
          INSERT INTO "chunks" (
            "id", "orgId", "documentId", "chunkIndex",
            "content", "tokenCount", "embedding", "createdAt"
          )
          VALUES ${Prisma.join(values)}
        `;
      }
    }, 300_000);

    /**
     * The service's query, run with the planner pushed onto the HNSW path and
     * `hnsw.iterative_scan` set to whatever is being demonstrated.
     *
     * `enable_sort`/`enable_seqscan` are cost penalties rather than prohibitions,
     * which is all that is needed: they make filter-then-sort unattractive so the
     * pre-ordered index scan wins, exactly as it would win on its own once the
     * tenant is large enough.
     */
    const annQuery = (iterativeScan: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('enable_sort', 'off', true)`;
        await tx.$queryRaw`SELECT set_config('enable_seqscan', 'off', true)`;
        await tx.$queryRaw`SELECT set_config('hnsw.iterative_scan', ${iterativeScan}, true)`;
        await tx.$queryRaw`SELECT set_config('hnsw.ef_search', ${String(TEST_EF_SEARCH)}, true)`;
        await tx.$queryRaw`SELECT set_config('hnsw.max_scan_tuples', ${String(HNSW_MAX_SCAN_TUPLES)}, true)`;

        const plan = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
          EXPLAIN SELECT c."id"
                    FROM "chunks" c
                   WHERE c."orgId" = ${orgA}
                     AND c."embedding" IS NOT NULL
                   ORDER BY c."embedding" <=> ${toVectorLiteral(queryVector)}::vector
                   LIMIT 10
        `;
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT c."id"
            FROM "chunks" c
           WHERE c."orgId" = ${orgA}
             AND c."embedding" IS NOT NULL
           ORDER BY c."embedding" <=> ${toVectorLiteral(queryVector)}::vector
           LIMIT 10
        `;
        return { plan: plan.map((r) => r['QUERY PLAN']).join('\n'), rows };
      });

    it('is actually running an ANN scan, or none of this block means anything', async () => {
      const { plan } = await annQuery(HNSW_ITERATIVE_SCAN);

      // If this ever stops holding, the two tests below would pass for the wrong
      // reason — they would be measuring an exact btree plan that has no
      // candidate list to be starved in the first place.
      expect(plan).toContain('chunks_embedding_hnsw_idx');
    });

    it('control: with iterative scan off, the tenant filter starves the result', async () => {
      const ownChunks = await prisma.chunk.count({ where: { orgId: orgA } });
      const { rows } = await annQuery('off');

      // The bug, reproduced. orgA's chunks exist and are indexed, and the query
      // that should find them comes back short — because the candidate list was
      // filled by a tenant it is not allowed to see, and filtering happened after.
      expect(rows.length).toBeLessThan(ownChunks);
    });

    it('with iterative scan on, the same query finds every one of them', async () => {
      const ownChunks = await prisma.chunk.count({ where: { orgId: orgA } });
      const { rows } = await annQuery(HNSW_ITERATIVE_SCAN);

      expect(rows).toHaveLength(ownChunks);
    });

    it('serves the endpoint correctly with another tenant’s rows crowding the query', async () => {
      // The integration counterpart to the two tests above: whichever plan the
      // planner picks here, the answer has to be the tenant's own rows. It is a
      // weaker assertion on purpose — the mechanism is pinned above, and this
      // checks the shipped path agrees.
      const res = await search(aliceToken, orgA, `q=${QUERY}`).expect(200);

      const hits: Hit[] = res.body.data;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.map((h) => h.document.id)).toContain(docSmall);
      // Not one row escaped from the decoys sitting closer to the query vector.
      expect(hits.some((h) => h.content === 'decoy chunk')).toBe(false);
    });

    it('the decoy corpus really is closer to the query than the tenant’s own rows', async () => {
      // Guards the construction, not the code: if the decoys ever stopped
      // crowding the candidate list, the two tests above would pass trivially.
      const [{ decoy, own }] = await prisma.$queryRaw<
        { decoy: number; own: number }[]
      >`
        SELECT (SELECT MIN(c."embedding" <=> ${toVectorLiteral(queryVector)}::vector)
                  FROM "chunks" c WHERE c."orgId" = ${decoyOrgId}) AS decoy,
               (SELECT MIN(c."embedding" <=> ${toVectorLiteral(queryVector)}::vector)
                  FROM "chunks" c WHERE c."orgId" = ${orgA})       AS own
      `;

      expect(decoy).toBeLessThan(own);
    });

    it('uses strict ordering, so scores never contradict the ranking', async () => {
      expect(HNSW_ITERATIVE_SCAN).toBe('strict_order');

      const res = await search(
        aliceToken,
        orgA,
        `q=${QUERY}&limit=${MAX_SEARCH_RESULTS}`,
      ).expect(200);

      const scores = (res.body.data as Hit[]).map((h) => h.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    });
  });

  describe('documents edited since they were embedded', () => {
    it('still returns the old chunks, marked stale', async () => {
      const docId = await createDoc(
        aliceToken,
        orgA,
        'Parking',
        '# Parking\n\nSpaces behind the office are allocated monthly.',
      );
      await embedNow(app, docId, orgA);

      const before: Hit[] = (
        await search(
          aliceToken,
          orgA,
          `q=${QUERY}&limit=${MAX_SEARCH_RESULTS}`,
        ).expect(200)
      ).body.data;
      expect(before.find((h) => h.document.id === docId)?.document.stale).toBe(
        false,
      );

      const { version } = (
        await request(server)
          .get(`/api/v1/orgs/${orgA}/documents/${docId}`)
          .set(auth(aliceToken))
          .expect(200)
      ).body;

      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${docId}`)
        .set(auth(aliceToken))
        .send({
          version,
          content: '# Parking\n\nSpaces are now allocated quarterly.',
        })
        .expect(200);

      const after: Hit[] = (
        await search(
          aliceToken,
          orgA,
          `q=${QUERY}&limit=${MAX_SEARCH_RESULTS}`,
        ).expect(200)
      ).body.data;

      // Present — hiding it until the worker catches up would make a document
      // disappear from search every time somebody edited it — and honest about
      // the fact that what it returns is the pre-edit text.
      const hit = after.find((h) => h.document.id === docId);
      expect(hit).toBeDefined();
      expect(hit!.document.stale).toBe(true);
      expect(hit!.content).toContain('monthly');
    }, 60_000);
  });

  describe('an organization with nothing in it', () => {
    it('returns an empty page rather than an error', async () => {
      const res = await search(daveToken, orgEmpty, `q=${QUERY}`).expect(200);

      expect(res.body).toEqual({ data: [], nextCursor: null });
    });
  });

  describe('validation', () => {
    it('rejects a missing query', async () => {
      await search(aliceToken, orgA, '').expect(400);
    });

    it('rejects a whitespace-only query', async () => {
      // Trimmed before validation, so this is an empty query and not a paid
      // embedding call for three spaces.
      await search(aliceToken, orgA, 'q=%20%20%20').expect(400);
    });

    it('rejects an over-long query', async () => {
      await search(
        aliceToken,
        orgA,
        `q=${'a'.repeat(MAX_QUERY_LENGTH + 1)}`,
      ).expect(400);
    });

    it('rejects a limit below one', async () => {
      await search(aliceToken, orgA, `q=${QUERY}&limit=0`).expect(400);
    });

    it('rejects a limit above the maximum', async () => {
      await search(
        aliceToken,
        orgA,
        `q=${QUERY}&limit=${MAX_SEARCH_RESULTS + 1}`,
      ).expect(400);
    });

    it('rejects an unknown parameter', async () => {
      // forbidNonWhitelisted, globally. Worth asserting here because a client
      // guessing `?threshold=0.5` should be told it does not exist rather than
      // quietly getting unfiltered results.
      await search(aliceToken, orgA, `q=${QUERY}&threshold=0.5`).expect(400);
    });
  });
});
