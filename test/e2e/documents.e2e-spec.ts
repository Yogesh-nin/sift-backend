import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';
import { hashContent } from '../../src/documents/content-hash';
import {
  MAX_CONTENT_LENGTH,
  MAX_TITLE_LENGTH,
} from '../../src/documents/documents.constants';

const PASSWORD = 'password123';

/**
 * The fields these assertions read off a list entry. `res.body` is `any`, so
 * naming the shape is what keeps the callbacks below type-checked rather than
 * silently propagating `any` through every `.map()`.
 */
interface ListedDocument {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Document CRUD, end to end against the real database.
 *
 * Its own spec file for the usual reason: throttler counters are in-memory per
 * app instance, so a suite sharing a file with another can silently exhaust its
 * budget and fail with 429s that look like real bugs.
 *
 * Request budget for this file — global 100/min, signup 10/min, and since the
 * audit's M-2 fix, document writes have their own per-route ceilings:
 *   signup            : 3 (alice, bob-via-invite, mallory)   -> 7 spare
 *   login             : 0
 *   POST   /documents : 12 of 20  -> 8 spare
 *   PATCH  /documents : 12 of 40  -> 28 spare
 *   all requests      : ~70 of the global 100 — count before adding
 *
 * Those two ceilings are the tight ones now. A suite that quietly drifts over
 * them fails with a 429 that reads like a broken assertion rather than a budget.
 *
 * Bob signs up *with an invitation token*, which both puts him in Alice's org as
 * a MEMBER and verifies his address (holding a token mailed to it is proof), so
 * this suite needs no verify-email round trips at all.
 *
 * **Cleanup caveat**: orgs are deleted by `name contains suffix`, and org names
 * are derived from the user's `name` at signup (D-40) — so every signup payload
 * here must carry the suffix in `name` or it leaks organization rows.
 */
describe('Documents (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();

  const emails = {
    alice: `alice-${suffix}@example.com`,
    bob: `bob-${suffix}@example.com`,
    mallory: `mallory-${suffix}@example.com`,
  };

  /** Alice OWNs orgA; Bob is a MEMBER of it. Mallory OWNs an unrelated orgB. */
  let aliceToken: string;
  let aliceUserId: string;
  let orgA: string;
  let bobToken: string;
  let malloryToken: string;
  let orgB: string;

  /** A document Alice wrote in orgA — the subject of most cross-org and permission cases. */
  let aliceDocId: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    aliceUserId = aliceRes.body.user.id;

    const orgs = await request(server)
      .get('/api/v1/orgs')
      .set(auth(aliceToken))
      .expect(200);
    orgA = orgs.body[0].id;

    const invite = await request(server)
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(auth(aliceToken))
      .send({ email: emails.bob, role: 'MEMBER' })
      .expect(201);

    const bobRes = await request(server)
      .post('/api/v1/auth/signup')
      .send({
        email: emails.bob,
        password: PASSWORD,
        name: `Bob ${suffix}`,
        invitationToken: invite.body.token,
      })
      .expect(201);
    bobToken = bobRes.body.accessToken;

    const malloryRes = await request(server)
      .post('/api/v1/auth/signup')
      .send({
        email: emails.mallory,
        password: PASSWORD,
        name: `Mallory ${suffix}`,
      })
      .expect(201);
    malloryToken = malloryRes.body.accessToken;

    const malloryOrgs = await request(server)
      .get('/api/v1/orgs')
      .set(auth(malloryToken))
      .expect(200);
    orgB = malloryOrgs.body[0].id;
  });

  afterAll(async () => {
    // Deleting orgs cascades memberships, invitations, documents and chunks.
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('create and read', () => {
    it('creates a document and returns it fully', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Onboarding', content: '# Onboarding\n\nStep one.' })
        .expect(201);

      expect(res.body).toMatchObject({
        title: 'Onboarding',
        content: '# Onboarding\n\nStep one.',
        version: 1,
        // A new document has no chunks yet, and says so.
        embeddingStatus: 'PENDING',
      });
      expect(res.body.createdBy.id).toBe(aliceUserId);
      // Nobody has edited it, and the API says so rather than repeating the author.
      expect(res.body.updatedBy).toBeNull();

      aliceDocId = res.body.id;
    });

    /**
     * Regression test for a bug that shipped and survived a full test suite.
     *
     * D-59 moved these timestamps under a database trigger that called
     * `clock_timestamp()` directly. That returns a `timestamptz`, and storing it in
     * a `timestamp without time zone` column converts it to the *server's local*
     * time — while Prisma reads the column as UTC. Every document timestamp the API
     * returned was therefore off by the server's UTC offset: measured at exactly
     * +5.5 hours on a Postgres running Asia/Calcutta.
     *
     * Nothing caught it because the error was a constant applied to every row.
     * Ordering stayed perfectly self-consistent, keyset pagination worked, and
     * every existing assertion compared rows against each other rather than against
     * a clock outside the system. **That is the only way to catch this class of
     * bug**, so this test does exactly that and nothing else.
     */
    it('reports timestamps on the real clock, not the server local one', async () => {
      const before = Date.now();
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Clock check', content: 'now' })
        .expect(201);
      const after = Date.now();

      const createdAt = new Date(res.body.createdAt as string).getTime();
      const updatedAt = new Date(res.body.updatedAt as string).getTime();

      // Generous either side for a slow CI box, but far tighter than any real
      // timezone offset — the smallest of which is 15 minutes.
      const tolerance = 60_000;
      expect(createdAt).toBeGreaterThan(before - tolerance);
      expect(createdAt).toBeLessThan(after + tolerance);
      expect(updatedAt).toBeGreaterThan(before - tolerance);
      expect(updatedAt).toBeLessThan(after + tolerance);

      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${res.body.id}`)
        .set(auth(aliceToken))
        .expect(204);
    });

    it('never puts the author password hash on the wire', async () => {
      // D-08 escaped through an unconverted user object once already; an
      // `include: { createdBy: true }` here would do it again.
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.createdBy).not.toHaveProperty('passwordHash');
      const author = res.body.createdBy as Record<string, unknown>;
      expect(Object.keys(author).sort()).toEqual(['email', 'id', 'name']);
    });

    it('projects the editor through the same three fields as the author', async () => {
      // `updatedBy` is a second User relation, which means a second chance to
      // serialize a password hash. Same projection, asserted separately.
      const created = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Edited once', content: 'v1' })
        .expect(201);

      const updated = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .send({ version: 1, content: 'v2' })
        .expect(200);

      expect(updated.body.updatedBy.id).toBe(aliceUserId);
      expect(Object.keys(updated.body.updatedBy as object).sort()).toEqual([
        'email',
        'id',
        'name',
      ]);
    });

    it('omits content from the list, but not from the detail view', async () => {
      const list = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .expect(200);

      const entry = (list.body.data as ListedDocument[]).find(
        (d) => d.id === aliceDocId,
      );
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty('content');
      expect(entry.title).toBe('Onboarding');
    });

    it('404s for a document id that does not exist', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/doc-does-not-exist`)
        .set(auth(aliceToken))
        .expect(404);
    });
  });

  /**
   * The milestone's actual acceptance criterion, and the project's
   * non-negotiable rule. Note what is asserted: a foreign document is **404**,
   * never 403 — a 403 would confirm the document exists, which is itself a leak.
   */
  describe('cross-org isolation', () => {
    it("does not show org A's documents in org B's list", async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgB}/documents`)
        .set(auth(malloryToken))
        .expect(200);

      expect(
        (res.body.data as ListedDocument[]).map((d) => d.id),
      ).not.toContain(aliceDocId);
    });

    it("404s when reading org A's document through org B", async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgB}/documents/${aliceDocId}`)
        .set(auth(malloryToken))
        .expect(404);
    });

    it("404s when updating org A's document through org B", async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgB}/documents/${aliceDocId}`)
        .set(auth(malloryToken))
        .send({ version: 1, title: 'Owned' })
        .expect(404);
    });

    it("404s when deleting org A's document through org B", async () => {
      await request(server)
        .delete(`/api/v1/orgs/${orgB}/documents/${aliceDocId}`)
        .set(auth(malloryToken))
        .expect(404);
    });

    it("403s when naming org A's id directly, without membership", async () => {
      // The other half: guessing the *org* id doesn't help either, because
      // OrgMembershipGuard re-checks membership against the DB on every request.
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(malloryToken))
        .expect(403);
    });

    it('leaves the document intact after all of that', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .expect(200);
    });
  });

  describe('who may write', () => {
    let bobDocId: string;

    it('lets a MEMBER create a document', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(bobToken))
        .send({ title: 'Bob notes', content: 'mine' })
        .expect(201);

      bobDocId = res.body.id;
    });

    it('lets a MEMBER edit their own document', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${bobDocId}`)
        .set(auth(bobToken))
        .send({ version: 1, title: 'Bob notes (edited)' })
        .expect(200);
    });

    it("403s a MEMBER editing someone else's document", async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(bobToken))
        .send({ version: 1, title: 'Hijacked' })
        .expect(403);
    });

    it("403s a MEMBER deleting someone else's document", async () => {
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(bobToken))
        .expect(403);
    });

    it("lets an OWNER edit a MEMBER's document", async () => {
      // The elevated-role half of the rule — what makes moderation possible.
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${bobDocId}`)
        .set(auth(aliceToken))
        .send({ version: 2, title: 'Bob notes (moderated)' })
        .expect(200);
    });
  });

  describe('optimistic concurrency', () => {
    it('increments version on a successful update', async () => {
      const res = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ version: 1, title: 'Onboarding v2' })
        .expect(200);

      expect(res.body.version).toBe(2);
      expect(res.body.title).toBe('Onboarding v2');
    });

    it('409s a second writer working from the version they read', async () => {
      // Exactly the lost update this exists to prevent: version 1 was current
      // when this writer loaded the page, and no longer is.
      const res = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ version: 1, content: 'a concurrent rewrite' })
        .expect(409);

      expect(res.body.message).toMatch(/modified since/i);
      // The client's next move is to show the user what it is *now* and offer to
      // retry against it. Without this it would need another GET to find out.
      expect(res.body.details.currentVersion).toBe(2);
      expect(res.body.details.updatedAt).toEqual(expect.any(String));
    });

    it('did not apply the rejected write', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.content).not.toBe('a concurrent rewrite');
      expect(res.body.version).toBe(2);
    });

    it('400s an update with no version at all', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ title: 'No version supplied' })
        .expect(400);
    });
  });

  /**
   * "Don't skip the re-embedding step when a document is edited" is a
   * non-negotiable in CLAUDE.md — and so, symmetrically, is not re-embedding a
   * document that didn't change, which would burn a Gemini call and drop the
   * document out of search while it reindexes.
   */
  describe('embedding staleness', () => {
    /** Stand in for M3's worker having finished: mark the current content indexed. */
    async function markIndexed(documentId: string) {
      const doc = await prisma.document.findUniqueOrThrow({
        where: { id: documentId },
      });
      await prisma.document.update({
        where: { id: documentId },
        data: {
          embeddingStatus: 'READY',
          embeddedContentHash: hashContent(doc.content),
        },
      });
      return doc;
    }

    it('resets to PENDING when the content actually changes', async () => {
      const before = await markIndexed(aliceDocId);

      const res = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ version: before.version, content: 'genuinely new text' })
        .expect(200);

      expect(res.body.embeddingStatus).toBe('PENDING');

      // The record of what was actually embedded survives, which is what makes
      // contentHash != embeddedContentHash mean "stale" rather than "unknown".
      const row = await prisma.document.findUniqueOrThrow({
        where: { id: aliceDocId },
      });
      expect(row.embeddedContentHash).toBe(hashContent(before.content));
      expect(row.contentHash).toBe(hashContent('genuinely new text'));
    });

    it('stays READY when only the title changes', async () => {
      const before = await markIndexed(aliceDocId);

      const res = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ version: before.version, title: 'Renamed only' })
        .expect(200);

      expect(res.body.embeddingStatus).toBe('READY');
      expect(res.body.title).toBe('Renamed only');
    });

    it('stays READY when identical content is resent', async () => {
      // A client that PATCHes the whole document on every save would otherwise
      // re-embed on every keystroke-save that changed nothing.
      const before = await markIndexed(aliceDocId);

      const res = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${aliceDocId}`)
        .set(auth(aliceToken))
        .send({ version: before.version, content: before.content })
        .expect(200);

      expect(res.body.embeddingStatus).toBe('READY');
    });
  });

  describe('pagination', () => {
    const titles = ['page-1', 'page-2', 'page-3', 'page-4', 'page-5'];

    beforeAll(async () => {
      for (const title of titles) {
        await request(server)
          .post(`/api/v1/orgs/${orgA}/documents`)
          .set(auth(aliceToken))
          .send({ title, content: title })
          .expect(201);
      }
    });

    it('walks every document exactly once across pages', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const res: request.Response = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ limit: 2, ...(cursor ? { cursor } : {}) })
          .set(auth(aliceToken))
          .expect(200);

        seen.push(...(res.body.data as ListedDocument[]).map((d) => d.id));
        cursor = res.body.nextCursor as string | null;
        pages += 1;
        expect(pages).toBeLessThan(10); // guard against a cursor that never advances
      } while (cursor);

      // No duplicates and no omissions — the property offset pagination loses
      // under concurrent inserts, and the tiebreaker earns its keep when several
      // documents share a creation millisecond.
      expect(new Set(seen).size).toBe(seen.length);

      const total = await prisma.document.count({ where: { orgId: orgA } });
      expect(seen.length).toBe(total);
    });

    it('returns newest first', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ limit: 3 })
        .set(auth(aliceToken))
        .expect(200);

      const dates = (res.body.data as ListedDocument[]).map((d) =>
        new Date(d.createdAt).getTime(),
      );
      expect([...dates].sort((a, b) => b - a)).toEqual(dates);
    });

    it('400s a malformed cursor instead of silently restarting', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ cursor: 'not-a-real-cursor' })
        .set(auth(aliceToken))
        .expect(400);
    });

    it('400s a limit above the maximum', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ limit: 1000 })
        .set(auth(aliceToken))
        .expect(400);
    });
  });

  describe('title search', () => {
    it('matches a title substring, case-insensitively', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ q: 'PAGE-' })
        .set(auth(aliceToken))
        .expect(200);

      const titles = (res.body.data as ListedDocument[]).map((d) => d.title);
      expect(titles.length).toBeGreaterThanOrEqual(5);
      expect(titles.every((t) => t.toLowerCase().includes('page-'))).toBe(true);
    });

    it('does not search across organizations', async () => {
      // The search predicate is an *additional* filter, never a replacement for
      // the tenant one — the failure mode this guards is a `where` that got
      // rebuilt around `q` and dropped `orgId`.
      const res = await request(server)
        .get(`/api/v1/orgs/${orgB}/documents`)
        .query({ q: 'page-' })
        .set(auth(malloryToken))
        .expect(200);

      expect(res.body.data).toHaveLength(0);
    });

    it('treats a whitespace-only query as no filter at all', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ q: '   ' })
        .set(auth(aliceToken))
        .expect(200);

      expect((res.body.data as ListedDocument[]).length).toBeGreaterThan(0);
    });

    it('400s a query longer than the longest possible title', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ q: 'x'.repeat(MAX_TITLE_LENGTH + 1) })
        .set(auth(aliceToken))
        .expect(400);
    });

    /**
     * Audit finding M-1. Prisma's `contains` interpolates the term into a LIKE
     * pattern without escaping it, so `%` and `_` were live wildcards: searching
     * for either returned the organization's whole document list, and an honest
     * search for `100%` or `snake_case` matched rows containing neither.
     */
    describe('LIKE metacharacters are literal (M-1)', () => {
      beforeAll(async () => {
        await request(server)
          .post(`/api/v1/orgs/${orgA}/documents`)
          .set(auth(aliceToken))
          .send({ title: '100% uptime and snake_case', content: 'x' })
          .expect(201);
      });

      it('does not treat % as "match everything"', async () => {
        const res = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ q: '%' })
          .set(auth(aliceToken))
          .expect(200);

        const titles = (res.body.data as ListedDocument[]).map((d) => d.title);
        expect(titles).toEqual(['100% uptime and snake_case']);
      });

      it('does not treat _ as "match any character"', async () => {
        const res = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ q: '_' })
          .set(auth(aliceToken))
          .expect(200);

        const titles = (res.body.data as ListedDocument[]).map((d) => d.title);
        expect(titles).toEqual(['100% uptime and snake_case']);
      });

      it('finds a title by a term that contains a metacharacter', async () => {
        const res = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ q: '100% uptime' })
          .set(auth(aliceToken))
          .expect(200);

        expect(res.body.data).toHaveLength(1);
      });

      it('matches nothing for a pattern that is only wildcards', async () => {
        // Unescaped this was `%%\_%%` — every row. Escaped it is a search for the
        // literal three characters, which no title contains.
        const res = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ q: '%_%' })
          .set(auth(aliceToken))
          .expect(200);

        expect(res.body.data).toHaveLength(0);
      });
    });
  });

  describe('sort order', () => {
    it('orders by last update when asked', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ sort: 'updated', limit: 5 })
        .set(auth(aliceToken))
        .expect(200);

      const dates = (res.body.data as ListedDocument[]).map((d) =>
        new Date(d.updatedAt).getTime(),
      );
      expect([...dates].sort((a, b) => b - a)).toEqual(dates);
    });

    it('400s a cursor replayed against the other ordering', async () => {
      // The whole reason the sort lives inside the cursor. Reinterpreting a
      // position from one ordering under another still returns rows — just the
      // wrong ones, skipping some and repeating others, with no error anywhere.
      const first = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ limit: 1 })
        .set(auth(aliceToken))
        .expect(200);

      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ limit: 1, sort: 'updated', cursor: first.body.nextCursor })
        .set(auth(aliceToken))
        .expect(400);
    });

    it('400s an unknown sort name rather than falling back to the default', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents`)
        .query({ sort: 'sideways' })
        .set(auth(aliceToken))
        .expect(400);
    });

    it('walks every document exactly once under the updated ordering too', async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;

      do {
        const res: request.Response = await request(server)
          .get(`/api/v1/orgs/${orgA}/documents`)
          .query({ limit: 3, sort: 'updated', ...(cursor ? { cursor } : {}) })
          .set(auth(aliceToken))
          .expect(200);

        seen.push(...(res.body.data as ListedDocument[]).map((d) => d.id));
        cursor = res.body.nextCursor as string | null;
        pages += 1;
        expect(pages).toBeLessThan(15);
      } while (cursor);

      expect(new Set(seen).size).toBe(seen.length);
      const total = await prisma.document.count({ where: { orgId: orgA } });
      expect(seen.length).toBe(total);
    });
  });

  describe('organization counts', () => {
    it('reports a document count a paginated client could not compute', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}`)
        .set(auth(aliceToken))
        .expect(200);

      const total = await prisma.document.count({ where: { orgId: orgA } });
      expect(res.body.documentCount).toBe(total);
      expect(res.body.memberCount).toBe(2); // Alice and Bob
      expect(res.body.documentLimit).toBeGreaterThan(0);
    });

    it('is readable by a MEMBER, not just admins', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}`)
        .set(auth(bobToken))
        .expect(200);
    });

    it("403s a non-member asking for another org's counts", async () => {
      // Counts are a small leak but a real one: document volume is business
      // intelligence about another tenant.
      await request(server)
        .get(`/api/v1/orgs/${orgA}`)
        .set(auth(malloryToken))
        .expect(403);
    });
  });

  describe('size limits', () => {
    it('accepts a maximum-length ASCII document', async () => {
      const content = 'x'.repeat(MAX_CONTENT_LENGTH);

      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'A very long document', content })
        .expect(201);

      expect(res.body.content).toHaveLength(MAX_CONTENT_LENGTH);
    });

    it('applies the character limit by characters, not by bytes', async () => {
      // The case that motivated raising JSON_BODY_LIMIT, and it is not the one
      // you'd guess. A maximum-length ASCII document is ~100kB and slips under
      // Express's 102,400-byte default; 50,000 Japanese characters — half the
      // documented limit — is ~150kB and did not. The default therefore capped
      // documents *by language*, and reported it as a bare 413 that said nothing
      // about the document at all.
      const content = '日'.repeat(MAX_CONTENT_LENGTH / 2);
      expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(100 * 1024);

      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: '日本語ドキュメント', content })
        .expect(201);

      expect(res.body.content).toHaveLength(MAX_CONTENT_LENGTH / 2);
    });

    it('rejects oversize content as a 400 naming the field, not a parser-level 413', async () => {
      // JSON_BODY_LIMIT sits above MAX_CONTENT_LENGTH precisely so this request
      // reaches class-validator and gets a usable message.
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({
          title: 'Too long',
          content: 'x'.repeat(MAX_CONTENT_LENGTH + 1),
        })
        .expect(400);

      expect(JSON.stringify(res.body.message)).toMatch(/content/);
    });

    it('rejects an oversize title', async () => {
      await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'x'.repeat(MAX_TITLE_LENGTH + 1), content: 'short' })
        .expect(400);
    });
  });

  describe('delete', () => {
    it('deletes a document and then reports it missing', async () => {
      const created = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Temporary', content: 'delete me' })
        .expect(201);

      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .expect(204);

      await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .expect(404);
    });

    it('404s a second delete rather than reporting success (L-2)', async () => {
      // Audit finding L-2: `deleteMany`'s count was not inspected, so a delete
      // that removed nothing still answered 204. That is the same "zero rows
      // written" case `update` goes to real trouble to distinguish, and it should
      // not be reported differently here.
      const created = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Deleted twice', content: 'x' })
        .expect(201);

      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .expect(204);

      await request(server)
        .delete(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .expect(404);
    });
  });

  /**
   * Audit finding M-3. Both ordering columns used to be bound parameters sent by
   * the Node process, so the keyset walk was ordered by whichever replica served
   * the write. A database trigger now owns them.
   *
   * The API cannot show which clock produced a value, so what is asserted here is
   * the behaviour the trigger guarantees and the application never did: a client
   * cannot dictate these, and `createdAt` cannot move.
   */
  describe('timestamps are the database’s (M-3)', () => {
    it('keeps createdAt fixed across an edit, and advances updatedAt', async () => {
      const created = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Timestamped', content: 'first' })
        .expect(201);

      const edited = await request(server)
        .patch(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .send({ version: created.body.version, content: 'second' })
        .expect(200);

      const before = created.body as ListedDocument;
      const after = edited.body as ListedDocument;

      expect(after.createdAt).toBe(before.createdAt);
      expect(new Date(after.updatedAt).getTime()).toBeGreaterThan(
        new Date(before.createdAt).getTime(),
      );
    });

    it('ignores timestamps supplied by the client', async () => {
      // `forbidNonWhitelisted` already rejects these at the DTO, which is the
      // first line of defence; the trigger is the second, and this asserts the
      // pair rather than either alone.
      await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({
          title: 'Backdated',
          content: 'x',
          createdAt: '2001-01-01T00:00:00.000Z',
        })
        .expect(400);
    });
  });

  /**
   * Audit finding M-4. Responses were sent uncompressed; document bodies are up
   * to 100,000 characters of highly compressible markdown.
   */
  describe('compression (M-4)', () => {
    it('compresses a large document response', async () => {
      const created = await request(server)
        .post(`/api/v1/orgs/${orgA}/documents`)
        .set(auth(aliceToken))
        .send({ title: 'Compressible', content: 'lorem ipsum '.repeat(2000) })
        .expect(201);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/documents/${created.body.id}`)
        .set(auth(aliceToken))
        .set('Accept-Encoding', 'gzip')
        .expect(200);

      expect(res.headers['content-encoding']).toBe('gzip');
      // supertest transparently decodes, so the body is still readable.
      expect(res.body.title).toBe('Compressible');
    });

    it('does not compress responses carrying tokens', async () => {
      // BREACH needs a compressed response that holds a secret *and* reflects
      // attacker-influenced input. Auth responses hold the secret, so they are
      // excluded rather than relied upon never to gain the third property.
      const res = await request(server)
        .post('/api/v1/auth/refresh')
        .set('Accept-Encoding', 'gzip')
        .send({ refreshToken: 'definitely-not-a-valid-token' });

      expect(res.headers['content-encoding']).toBeUndefined();
    });
  });
});
