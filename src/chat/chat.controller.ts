import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { ChatService } from './chat.service';
import {
  AskDto,
  CreateChatSessionDto,
  ListSessionsQueryDto,
  RenameChatSessionDto,
} from './dto/chat-request.dto';
import {
  ChatAnswerDto,
  ChatSessionDetailDto,
  ChatSessionDto,
  ChatSessionListDto,
} from './dto/chat-response.dto';
import { SSE_HEADERS, sendError, sendEvent } from './sse';
import { CHAT_ASK_RATE_LIMIT, MAX_TURNS_PER_SESSION } from './chat.constants';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type {
  AuthenticatedUser,
  OrgContext,
} from '../common/types/request-context';

/**
 * Nested under `/orgs/:orgId` for the reason documents and search are: the global
 * `OrgMembershipGuard` keys off the presence of that param (D-44), so a flat route
 * could not be membership-checked at all. Chat answers *quote* document text back,
 * so it inherits search's exposure exactly.
 *
 * No `@UseGuards` and no `@Roles()`: any member may chat, because chat re-presents
 * content they can already read. The second boundary — that a session belongs to
 * the caller and not merely to their org — is not expressible as a role and lives
 * in the service, in the WHERE clause of every query (D-79).
 */
@ApiTags('chat')
@ApiBearerAuth('bearer')
@ApiResponse({
  status: 401,
  description: 'Missing, expired, or invalid token.',
  type: ErrorResponseDto,
})
@ApiResponse({
  status: 403,
  description: 'Caller is not a member of this organization.',
  type: ErrorResponseDto,
})
@ApiParam({
  name: 'orgId',
  description: 'Verified against the caller’s memberships on every request.',
})
@Controller('orgs/:orgId/chat/sessions')
export class ChatController {
  private readonly logger = new Logger('ChatController');

  constructor(private readonly chatService: ChatService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a chat session',
    description:
      'Creates an empty session. Sessions are **private to you** — other members of the organization, including admins and owners, cannot list or read them, and a session id belonging to someone else is a `404`.',
  })
  @ApiResponse({ status: 201, type: ChatSessionDto })
  createSession(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateChatSessionDto,
  ) {
    return this.chatService.createSession(org.orgId, user.id, dto);
  }

  @Get()
  @ApiOperation({
    summary: 'List your chat sessions in this organization',
    description:
      'Most recent activity first, keyset-paginated. Only your own sessions are ever returned.',
  })
  @ApiResponse({ status: 200, type: ChatSessionListDto })
  @ApiResponse({
    status: 400,
    description: 'Malformed `cursor`, or `limit` out of range.',
    type: ErrorResponseDto,
  })
  listSessions(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListSessionsQueryDto,
  ) {
    return this.chatService.listSessions(org.orgId, user.id, query);
  }

  @Get(':sessionId')
  @ApiOperation({
    summary: 'Read a session and its full transcript',
    description: `Messages are returned oldest first. The transcript is not paginated because a session is capped at ${MAX_TURNS_PER_SESSION} turns.`,
  })
  @ApiResponse({ status: 200, type: ChatSessionDetailDto })
  @ApiResponse({
    status: 404,
    description:
      'No such session **that you own**. A session belonging to another member of the same organization is also a 404, deliberately: a 403 would confirm it exists.',
    type: ErrorResponseDto,
  })
  getSession(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId') sessionId: string,
  ) {
    return this.chatService.getSession(org.orgId, user.id, sessionId);
  }

  @Patch(':sessionId')
  @ApiOperation({ summary: 'Rename a session' })
  @ApiResponse({ status: 200, type: ChatSessionDetailDto })
  @ApiResponse({ status: 404, type: ErrorResponseDto })
  renameSession(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId') sessionId: string,
    @Body() dto: RenameChatSessionDto,
  ) {
    return this.chatService.renameSession(org.orgId, user.id, sessionId, dto);
  }

  @Delete(':sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a session and its messages',
    description: 'Messages cascade with the session.',
  })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  @ApiResponse({ status: 404, type: ErrorResponseDto })
  async deleteSession(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId') sessionId: string,
  ) {
    await this.chatService.deleteSession(org.orgId, user.id, sessionId);
  }

  /**
   * Ask a question. Streams the answer as server-sent events.
   *
   * `@Res()` without `passthrough` deliberately takes this handler out of Nest's
   * response pipeline: the frames are written by hand, so nothing may serialise a
   * return value on top of them.
   *
   * **The whole error strategy for this route is "before or after the first
   * byte".** Everything that can be checked cheaply — session ownership, the turn
   * cap, validation — is checked before any header is sent, so those failures are
   * ordinary JSON responses with real status codes. Once the model starts
   * streaming, the status line is spent: the response already said `200`, and the
   * only place left to report a failure is inside the stream. Hence the catch
   * below, which is not defensive clutter but the entire reason this handler owns
   * its own error handling instead of letting `AllExceptionsFilter` do it.
   */
  @Post(':sessionId/messages')
  @Throttle({ default: CHAT_ASK_RATE_LIMIT })
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Ask a question and stream the grounded answer',
    description: [
      'Retrieves the most relevant passages from **this organization’s** documents, puts them in front of the model, and streams the answer back as server-sent events.',
      '',
      '### Events',
      '',
      '- `delta` — `{"text": "…"}`. Append to what you have. Many per answer.',
      '- `done` — the full result, including the persisted message ids and the citations. See the `ChatAnswerDto` schema.',
      '- `error` — `{"statusCode", "message", "error"}`, the same envelope as a JSON error. **Terminal**: nothing follows it.',
      '',
      'An `error` event exists because failures that happen mid-answer cannot use a status code — `200` was sent before the first token. Failures that happen *before* streaming starts (unknown session, turn cap reached, rate limit) are ordinary JSON error responses with the right status.',
      '',
      '### Grounding',
      '',
      'The model is instructed to answer only from the retrieved passages and to reply "I don’t know" when they do not contain the answer. Every claim is cited as `[n]`, matching `marker` in `citations`.',
      '',
      'There is deliberately **no similarity threshold**: with this embedding model unrelated text still scores about 0.54, and a measured case had a correct hit at 0.5738 and an incorrect one at 0.5772. Whether the passages answer the question is a judgement made by the model that can read them, not by a cutoff. Consequently, retrieval returning passages does not mean the answer will be affirmative, and an answer arriving with citations does not by itself prove the passages were relevant — show them to the user.',
    ].join('\n'),
  })
  @ApiResponse({
    status: 200,
    description: 'An event stream. The `done` event’s `data` has this shape.',
    type: ChatAnswerDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Missing or over-long `question`.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No such session that you own.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description: `The session has reached ${MAX_TURNS_PER_SESSION} turns. Start a new one.`,
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: `More than ${CHAT_ASK_RATE_LIMIT.limit} questions in a minute. A turn is an embedding call plus a generation call — the most expensive request this API issues — which the global limit does not price in.`,
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 503,
    description:
      'The embedding or chat provider was unavailable, and the failure happened before streaming began.',
    type: ErrorResponseDto,
  })
  async ask(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId') sessionId: string,
    @Body() dto: AskDto,
    @Res() res: Response,
  ): Promise<void> {
    const turn = this.chatService.ask(org.orgId, user.id, sessionId, dto);

    // The first `next()` runs everything up to and including the first delta:
    // ownership check, turn cap, retrieval, and opening the model stream. Those
    // are exactly the failures that deserve a real status code, so it is pulled
    // *before* any header is written.
    let first: IteratorResult<
      string,
      Awaited<ReturnType<typeof turn.next>>['value']
    >;
    try {
      first = await turn.next();
    } catch (error) {
      throw toHttpException(error);
    }

    res.writeHead(HttpStatus.OK, SSE_HEADERS);
    res.flushHeaders();

    // A client that navigates away mid-answer should stop the generation rather
    // than have it run on, streaming into a closed socket and billing for tokens
    // nobody will read. `return()` finishes the generator at its current yield,
    // which skips persistence — an abandoned turn is not recorded, matching the
    // "a failed turn changes nothing" rule.
    let aborted = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        void turn.return(undefined as never);
      }
    });

    try {
      let step = first;
      while (!step.done) {
        sendEvent(res, 'delta', { text: step.value });
        step = await turn.next();
      }

      if (!aborted) {
        sendEvent(res, 'done', step.value);
      }
    } catch (error) {
      if (!aborted) {
        const exception = toHttpException(error);
        const status = exception.getStatus();
        // 5xx are logged with their stack; the client is told only the mapped
        // message, mirroring AllExceptionsFilter's split.
        if (status >= 500) {
          this.logger.error(
            `Chat stream failed after ${status}: ${describe(error)}`,
            error instanceof Error ? error.stack : undefined,
          );
        }
        sendError(res, status, exception.message);
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

/**
 * Maps anything thrown during a turn onto an HttpException.
 *
 * `HttpException`s — the 404, the 409, and the provider's 503 — pass through with
 * their own status. Anything else is a 500 whose message is deliberately generic:
 * the raw text could be a driver error naming internal structure, and this one is
 * going to a client either as a JSON body or inside an SSE frame.
 */
function toHttpException(error: unknown): HttpException {
  if (error instanceof HttpException) {
    return error;
  }
  return new HttpException(
    'The assistant failed to answer',
    HttpStatus.INTERNAL_SERVER_ERROR,
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
