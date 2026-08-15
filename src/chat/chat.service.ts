import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { MessageRole } from '../generated/prisma/enums';
import { SearchService } from '../search/search.service';
import { ChatProvider, type ChatTurn } from './chat-provider';
import {
  SYSTEM_INSTRUCTION,
  buildUserMessage,
  deriveTitle,
  orderPassages,
  selectHistory,
  toCitations,
  type Citation,
  type RetrievedPassage,
} from './build-prompt';
import {
  decodeSessionCursor,
  encodeSessionCursor,
  type SessionCursor,
} from './chat-cursor';
import {
  DEFAULT_SESSION_PAGE_SIZE,
  MAX_TURNS_PER_SESSION,
  RAG_CHUNK_LIMIT,
} from './chat.constants';
import {
  AskDto,
  CreateChatSessionDto,
  ListSessionsQueryDto,
  RenameChatSessionDto,
} from './dto/chat-request.dto';

/** Every field the API returns for a session. Explicit, never a bare model spread. */
const SESSION_SELECT = {
  id: true,
  title: true,
  turnCount: true,
  createdAt: true,
  updatedAt: true,
} as const;

const MESSAGE_SELECT = {
  id: true,
  role: true,
  content: true,
  citations: true,
  createdAt: true,
} as const;

/** What `ask` hands back once the stream has finished and been persisted. */
export interface CompletedAnswer {
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
  content: string;
  citations: Citation[];
  title?: string;
  model: string;
}

/**
 * RAG orchestration and chat history.
 *
 * **Tenant and owner scoping.** Every method takes `orgId` *and* `userId`, and both
 * appear in the WHERE clause of every query rather than being checked after a
 * fetch. Sessions are private to their creator (D-79), so the owner check is an
 * authorization boundary of the same kind as the tenant one — and it is enforced
 * the same way, by scoping the query, so a session belonging to another member of
 * the same org is a 404 exactly like one belonging to another tenant. That
 * indistinguishability is deliberate: a 403 would confirm the session exists, which
 * is enough to enumerate colleagues' conversations by id (the D-48 argument).
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger('ChatService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly search: SearchService,
    private readonly provider: ChatProvider,
  ) {}

  async createSession(
    orgId: string,
    userId: string,
    dto: CreateChatSessionDto,
  ) {
    const session = await this.prisma.chatSession.create({
      data: { orgId, userId, title: dto.title ?? null },
      select: SESSION_SELECT,
    });
    return this.toSessionDto(session);
  }

  /**
   * The session list: this user's sessions in this org, most recent activity first.
   *
   * Keyset-paginated over `(updatedAt DESC, id DESC)`, matching
   * `chat_sessions_orgId_userId_updatedAt_id_idx`. Same envelope as the document
   * list so clients keep one pagination code path (D-50).
   */
  async listSessions(
    orgId: string,
    userId: string,
    query: ListSessionsQueryDto,
  ) {
    const limit = query.limit ?? DEFAULT_SESSION_PAGE_SIZE;
    const cursor = query.cursor ? decodeSessionCursor(query.cursor) : undefined;

    // One extra row, to learn whether another page exists without a second query
    // or a COUNT over the whole table.
    const rows = await this.prisma.chatSession.findMany({
      where: { orgId, userId, ...(cursor ? keysetPredicate(cursor) : {}) },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: SESSION_SELECT,
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);

    return {
      data: page.map((row) => this.toSessionDto(row)),
      nextCursor:
        hasMore && last
          ? encodeSessionCursor({ updatedAt: last.updatedAt, id: last.id })
          : null,
    };
  }

  /** A session with its full transcript. Bounded by the turn cap, so not paginated. */
  async getSession(orgId: string, userId: string, sessionId: string) {
    const session = await this.prisma.chatSession.findFirst({
      // Both scoping columns in the WHERE, not checked afterwards.
      where: { id: sessionId, orgId, userId },
      select: {
        ...SESSION_SELECT,
        messages: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: MESSAGE_SELECT,
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Chat session not found');
    }

    return {
      ...this.toSessionDto(session),
      messages: session.messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        citations: parseCitations(message.citations),
        createdAt: message.createdAt,
      })),
    };
  }

  async renameSession(
    orgId: string,
    userId: string,
    sessionId: string,
    dto: RenameChatSessionDto,
  ) {
    // updateMany, so the scoping columns are part of the write's WHERE rather than
    // a read followed by an update — the same shape as the document CAS (D-51).
    const { count } = await this.prisma.chatSession.updateMany({
      where: { id: sessionId, orgId, userId },
      data: { title: dto.title },
    });

    if (count === 0) {
      throw new NotFoundException('Chat session not found');
    }

    return this.getSession(orgId, userId, sessionId);
  }

  async deleteSession(orgId: string, userId: string, sessionId: string) {
    const { count } = await this.prisma.chatSession.deleteMany({
      where: { id: sessionId, orgId, userId },
    });

    // Inspecting the count rather than reporting 204 for a row that was never
    // deleted — the M2.2 L-2 fix, applied here from the start.
    if (count === 0) {
      throw new NotFoundException('Chat session not found');
    }
  }

  /**
   * One turn: retrieve, prompt, stream, persist.
   *
   * Returns an async generator that yields the answer's text deltas and, when the
   * stream completes, resolves its return value to the persisted result. The
   * controller drives it and turns each delta into an SSE frame.
   *
   * **Why persistence happens after the stream, not before.** The user's question
   * could be written first, which would be tidier and would survive a crash. It is
   * not, because a question stored with no answer is a transcript with a hole in
   * it, and every subsequent turn would replay that hole as history. Writing both
   * messages in one transaction at the end means a failed turn leaves the session
   * exactly as it was — the client got an `error` event and can retry, and nothing
   * needs cleaning up. The cost, stated honestly: an answer generated and paid for
   * is lost if the database write fails. That is the cheaper of the two losses.
   */
  async *ask(
    orgId: string,
    userId: string,
    sessionId: string,
    dto: AskDto,
  ): AsyncGenerator<string, CompletedAnswer> {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, orgId, userId },
      select: { id: true, title: true, turnCount: true },
    });

    if (!session) {
      throw new NotFoundException('Chat session not found');
    }

    // Checked before spending anything on embedding or generation.
    if (session.turnCount >= MAX_TURNS_PER_SESSION) {
      throw new ConflictException(
        `This conversation has reached its limit of ${MAX_TURNS_PER_SESSION} turns — start a new session`,
      );
    }

    // Retrieval. `orgId` is passed through to a query that filters on it; this is
    // the same in-process call the HTTP search endpoint makes, so chat cannot
    // retrieve anything a member could not have searched for directly.
    const hits = await this.search.search(orgId, {
      q: dto.question,
      limit: RAG_CHUNK_LIMIT,
    });

    const passages: RetrievedPassage[] = hits.data.map((hit) => ({
      chunkId: hit.id,
      documentId: hit.document.id,
      documentTitle: hit.document.title,
      chunkIndex: hit.chunkIndex,
      content: hit.content,
      score: hit.score,
      stale: hit.document.stale,
    }));

    const ordered = orderPassages(passages);
    const citations = toCitations(ordered);

    const history = selectHistory(await this.loadHistory(sessionId));

    // Note the model is asked even when nothing was retrieved, rather than
    // short-circuiting to a canned refusal. One code path means the refusal is
    // phrased in the same voice as every other answer, and — more importantly —
    // the e2e test for "says I don't know" then exercises the real prompt rather
    // than a string constant that proves nothing about the prompt at all.
    const stream = this.provider.streamAnswer({
      systemInstruction: SYSTEM_INSTRUCTION,
      history,
      userMessage: buildUserMessage(dto.question, ordered),
    });

    let answer = '';
    for await (const delta of stream) {
      answer += delta;
      yield delta;
    }

    // A provider that streamed nothing at all is a failed turn, not an empty
    // answer worth storing: an empty assistant message would be replayed as
    // history forever and would look, to the user, like the assistant chose to
    // say nothing.
    if (answer.trim() === '') {
      throw new Error('Chat provider returned an empty answer');
    }

    const title = session.title ?? deriveTitle(dto.question);

    const [userMessage, assistantMessage] = await this.persistTurn(
      session.id,
      dto.question,
      answer,
      citations,
      session.title === null ? title : undefined,
    );

    return {
      sessionId: session.id,
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      content: answer,
      citations,
      title: session.title === null ? title : undefined,
      model: this.provider.model,
    };
  }

  /**
   * Writes both messages and the session's bookkeeping in one transaction.
   *
   * Atomic because the three writes are one fact. A question without its answer
   * corrupts the transcript, and a `turnCount` that disagrees with the messages
   * makes the cap either unreachable or prematurely hit.
   */
  private persistTurn(
    sessionId: string,
    question: string,
    answer: string,
    citations: Citation[],
    newTitle: string | undefined,
  ) {
    return this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          chatSessionId: sessionId,
          role: MessageRole.USER,
          content: question,
        },
        select: { id: true },
      }),
      this.prisma.message.create({
        data: {
          chatSessionId: sessionId,
          role: MessageRole.ASSISTANT,
          content: answer,
          // Cast because Prisma types a Json column as its own input union and
          // `Citation[]` is structurally compatible but nominally unrelated.
          citations: citations as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      }),
      this.prisma.chatSession.update({
        where: { id: sessionId },
        // `increment` rather than `turnCount + 1` read in Node: two turns racing
        // in one session would otherwise both write the same value and the cap
        // would drift below the real message count.
        data: {
          turnCount: { increment: 1 },
          ...(newTitle === undefined ? {} : { title: newTitle }),
        },
        // The update is also what moves `updatedAt`, via the trigger — which is
        // what puts this session at the top of the list. It happens on every turn
        // even when the title does not change, which is why an empty-ish `data`
        // is never passed here.
        select: { id: true },
      }),
    ]);
  }

  /** Prior turns for the prompt, oldest first, before the budget is applied. */
  private async loadHistory(sessionId: string): Promise<ChatTurn[]> {
    const messages = await this.prisma.message.findMany({
      where: { chatSessionId: sessionId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { role: true, content: true },
    });

    return messages.map((message) => ({
      role: message.role === MessageRole.USER ? 'user' : 'assistant',
      content: message.content,
    }));
  }

  private toSessionDto(session: {
    id: string;
    title: string | null;
    turnCount: number;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: session.id,
      title: session.title,
      turnCount: session.turnCount,
      turnLimit: MAX_TURNS_PER_SESSION,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }
}

/** The "strictly past this point" half of the keyset walk. */
function keysetPredicate(cursor: SessionCursor): Prisma.ChatSessionWhereInput {
  return {
    OR: [
      { updatedAt: { lt: cursor.updatedAt } },
      { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
    ],
  };
}

/**
 * Reads the citation snapshot back off a message.
 *
 * Defensive rather than a straight cast: the column is `jsonb` and its shape is
 * this application's convention, not something the database enforces. A row
 * written by an older version — or by hand — should degrade to "no citations"
 * rather than put a malformed object on the wire against a DTO that promises
 * otherwise.
 */
function parseCitations(value: Prisma.JsonValue | null): Citation[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter(
    (entry): entry is Citation & Prisma.JsonObject =>
      typeof entry === 'object' &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>).marker === 'number' &&
      typeof (entry as Record<string, unknown>).documentId === 'string',
  );
}
