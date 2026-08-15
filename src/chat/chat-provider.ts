import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GoogleGenAI } from '@google/genai';
import { ConfigService } from '@nestjs/config';
import {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MODEL,
  CHAT_TEMPERATURE,
} from './chat.constants';

/** Who said a turn. Mirrors Prisma's `MessageRole` without importing it here. */
export type ChatRole = 'user' | 'assistant';

export interface ChatTurn {
  role: ChatRole;
  content: string;
}

/**
 * Everything the provider needs to answer one question.
 *
 * The system instruction and the context block are separate fields rather than
 * pre-concatenated, because Gemini takes the system instruction through its own
 * parameter and models weight it differently from user text. Flattening them
 * would work and would quietly make the grounding rules just another paragraph
 * the model may choose to skim.
 */
export interface ChatRequest {
  systemInstruction: string;
  /** Prior turns, oldest first, already trimmed to the history budget. */
  history: ChatTurn[];
  /** The retrieved passages plus the question, as one user turn. */
  userMessage: string;
}

/**
 * The seam between "this code needs an answer" and "a model generated one".
 *
 * An abstract class rather than an interface, for the same reason as
 * `EmbeddingProvider` and `MailerService`: it is then its own DI token, so the
 * e2e suite can substitute a deterministic implementation without a single call
 * site knowing. That matters more here than anywhere else in the codebase —
 * without it every chat test would need a live API key, a network round trip, and
 * tolerance for a model that is *designed* to phrase tomorrow's answer differently.
 *
 * The return type is an async iterable of text deltas rather than a finished
 * string, because the transport is SSE and the whole point is that the first
 * token reaches the browser long before the last one exists. A provider that can
 * only produce the complete answer can still satisfy this contract by yielding
 * once.
 */
@Injectable()
export abstract class ChatProvider {
  abstract streamAnswer(request: ChatRequest): AsyncIterable<string>;

  /** Identifies the generating model on stored messages and in the API response. */
  abstract readonly model: string;
}

@Injectable()
export class GeminiChatProvider extends ChatProvider {
  readonly model = CHAT_MODEL;
  private readonly logger = new Logger('GeminiChatProvider');
  private readonly client: GoogleGenAI;

  constructor(config: ConfigService) {
    super();
    this.client = new GoogleGenAI({
      apiKey: config.get<string>('GEMINI_API_KEY'),
    });
  }

  async *streamAnswer(request: ChatRequest): AsyncIterable<string> {
    // The failure modes split in two and the split is the reason for the try/catch
    // placement below. Failing to *open* the stream is an ordinary request failure
    // and becomes a 503 before any bytes are on the wire. Failing partway through
    // is a different thing entirely — the response has already begun, its status
    // line said 200 several seconds ago, and the only honest way to report it is
    // an SSE error event. That is the caller's job; this just lets the error out.
    let stream: AsyncGenerator<{ text?: string }>;
    try {
      stream = await this.client.models.generateContentStream({
        model: CHAT_MODEL,
        contents: [
          ...request.history.map((turn) => ({
            // Gemini's wire vocabulary is 'model', not 'assistant'. Translated at
            // the boundary so the rest of the codebase keeps one vocabulary, the
            // one that matches the database enum.
            role: turn.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: turn.content }],
          })),
          { role: 'user', parts: [{ text: request.userMessage }] },
        ],
        config: {
          systemInstruction: request.systemInstruction,
          temperature: CHAT_TEMPERATURE,
          maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Chat request failed to start: ${message}`);
      throw new ServiceUnavailableException('Chat provider unavailable');
    }

    for await (const part of stream) {
      const text = part.text;
      // A chunk with no text is normal, not an error: the stream also carries
      // safety ratings and usage metadata. Yielding '' would push empty SSE
      // events at the client for no reason.
      if (text) {
        yield text;
      }
    }
  }
}

/**
 * Offline provider: produces a deterministic answer derived from the prompt.
 *
 * Exists so the whole chat path — retrieval, prompt assembly, SSE framing,
 * persistence, citation recording — can be tested without a network call, an API
 * key, or a bill, and so those tests give the same answer on every run.
 *
 * **What it can and cannot prove.** It is deliberately *prompt-sensitive*: it
 * reads the assembled user message and reports whether context passages were
 * present, so an e2e test can assert that a question with no supporting documents
 * produces a refusal and one with supporting documents does not. That tests the
 * wiring — retrieval reached the prompt, the prompt reached the provider, the
 * answer reached the database — which is exactly what an e2e test should own.
 *
 * It cannot prove that a *real* model refuses when it should. Nothing offline can:
 * that is a property of Gemini's behaviour against this prompt, and the only way
 * to establish it is to ask Gemini, which is done as a manual verification run and
 * recorded in the decision log. Keeping that line visible matters, because a green
 * suite here must never be mistaken for evidence that the model does not
 * hallucinate.
 */
@Injectable()
export class FakeChatProvider extends ChatProvider {
  readonly model = 'fake';

  /** The literal a grounded fake answer opens with, for tests to assert on. */
  static readonly GROUNDED_PREFIX = 'Based on the provided context';

  /** The literal an ungrounded fake answer opens with, for tests to assert on. */
  static readonly REFUSAL_PREFIX = "I don't know";

  // eslint-disable-next-line @typescript-eslint/require-await
  async *streamAnswer(request: ChatRequest): AsyncIterable<string> {
    const grounded = request.userMessage.includes(CONTEXT_OPEN_TAG);

    const answer = grounded
      ? `${FakeChatProvider.GROUNDED_PREFIX}, here is the answer. [1]`
      : `${FakeChatProvider.REFUSAL_PREFIX} — the documents in this organization do not cover that.`;

    // Yielded in several pieces rather than one, so tests exercise the same
    // multi-delta reassembly path a real stream produces. A single yield would
    // let a bug that drops all deltas but the last go unnoticed.
    for (const piece of answer.split(/(?<= )/)) {
      yield piece;
    }
  }
}

/**
 * Marks the start of the retrieved-passage block inside the user message.
 *
 * Exported because three places must agree on it: `buildUserMessage` writes it,
 * the system instruction refers to it by name when telling the model what it may
 * rely on, and `FakeChatProvider` detects it. A tag rather than a heading because
 * document text is markdown and will itself contain headings — `## Context` in a
 * document could otherwise pass for the real delimiter.
 */
export const CONTEXT_OPEN_TAG = '<context>';
export const CONTEXT_CLOSE_TAG = '</context>';
