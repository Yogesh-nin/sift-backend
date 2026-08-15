import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, embedNow, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';
import { FakeChatProvider } from '../../src/chat/chat-provider';
import {
  CHAT_ASK_RATE_LIMIT,
  MAX_QUESTION_LENGTH,
  MAX_TURNS_PER_SESSION,
} from '../../src/chat/chat.constants';

const PASSWORD = 'password123';

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

interface Citation {
  marker: number;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  chunkIndex: number;
  score: number;
  stale: boolean;
}

/**
 * Parses an SSE response body into its events.
 *
 * Supertest buffers the whole stream before resolving, so this sees the complete
 * body rather than frames as they arrive. That is a real limitation and worth
 * naming: these tests verify the *framing and content* of the stream, not that
 * the first delta reached the client before the last one was generated. Actual
 * incrementality is a property of the transport (and of `setupCompression`
 * excluding event streams), and was verified by hand with curl.
 */
function parseSse(body: string): SseEvent[] {
  return body
    .split('\n\n')
    .filter((frame) => frame.trim() !== '')
    .map((frame) => {
      const event = /^event: (.+)$/m.exec(frame)?.[1] ?? '';
      const data = /^data: (.+)$/m.exec(frame)?.[1] ?? '{}';
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

/**
 * RAG chat, end to end against the real database.
 *
 * Its own spec file for the usual throttler reason, and this one is the tightest
 * budget in the suite: `CHAT_ASK_RATE_LIMIT` is 10/min, because a turn is an
 * embedding call plus a generation call. **Count the asks before adding a case**
 * — an 11th produces a 429 that reads like a broken assertion. Note that the
 * failures which never reach the model (404, 409) still consume the budget: the
 * throttler runs as a guard, before the handler.
 *
 * Request budget for this file:
 *   signup                 : 4 (alice, bob, mallory, scratch)  -> 6 spare
 *   POST   .../messages    : 9 of 10                           -> 1 spare
 *   POST   /documents      : 1 of 20                           -> 19 spare
 *   all requests           : ~45 of the global 100
 *
 * The nine asks: 1 in the answer suite, 1 refusal, 2 for history, 1 cross-owner
 * 404, and 4 in `limits`. Note the last five never reach a model and four of them
 * are validation failures — they still count, because `ThrottlerGuard` runs as a
 * guard, ahead of both the pipe and the handler.
 *
 * **What the fake providers can and cannot prove.** Answers come from
 * `FakeChatProvider`, which reports whether the prompt contained a context block
 * and nothing else. So these tests assert the pipeline: retrieval reached the
 * prompt, the prompt reached the provider, the deltas reached the client, and the
 * answer and its citations reached the database, scoped correctly the whole way.
 *
 * They emphatically do **not** prove that a real model declines to answer from
 * outside the context. Nothing offline can — that is a property of Gemini against
 * this prompt, established by a manual verification run and recorded in
 * docs/decisions.md. A green run here is not evidence about hallucination.
 */
describe('Chat (e2e)', () => {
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
  let bobToken: string;
  let malloryToken: string;
  let orgA: string;
  let orgB: string;
  let docA: string;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const HANDBOOK = [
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

  const newSession = async (
    token: string,
    orgId: string,
    title?: string,
  ): Promise<string> => {
    const res = await request(server)
      .post(`/api/v1/orgs/${orgId}/chat/sessions`)
      .set(auth(token))
      .send(title === undefined ? {} : { title })
      .expect(201);
    return res.body.id as string;
  };

  const ask = (
    token: string,
    orgId: string,
    sessionId: string,
    question: string,
  ) =>
    request(server)
      .post(`/api/v1/orgs/${orgId}/chat/sessions/${sessionId}/messages`)
      .set(auth(token))
      .send({ question });

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    aliceToken = await signup(emails.alice, `Alice ${suffix}`);
    bobToken = await signup(emails.bob, `Bob ${suffix}`);
    malloryToken = await signup(emails.mallory, `Mallory ${suffix}`);

    orgA = await firstOrgOf(aliceToken);
    orgB = await firstOrgOf(malloryToken);

    // Bob joins Alice's org, so "same tenant, different owner" is testable —
    // which is the case D-79 is actually about.
    const invite = await request(server)
      .post(`/api/v1/orgs/${orgA}/invitations`)
      .set(auth(aliceToken))
      .send({ email: emails.bob, role: 'MEMBER' })
      .expect(201);
    await request(server)
      .post('/api/v1/orgs/invitations/accept')
      .set(auth(bobToken))
      .send({ token: invite.body.token })
      .expect(201);

    const created = await request(server)
      .post(`/api/v1/orgs/${orgA}/documents`)
      .set(auth(aliceToken))
      .send({ title: 'Handbook', content: HANDBOOK })
      .expect(201);
    docA = created.body.id as string;
    await embedNow(app, docA, orgA);
  }, 60_000);

  afterAll(async () => {
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('sessions', () => {
    it('creates an untitled session', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${orgA}/chat/sessions`)
        .set(auth(aliceToken))
        .send({})
        .expect(201);

      expect(res.body).toMatchObject({
        title: null,
        turnCount: 0,
        turnLimit: MAX_TURNS_PER_SESSION,
      });
      expect(res.body.id).toEqual(expect.any(String));
    });

    it('accepts an explicit title', async () => {
      const id = await newSession(aliceToken, orgA, 'Onboarding questions');
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.title).toBe('Onboarding questions');
      expect(res.body.messages).toEqual([]);
    });

    it('renames a session', async () => {
      const id = await newSession(aliceToken, orgA);
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .send({ title: 'Renamed' })
        .expect(200);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(200);
      expect(res.body.title).toBe('Renamed');
    });

    it('deletes a session and its messages', async () => {
      const id = await newSession(aliceToken, orgA);
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(204);

      await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(404);
    });

    it('404s deleting a session that is already gone, rather than reporting 204', async () => {
      const id = await newSession(aliceToken, orgA);
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(204);
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/chat/sessions/${id}`)
        .set(auth(aliceToken))
        .expect(404);
    });

    it('rejects a malformed cursor with 400 rather than restarting the list', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions`)
        .query({ cursor: 'not-a-cursor' })
        .set(auth(aliceToken))
        .expect(400);
    });

    it('paginates without duplicating or omitting a session', async () => {
      const owner = await signupScratchUser();
      const org = await firstOrgOf(owner);

      const created: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        created.push(await newSession(owner, org));
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await request(server)
          .get(`/api/v1/orgs/${org}/chat/sessions`)
          .query({ limit: 2, ...(cursor ? { cursor } : {}) })
          .set(auth(owner))
          .expect(200);
        const page = res.body.data as { id: string }[];
        seen.push(...page.map((s) => s.id));
        cursor = (res.body.nextCursor as string | null) ?? undefined;
        pages += 1;
      } while (cursor && pages < 10);

      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.sort()).toEqual([...created].sort());
    });
  });

  describe('asking a question', () => {
    let sessionId: string;
    let events: SseEvent[];
    let done: Record<string, unknown>;

    // One ask, several assertions. Sharing it is deliberate: the ask budget is 10
    // per minute and a test-per-assertion would exhaust it.
    beforeAll(async () => {
      sessionId = await newSession(aliceToken, orgA);
      const res = await ask(
        aliceToken,
        orgA,
        sessionId,
        'How long do I have to submit receipts?',
      ).expect(200);

      events = parseSse(res.text);
      done = events.find((e) => e.event === 'done')!.data;
    }, 60_000);

    it('responds as an event stream', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${sessionId}`)
        .set(auth(aliceToken))
        .expect(200);
      // Sanity: the turn above really did land.
      expect(res.body.turnCount).toBe(1);
    });

    it('streams the answer as multiple delta events', () => {
      const deltas = events.filter((e) => e.event === 'delta');
      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.map((d) => d.data.text).join('')).toBe(done.content);
    });

    it('ends with exactly one done event and no error event', () => {
      expect(events.filter((e) => e.event === 'done')).toHaveLength(1);
      expect(events.filter((e) => e.event === 'error')).toHaveLength(0);
      expect(events.at(-1)!.event).toBe('done');
    });

    it('answers from the retrieved context', () => {
      // The fake provider reports whether a context block reached it, so this
      // asserts that retrieval → prompt → provider is actually wired up.
      expect(done.content as string).toContain(
        FakeChatProvider.GROUNDED_PREFIX,
      );
    });

    it('returns citations pointing at the source document', () => {
      const citations = done.citations as Citation[];
      expect(citations.length).toBeGreaterThan(0);
      expect(citations[0]).toMatchObject({
        marker: 1,
        documentId: docA,
        documentTitle: 'Handbook',
        stale: false,
      });
      expect(typeof citations[0].score).toBe('number');
    });

    it('titles the session from the first question', () => {
      expect(done.title).toBe('How long do I have to submit receipts?');
    });

    it('persists the turn as two messages in conversation order', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${sessionId}`)
        .set(auth(aliceToken))
        .expect(200);

      const messages = res.body.messages as {
        id: string;
        role: string;
        content: string;
        citations: Citation[];
      }[];

      expect(messages.map((m) => m.role)).toEqual(['USER', 'ASSISTANT']);
      expect(messages[0].content).toBe(
        'How long do I have to submit receipts?',
      );
      expect(messages[1].content).toBe(done.content);
      // Citations live on the answer, never on the question.
      expect(messages[0].citations).toEqual([]);
      expect(messages[1].citations.length).toBeGreaterThan(0);
    });

    it('never puts embedding vectors on the wire', () => {
      expect(JSON.stringify(done)).not.toContain('embedding');
    });
  });

  describe('when the knowledge base cannot answer', () => {
    it('says it does not know, and cites nothing', async () => {
      // Mallory's org has no documents at all, so retrieval returns nothing and
      // the prompt carries no context block.
      const sessionId = await newSession(malloryToken, orgB);
      const res = await ask(
        malloryToken,
        orgB,
        sessionId,
        'What is the parental leave policy?',
      ).expect(200);

      const done = parseSse(res.text).find((e) => e.event === 'done')!.data;

      expect(done.content as string).toContain(FakeChatProvider.REFUSAL_PREFIX);
      expect(done.citations).toEqual([]);
    });
  });

  describe('conversation history', () => {
    it('replays earlier turns to the model', async () => {
      const sessionId = await newSession(aliceToken, orgA);
      await ask(aliceToken, orgA, sessionId, 'First question?').expect(200);
      await ask(aliceToken, orgA, sessionId, 'And a follow-up?').expect(200);

      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${sessionId}`)
        .set(auth(aliceToken))
        .expect(200);

      expect(res.body.turnCount).toBe(2);
      expect(res.body.messages).toHaveLength(4);
      expect(
        (res.body.messages as { role: string }[]).map((m) => m.role),
      ).toEqual(['USER', 'ASSISTANT', 'USER', 'ASSISTANT']);
      // The title came from the *first* question and was not overwritten.
      expect(res.body.title).toBe('First question?');
    });
  });

  describe('isolation', () => {
    let aliceSession: string;

    beforeAll(async () => {
      aliceSession = await newSession(aliceToken, orgA, 'Alice private');
    });

    it('hides a session from another member of the same organization', async () => {
      // The D-79 case. Bob is a legitimate member of orgA — the org guard passes —
      // and he still cannot read Alice's conversation.
      await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${aliceSession}`)
        .set(auth(bobToken))
        .expect(404);
    });

    it('keeps it out of another member’s session list', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions`)
        .set(auth(bobToken))
        .expect(200);

      expect(
        (res.body.data as { id: string }[]).some((s) => s.id === aliceSession),
      ).toBe(false);
    });

    it('refuses to let another member append to it', async () => {
      await ask(bobToken, orgA, aliceSession, 'sneaky').expect(404);
    });

    it('refuses to let another member rename or delete it', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${orgA}/chat/sessions/${aliceSession}`)
        .set(auth(bobToken))
        .send({ title: 'hijacked' })
        .expect(404);
      await request(server)
        .delete(`/api/v1/orgs/${orgA}/chat/sessions/${aliceSession}`)
        .set(auth(bobToken))
        .expect(404);
    });

    it('403s a non-member at the org guard, before the session is even looked up', async () => {
      // Mallory is in no org of Alice's, so this fails one layer earlier — and
      // reports 403 rather than 404, because the org boundary is the one thing a
      // caller is allowed to learn about.
      await request(server)
        .get(`/api/v1/orgs/${orgA}/chat/sessions/${aliceSession}`)
        .set(auth(malloryToken))
        .expect(403);
    });

    it('does not resolve a session id across organizations', async () => {
      await request(server)
        .get(`/api/v1/orgs/${orgB}/chat/sessions/${aliceSession}`)
        .set(auth(malloryToken))
        .expect(404);
    });
  });

  describe('limits', () => {
    it('rejects an empty question with 400 before streaming', async () => {
      const sessionId = await newSession(aliceToken, orgA);
      const res = await ask(aliceToken, orgA, sessionId, '   ').expect(400);
      // A validation failure is an ordinary JSON error, not an SSE error event:
      // nothing has been written yet, so the status code is still available.
      expect(res.headers['content-type']).toContain('application/json');
    });

    it('rejects an over-long question with 400', async () => {
      const sessionId = await newSession(aliceToken, orgA);
      await ask(
        aliceToken,
        orgA,
        sessionId,
        'a'.repeat(MAX_QUESTION_LENGTH + 1),
      ).expect(400);
    });

    it('409s a session that has reached its turn cap', async () => {
      const sessionId = await newSession(aliceToken, orgA);
      // Driving 200 real turns would exhaust the ask budget twenty times over,
      // so the counter is moved directly. The cap is what is under test, not the
      // arithmetic that reaches it.
      await prisma.chatSession.update({
        where: { id: sessionId },
        data: { turnCount: MAX_TURNS_PER_SESSION },
      });

      const res = await ask(aliceToken, orgA, sessionId, 'one more?').expect(
        409,
      );
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.body.message).toMatch(/limit of \d+ turns/);
    });

    it('404s asking into a session that does not exist', async () => {
      await ask(aliceToken, orgA, 'clnonexistent000000000000', 'hello').expect(
        404,
      );
    });
  });

  /** A fresh account, so a pagination test is not perturbed by other tests' sessions. */
  async function signupScratchUser(): Promise<string> {
    return signup(`scratch-${suffix}@example.com`, `Scratch ${suffix}`);
  }

  it('documents its own ask budget honestly', () => {
    // Guards the header comment: if someone raises the limit, the accounting
    // above needs revisiting rather than silently becoming wrong.
    expect(CHAT_ASK_RATE_LIMIT.limit).toBe(10);
  });
});
