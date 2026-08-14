import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, embedNow, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';
import { EMBEDDING_DIMENSIONS } from '../../src/embeddings/embedding-provider';

const PASSWORD = 'password123';

interface ListedChunk {
  id: string;
  chunkIndex: number;
  content: string;
  tokenCount: number;
}

/**
 * The embedding pipeline, end to end against the real database.
 *
 * Its own spec file for the usual throttler reason — counters are in-memory per
 * app instance, and document writes have per-route ceilings since the M-2 fix.
 *
 * Request budget for this file:
 *   signup            : 3 (alice, bob-via-invite, mallory)   -> 7 spare
 *   POST   /documents : 8 of 20   -> 12 spare
 *   PATCH  /documents : 4 of 40   -> 36 spare
 *   POST   /reembed   : 5, shares the PATCH budget            -> 31 spare
 *   all requests      : ~50 of the global 100
 *
 * Embeddings come from `FakeEmbeddingProvider` (see test-app.ts): deterministic,
 * offline, and carrying no meaning. That is the right trade — these tests are
 * about whether chunks are written, replaced, ordered and scoped to their tenant,
 * none of which depends on the vectors meaning anything. Retrieval quality is not
 * assertable here and is deliberately not attempted.
 */
describe('Embeddings (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();

  const emails = {
    alice: `alice-${suffix}@example.com`,
    bob: `bob-${suffix}@example.com`,
    mallory: `mallory-${suffix}@example.com`,
  };

  let aliceToken: string;
  let orgA: string;
  let bobToken: string;
  let malloryToken: string;
  let orgB: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const DOC = [
    '# Employee Handbook',
    '',
    'Welcome to the company.',
    '',
    '## Payroll',
    '',
    'Timesheets are due on the fifteenth of each month.',
    '',
    '## Holidays',
    '',
    'Twenty-five days of annual leave.',
  ].join('\n');

  const createDoc = async (
    token: string,
    orgId: string,
    content = DOC,
    title = 'Handbook',
  ): Promise<string> => {
    const res = await request(server)
      .post(`/api/v1/orgs/${orgId}/documents`)
      .set(auth(token))
      .send({ title, content })
      .expect(201);
    return res.body.id as string;
  };

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    const aliceRes = await request(server)
      .post('/api/v1/auth/signup')
      .send({
        email: emails.alice,
        password: PASSWORD,
        name: `Alice ${suffix}`,
      })
      .expect(201);
    aliceToken = aliceRes.body.accessToken;

    orgA = (
      await request(server)
        .get('/api/v1/orgs')
        .set(auth(aliceToken))
        .expect(200)
    ).body[0].id;

    const invite = await request(server)
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(auth(aliceToken))
      .send({ email: emails.bob, role: 'MEMBER' })
      .expect(201);

    bobToken = (
      await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.bob,
          password: PASSWORD,
          name: `Bob ${suffix}`,
          invitationToken: invite.body.token,
        })
        .expect(201)
    ).body.accessToken;

    malloryToken = (
      await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.mallory,
          password: PASSWORD,
          name: `Mallory ${suffix}`,
        })
        .expect(201)
    ).body.accessToken;

    orgB = (
      await request(server)
        .get('/api/v1/orgs')
        .set(auth(malloryToken))
        .expect(200)
    ).body[0].id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('embedding a document', () => {
    let docId: string;

    beforeAll(async () => {
      docId = await createDoc(aliceToken, orgA);
      await embedNow(app, docId, orgA);
    });

    it('reports READY and no longer stale', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.embeddingStatus).toBe('READY');
      expect(res.body.stale).toBe(false);
      expect(res.body.chunkCount).toBeGreaterThan(0);
      expect(res.body.totalTokens).toBeGreaterThan(0);
    });

    it('returns chunks in index order, numbered from zero', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      const chunks = res.body.data as ListedChunk[];
      chunks.forEach((chunk, i) => expect(chunk.chunkIndex).toBe(i));
    });

    it('carries the heading path into the embedded text', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      const joined = (res.body.data as ListedChunk[])
        .map((c) => c.content)
        .join('\n');
      // A chunk reading "due on the fifteenth" is unretrievable without knowing
      // what it is about; the heading prefix is what puts the subject back.
      expect(joined).toContain('Employee Handbook › Payroll');
      expect(joined).toContain('Timesheets are due on the fifteenth');
    });

    it('never puts embedding vectors on the wire', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      for (const chunk of res.body.data as Record<string, unknown>[]) {
        expect(chunk).not.toHaveProperty('embedding');
        expect(Object.keys(chunk).sort()).toEqual([
          'chunkIndex',
          'content',
          'createdAt',
          'id',
          'tokenCount',
        ]);
      }
    });

    it('actually stored vectors of the indexed dimensionality', async () => {
      // The API hides the vectors, so this is the only place that can confirm
      // they exist and are the width the HNSW index was built for. A pipeline
      // that wrote chunk rows with a null embedding would pass every assertion
      // above and return nothing from any search.
      const rows = await prisma.$queryRaw<{ dims: number; n: bigint }[]>`
        SELECT vector_dims(embedding) AS dims, count(*) AS n
          FROM chunks
         WHERE "documentId" = ${docId}
         GROUP BY vector_dims(embedding)
      `;

      expect(rows).toHaveLength(1);
      expect(rows[0].dims).toBe(EMBEDDING_DIMENSIONS);
    });

    it('lets any member read the chunks, not just the author', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(bobToken))
        .expect(200);
    });
  });

  describe('tenant isolation', () => {
    let aliceDoc: string;

    beforeAll(async () => {
      aliceDoc = await createDoc(aliceToken, orgA, 'Alice private content.');
      await embedNow(app, aliceDoc, orgA);
    });

    it("reports another org's document chunks as 404, not 403", async () => {
      // 403 would confirm the document exists, which is enough to enumerate
      // another tenant's corpus by id.
      await request(server)
        .get(`/api/v1/orgs/${orgB}/documents/${aliceDoc}/chunks`)
        .set(auth(malloryToken))
        .expect(404);
    });

    it('refuses an outsider who names the correct org', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${aliceDoc}/chunks`)
        .set(auth(malloryToken))
        .expect(403);
    });

    it('stamps every chunk with the owning org', async () => {
      const chunks = await prisma.chunk.findMany({
        where: { documentId: aliceDoc },
        select: { orgId: true },
      });

      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(chunk.orgId).toBe(orgA);
      }
    });

    it("refuses a re-embed of another org's document", async () => {
      await request(server)
        .post(`/api/v1/orgs/${orgB}/documents/${aliceDoc}/reembed`)
        .set(auth(malloryToken))
        .expect(404);
    });
  });

  describe('re-embedding on edit', () => {
    let docId: string;

    beforeAll(async () => {
      docId = await createDoc(aliceToken, orgA, '# One\n\nOriginal content.');
      await embedNow(app, docId, orgA);
    });

    it('marks the document stale the moment the content changes', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${docId}`)
        .set(auth(aliceToken))
        .send({ version: 1, content: '# One\n\nCompletely rewritten content.' })
        .expect(200);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      // The old chunks are still there and still searchable — stale results beat
      // no results — but the API says plainly that they describe older content.
      expect(res.body.stale).toBe(true);
      expect(res.body.embeddingStatus).toBe('PENDING');
    });

    /**
     * The requirement CLAUDE.md calls non-negotiable: no duplicate stale entries
     * after an edit. Replacement, not accumulation.
     */
    it('replaces the old chunks rather than adding to them', async () => {
      await embedNow(app, docId, orgA);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      const joined = (res.body.data as ListedChunk[])
        .map((c) => c.content)
        .join('\n');
      expect(joined).toContain('Completely rewritten content');
      expect(joined).not.toContain('Original content');
      expect(res.body.stale).toBe(false);
    });

    it('does not re-embed a title-only edit', async () => {
      const before = await prisma.chunk.findMany({
        where: { documentId: docId },
        select: { id: true },
        orderBy: { chunkIndex: 'asc' },
      });

      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${docId}`)
        .set(auth(aliceToken))
        .send({ version: 2, title: 'Renamed but not rewritten' })
        .expect(200);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      // Still READY and still the same rows: re-embedding here would spend quota
      // to produce identical vectors and blank the document out of search while
      // it reindexed.
      expect(res.body.stale).toBe(false);
      expect(res.body.embeddingStatus).toBe('READY');
      const after = await prisma.chunk.findMany({
        where: { documentId: docId },
        select: { id: true },
        orderBy: { chunkIndex: 'asc' },
      });
      expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));
    });

    it('removes the chunks when the document is deleted', async () => {
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${docId}`)
        .set(auth(aliceToken))
        .expect(204);

      const remaining = await prisma.chunk.count({
        where: { documentId: docId },
      });
      expect(remaining).toBe(0);
    });
  });

  describe('manual re-embed', () => {
    let docId: string;

    beforeAll(async () => {
      docId = await createDoc(bobToken, orgA, '# Bob\n\nBob wrote this.');
      await embedNow(app, docId, orgA);
    });

    it('accepts the author even though they are only a MEMBER', async () => {
      // The same predicate as editing (D-49), not an admin-only rule: a member
      // who may create and edit should be able to retry the indexing their own
      // edit triggered.
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents/${docId}/reembed`)
        .set(auth(bobToken))
        .expect(202);

      expect(res.body).toEqual({
        documentId: docId,
        embeddingStatus: 'PENDING',
      });
    });

    it('accepts an ADMIN who did not write it', async () => {
      await request(server)
        .post(`/api/v1/orgs/${orgA}/documents/${docId}/reembed`)
        .set(auth(aliceToken))
        .expect(202);
    });

    it('refuses a MEMBER who did not write it', async () => {
      const aliceDoc = await createDoc(
        aliceToken,
        orgA,
        'Alice wrote this one.',
      );

      await request(server)
        .post(`/api/v1/orgs/${orgA}/documents/${aliceDoc}/reembed`)
        .set(auth(bobToken))
        .expect(403);
    });

    it('rebuilds the chunks when run', async () => {
      await embedNow(app, docId, orgA);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.embeddingStatus).toBe('READY');
      expect(res.body.stale).toBe(false);
      expect(res.body.chunkCount).toBeGreaterThan(0);
    });
  });

  describe('documents with nothing to embed', () => {
    /**
     * An empty document must still reach READY with its hash recorded. Leaving it
     * PENDING would make the reconciler rediscover it on every pass, forever.
     */
    it('reaches READY with zero chunks', async () => {
      const docId = await createDoc(aliceToken, orgA, '   ', 'Blank');
      await embedNow(app, docId, orgA);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${docId}/chunks`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.embeddingStatus).toBe('READY');
      expect(res.body.stale).toBe(false);
      expect(res.body.chunkCount).toBe(0);
      expect(res.body.data).toEqual([]);
    });
  });
});
