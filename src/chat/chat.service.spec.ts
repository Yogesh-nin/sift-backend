import { ConflictException, NotFoundException } from '@nestjs/common';
import { ChatService } from './chat.service';
import { PrismaService } from '../prisma/prisma.service';
import { SearchService } from '../search/search.service';
import { ChatProvider, type ChatRequest } from './chat-provider';
import { MAX_TURNS_PER_SESSION, RAG_CHUNK_LIMIT } from './chat.constants';
import { CONTEXT_OPEN_TAG } from './chat-provider';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const USER = 'user-1';
const OTHER_USER = 'user-2';
const SESSION = 'session-1';

/** A search hit shaped as SearchService returns it. */
const hit = (overrides: Record<string, unknown> = {}) => ({
  id: 'chunk-1',
  score: 0.72,
  chunkIndex: 0,
  content: 'Expenses are reimbursed monthly.',
  tokenCount: 12,
  document: { id: 'doc-1', title: 'Handbook', stale: false },
  ...overrides,
});

/** Collects the request the provider was handed, and streams a fixed answer. */
class RecordingProvider extends ChatProvider {
  readonly model = 'recording';
  request?: ChatRequest;
  answer = 'Monthly. [1]';

  // eslint-disable-next-line @typescript-eslint/require-await
  async *streamAnswer(request: ChatRequest): AsyncIterable<string> {
    this.request = request;
    for (const piece of this.answer.split(' ')) {
      yield `${piece} `;
    }
  }
}

describe('ChatService', () => {
  let service: ChatService;
  let provider: RecordingProvider;
  let searchSpy: jest.Mock;

  let sessionRow: Record<string, unknown> | null;
  let transactionArgs: unknown[];

  let prisma: {
    chatSession: {
      create: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
      deleteMany: jest.Mock;
      update: jest.Mock;
    };
    message: { findMany: jest.Mock; create: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    sessionRow = {
      id: SESSION,
      title: null,
      turnCount: 0,
      createdAt: new Date('2026-08-15T10:00:00Z'),
      updatedAt: new Date('2026-08-15T10:00:00Z'),
    };
    transactionArgs = [];

    prisma = {
      chatSession: {
        create: jest.fn(() => Promise.resolve(sessionRow)),
        // `messages` is always present in the real result, because every
        // `getSession` query selects it. Defaulting it here keeps fixtures honest
        // about the shape Prisma actually returns.
        findFirst: jest.fn(() =>
          Promise.resolve(sessionRow && { ...sessionRow, messages: [] }),
        ),
        findMany: jest.fn(() => Promise.resolve([])),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
        deleteMany: jest.fn(() => Promise.resolve({ count: 1 })),
        update: jest.fn((args: unknown) => ({ __update: args })),
      },
      message: {
        findMany: jest.fn(() => Promise.resolve([])),
        create: jest.fn((args: unknown) => ({ __create: args })),
      },
      $transaction: jest.fn((operations: unknown[]) => {
        transactionArgs = operations;
        return Promise.resolve([
          { id: 'msg-user' },
          { id: 'msg-assistant' },
          { id: SESSION },
        ]);
      }),
    };

    searchSpy = jest.fn(() =>
      Promise.resolve({ data: [hit()], nextCursor: null }),
    );
    provider = new RecordingProvider();

    service = new ChatService(
      prisma as unknown as PrismaService,
      { search: searchSpy } as unknown as SearchService,
      provider,
    );
  });

  /** Drains `ask`, returning the deltas and the final persisted result. */
  async function runAsk(question = 'How do expenses work?') {
    const generator = service.ask(ORG, USER, SESSION, { question });
    const deltas: string[] = [];
    let step = await generator.next();
    while (!step.done) {
      deltas.push(step.value);
      step = await generator.next();
    }
    return { deltas, result: step.value };
  }

  describe('tenant and owner isolation', () => {
    // Sessions are private to their creator, so `userId` is an authorization
    // boundary of the same kind as `orgId`. Both must be in the WHERE clause of
    // every query rather than checked after a fetch — the D-48 argument, applied
    // to a second axis.
    it('scopes getSession on both orgId and userId', async () => {
      await service.getSession(ORG, USER, SESSION);

      expect(prisma.chatSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION, orgId: ORG, userId: USER },
        }),
      );
    });

    it("404s on another tenant's session rather than 403", async () => {
      prisma.chatSession.findFirst.mockResolvedValue(null);

      await expect(
        service.getSession(OTHER_ORG, USER, SESSION),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("404s on a colleague's session in the same org", async () => {
      // The distinguishing case for D-79: same tenant, different owner. A 403
      // here would confirm the session exists and let a member enumerate
      // colleagues' conversations by id.
      prisma.chatSession.findFirst.mockResolvedValue(null);

      await expect(
        service.getSession(ORG, OTHER_USER, SESSION),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('scopes listSessions on both orgId and userId', async () => {
      await service.listSessions(ORG, USER, {});

      expect(prisma.chatSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ orgId: ORG, userId: USER }),
        }),
      );
    });

    it('scopes rename in the write, not after a read', async () => {
      await service.renameSession(ORG, USER, SESSION, { title: 'New' });

      expect(prisma.chatSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION, orgId: ORG, userId: USER },
        }),
      );
    });

    it('404s when rename matched nothing', async () => {
      prisma.chatSession.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.renameSession(OTHER_ORG, USER, SESSION, { title: 'New' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('scopes delete in the write and 404s when it matched nothing', async () => {
      prisma.chatSession.deleteMany.mockResolvedValue({ count: 0 });

      await expect(
        service.deleteSession(ORG, USER, SESSION),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.chatSession.deleteMany).toHaveBeenCalledWith({
        where: { id: SESSION, orgId: ORG, userId: USER },
      });
    });

    it('scopes the session lookup on ask', async () => {
      await runAsk();

      expect(prisma.chatSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION, orgId: ORG, userId: USER },
        }),
      );
    });

    it('refuses to answer into a session the caller does not own', async () => {
      prisma.chatSession.findFirst.mockResolvedValue(null);

      const generator = service.ask(ORG, OTHER_USER, SESSION, {
        question: 'q',
      });
      await expect(generator.next()).rejects.toBeInstanceOf(NotFoundException);
      // And nothing was spent finding that out.
      expect(searchSpy).not.toHaveBeenCalled();
    });

    it('retrieves only within the caller’s org', async () => {
      await runAsk();

      expect(searchSpy).toHaveBeenCalledWith(ORG, {
        q: 'How do expenses work?',
        limit: RAG_CHUNK_LIMIT,
      });
    });
  });

  describe('turn cap', () => {
    it('rejects a session at the cap before spending anything', async () => {
      sessionRow = { ...sessionRow!, turnCount: MAX_TURNS_PER_SESSION };
      prisma.chatSession.findFirst.mockResolvedValue(sessionRow);

      const generator = service.ask(ORG, USER, SESSION, { question: 'q' });
      await expect(generator.next()).rejects.toBeInstanceOf(ConflictException);
      expect(searchSpy).not.toHaveBeenCalled();
    });

    it('allows the last permitted turn', async () => {
      sessionRow = { ...sessionRow!, turnCount: MAX_TURNS_PER_SESSION - 1 };
      prisma.chatSession.findFirst.mockResolvedValue(sessionRow);

      await expect(runAsk()).resolves.toBeDefined();
    });
  });

  describe('prompt assembly', () => {
    it('passes retrieved passages to the provider inside the context block', async () => {
      await runAsk();

      expect(provider.request?.userMessage).toContain(CONTEXT_OPEN_TAG);
      expect(provider.request?.userMessage).toContain(
        'Expenses are reimbursed monthly.',
      );
    });

    it('sends no context block when retrieval found nothing', async () => {
      searchSpy.mockResolvedValue({ data: [], nextCursor: null });

      await runAsk();

      expect(provider.request?.userMessage).not.toContain(CONTEXT_OPEN_TAG);
      expect(provider.request?.userMessage).toContain('No passages were found');
    });

    it('still asks the model when retrieval found nothing', async () => {
      // One code path, so the refusal is phrased in the same voice as every other
      // answer — and so the e2e test for "I don't know" exercises the real prompt
      // rather than a hardcoded string.
      searchSpy.mockResolvedValue({ data: [], nextCursor: null });

      await runAsk();

      expect(provider.request).toBeDefined();
    });

    it('replays prior turns as history', async () => {
      prisma.message.findMany.mockResolvedValue([
        { role: 'USER', content: 'earlier question' },
        { role: 'ASSISTANT', content: 'earlier answer' },
      ]);

      await runAsk();

      expect(provider.request?.history).toEqual([
        { role: 'user', content: 'earlier question' },
        { role: 'assistant', content: 'earlier answer' },
      ]);
    });

    it('reads history in conversation order with id as tiebreaker', async () => {
      await runAsk();

      expect(prisma.message.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { chatSessionId: SESSION },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    });
  });

  describe('streaming and persistence', () => {
    it('yields the provider’s deltas as they arrive', async () => {
      const { deltas } = await runAsk();

      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.join('')).toBe('Monthly. [1] ');
    });

    it('persists both messages and the counter in one transaction', async () => {
      const { result } = await runAsk();

      // A question without its answer corrupts the transcript, and a turnCount
      // that disagrees with the messages makes the cap wrong in one direction or
      // the other. All three are one fact.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(transactionArgs).toHaveLength(3);
      expect(result.userMessageId).toBe('msg-user');
      expect(result.assistantMessageId).toBe('msg-assistant');
    });

    it('stores the citations against the assistant message', async () => {
      await runAsk();

      const create = prisma.message.create.mock.calls[1][0] as {
        data: {
          role: string;
          citations: { marker: number; chunkId: string }[];
        };
      };

      expect(create.data.role).toBe('ASSISTANT');
      expect(create.data.citations).toEqual([
        expect.objectContaining({ marker: 1, chunkId: 'chunk-1' }),
      ]);
    });

    it('increments turnCount rather than writing a value read in Node', async () => {
      await runAsk();

      const update = prisma.chatSession.update.mock.calls[0][0] as {
        data: { turnCount: unknown };
      };

      // Two turns racing in one session would otherwise both write the same
      // number and the cap would drift below the real message count.
      expect(update.data.turnCount).toEqual({ increment: 1 });
    });

    it('titles the session from the first question', async () => {
      const { result } = await runAsk('How do expenses work?');

      expect(result.title).toBe('How do expenses work?');
      const update = prisma.chatSession.update.mock.calls[0][0] as {
        data: { title?: string };
      };
      expect(update.data.title).toBe('How do expenses work?');
    });

    it('leaves an existing title alone on later turns', async () => {
      sessionRow = { ...sessionRow!, title: 'Chosen title', turnCount: 1 };
      prisma.chatSession.findFirst.mockResolvedValue(sessionRow);

      const { result } = await runAsk('a different question');

      expect(result.title).toBeUndefined();
      const update = prisma.chatSession.update.mock.calls[0][0] as {
        data: { title?: string };
      };
      expect(update.data.title).toBeUndefined();
    });

    it('persists nothing when the provider streams an empty answer', async () => {
      provider.answer = '   ';

      const generator = service.ask(ORG, USER, SESSION, { question: 'q' });
      await expect(drain(generator)).rejects.toThrow(/empty answer/i);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('persists nothing when the provider throws mid-stream', async () => {
      // A failed turn leaves the session exactly as it was, so the client can
      // retry without a half-written transcript to clean up.
      provider.streamAnswer = // eslint-disable-next-line @typescript-eslint/require-await
        async function* (): AsyncIterable<string> {
          yield 'partial ';
          throw new Error('upstream died');
        };

      const generator = service.ask(ORG, USER, SESSION, { question: 'q' });
      await expect(drain(generator)).rejects.toThrow('upstream died');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('persists nothing when the caller abandons the stream', async () => {
      // The controller calls `return()` when the client disconnects. An abandoned
      // turn is not recorded — same rule as a failed one.
      const generator = service.ask(ORG, USER, SESSION, { question: 'q' });
      await generator.next();
      await generator.return(undefined as never);

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('reports the generating model', async () => {
      const { result } = await runAsk();
      expect(result.model).toBe('recording');
    });
  });

  describe('listSessions', () => {
    const row = (id: string, updatedAt: string) => ({
      id,
      title: null,
      turnCount: 0,
      createdAt: new Date(updatedAt),
      updatedAt: new Date(updatedAt),
    });

    it('orders by most recent activity, with id as tiebreaker', async () => {
      await service.listSessions(ORG, USER, {});

      expect(prisma.chatSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        }),
      );
    });

    it('returns no cursor on the last page', async () => {
      prisma.chatSession.findMany.mockResolvedValue([
        row('s1', '2026-08-15T10:00:00Z'),
      ]);

      const page = await service.listSessions(ORG, USER, { limit: 5 });

      expect(page.nextCursor).toBeNull();
      expect(page.data).toHaveLength(1);
    });

    it('fetches one extra row to detect a further page without counting', async () => {
      prisma.chatSession.findMany.mockResolvedValue([
        row('s1', '2026-08-15T10:00:02Z'),
        row('s2', '2026-08-15T10:00:01Z'),
        row('s3', '2026-08-15T10:00:00Z'),
      ]);

      const page = await service.listSessions(ORG, USER, { limit: 2 });

      expect(prisma.chatSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 3 }),
      );
      expect(page.data).toHaveLength(2);
      expect(page.nextCursor).not.toBeNull();
    });

    it('applies a cursor as a strict keyset predicate', async () => {
      prisma.chatSession.findMany.mockResolvedValue([]);
      const cursor = (
        await (async () => {
          prisma.chatSession.findMany.mockResolvedValue([
            row('s1', '2026-08-15T10:00:02Z'),
            row('s2', '2026-08-15T10:00:01Z'),
          ]);
          return service.listSessions(ORG, USER, { limit: 1 });
        })()
      ).nextCursor!;

      await service.listSessions(ORG, USER, { cursor });

      const where = prisma.chatSession.findMany.mock.calls.at(-1)![0].where as {
        OR: unknown[];
      };
      // Strictly past the last row: `<` on the timestamp, or equal timestamp and
      // `<` on the id. Anything looser repeats a row across the boundary.
      expect(where.OR).toEqual([
        { updatedAt: { lt: new Date('2026-08-15T10:00:02Z') } },
        { updatedAt: new Date('2026-08-15T10:00:02Z'), id: { lt: 's1' } },
      ]);
    });
  });

  describe('getSession', () => {
    it('returns the transcript oldest first', async () => {
      prisma.chatSession.findFirst.mockResolvedValue({
        ...sessionRow,
        messages: [
          {
            id: 'm1',
            role: 'USER',
            content: 'q',
            citations: null,
            createdAt: new Date(),
          },
          {
            id: 'm2',
            role: 'ASSISTANT',
            content: 'a',
            citations: [{ marker: 1, documentId: 'doc-1' }],
            createdAt: new Date(),
          },
        ],
      });

      const session = await service.getSession(ORG, USER, SESSION);

      expect(session.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
      expect(session.messages[0].citations).toEqual([]);
      expect(session.messages[1].citations).toHaveLength(1);
    });

    it('degrades a malformed citations column to no citations', async () => {
      // The column is jsonb and its shape is this application's convention, not
      // something the database enforces. A bad row should not put a malformed
      // object on the wire against a DTO that promises otherwise.
      prisma.chatSession.findFirst.mockResolvedValue({
        ...sessionRow,
        messages: [
          {
            id: 'm1',
            role: 'ASSISTANT',
            content: 'a',
            citations: { not: 'an array' },
            createdAt: new Date(),
          },
        ],
      });

      const session = await service.getSession(ORG, USER, SESSION);
      expect(session.messages[0].citations).toEqual([]);
    });

    it('drops citation entries missing required fields', async () => {
      prisma.chatSession.findFirst.mockResolvedValue({
        ...sessionRow,
        messages: [
          {
            id: 'm1',
            role: 'ASSISTANT',
            content: 'a',
            citations: [
              { marker: 1, documentId: 'doc-1' },
              { garbage: true },
              null,
            ],
            createdAt: new Date(),
          },
        ],
      });

      const session = await service.getSession(ORG, USER, SESSION);
      expect(session.messages[0].citations).toHaveLength(1);
    });
  });

  it('exposes the turn limit alongside the count so a client can warn early', async () => {
    const session = await service.createSession(ORG, USER, {});
    expect(session.turnLimit).toBe(MAX_TURNS_PER_SESSION);
  });
});

/** Runs a generator to completion, discarding the deltas. */
async function drain(
  generator: AsyncGenerator<string, unknown>,
): Promise<unknown> {
  let step = await generator.next();
  while (!step.done) {
    step = await generator.next();
  }
  return step.value;
}
