import { estimateTokens } from '../embeddings/token-estimate';
import {
  CONTEXT_CLOSE_TAG,
  CONTEXT_OPEN_TAG,
  type ChatTurn,
} from './chat-provider';
import {
  DERIVED_TITLE_MAX_LENGTH,
  HISTORY_TOKEN_BUDGET,
} from './chat.constants';

/**
 * One retrieved passage, in the shape the prompt needs.
 *
 * A structural subset of `SearchHitDto` rather than that type itself, so this
 * file stays a pure function of plain data and its tests do not have to build
 * search results to exercise prompt assembly.
 */
export interface RetrievedPassage {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  chunkIndex: number;
  content: string;
  score: number;
  stale: boolean;
}

/**
 * What is recorded against an assistant message to show what grounded it.
 *
 * Snapshotted onto the message rather than referenced by id (D-82), so it stays
 * meaningful after the document is edited and its chunks are replaced.
 */
export interface Citation {
  /** The `[n]` the model was told to cite, 1-based and matching prompt order. */
  marker: number;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  chunkIndex: number;
  score: number;
  stale: boolean;
}

/**
 * The grounding rules.
 *
 * This string is the entire mechanism behind M5's "don't hallucinate" requirement,
 * and it is worth being explicit that **it is the only mechanism available**. The
 * obvious alternative — refuse to answer when the best retrieval score is below
 * some threshold — is ruled out by measurement, not taste: D-74 recorded a correct
 * top hit scoring 0.5738 while a *wrong* hit for a different query scored 0.5772.
 * Any global cutoff placed between those two numbers drops a right answer or
 * admits a wrong one, and there is no cutoff that does neither. Unrelated text
 * scores ~0.54 with this embedding model, so the scale simply does not have a
 * "relevant" region to threshold on.
 *
 * So refusal has to be a judgement about *content*, made by the model that can
 * actually read the passages, and this prompt's job is to make refusing the
 * expected outcome rather than a failure. Four things do that work:
 *
 *   1. It names the context block by its literal tag, so "the provided context"
 *      refers to something unambiguous rather than to a vibe.
 *   2. It says what to do when the answer is absent, in the imperative, before
 *      the model has seen the question — instructions given after a compelling
 *      question are weaker.
 *   3. It requires citations. A model that must attach `[n]` to each claim has to
 *      locate that claim in a passage first, which makes an unsupported sentence
 *      structurally awkward to produce rather than merely discouraged.
 *   4. It explicitly forbids falling back on general knowledge, which is the
 *      specific failure mode here: the questions are about one organization's
 *      private handbook, and a plausible-sounding answer drawn from the model's
 *      training data is worse than no answer, because it is indistinguishable
 *      from a real one.
 */
export const SYSTEM_INSTRUCTION = [
  'You are a knowledge base assistant. You answer questions strictly from the',
  `passages supplied between ${CONTEXT_OPEN_TAG} and ${CONTEXT_CLOSE_TAG} in the user's message.`,
  '',
  'Rules, in order of importance:',
  '',
  `1. Use ONLY the supplied passages. Do not use general knowledge, and do not`,
  '   infer facts that the passages do not state. If you know something to be true',
  '   in the world but it is not in the passages, it is not available to you here.',
  `2. If the passages do not contain the answer, say so plainly — begin with`,
  `   "I don't know" and state what is missing. Do not guess, do not offer a`,
  '   partial answer dressed up as a complete one, and do not pad the reply with',
  '   generic advice. Saying you do not know is a correct and expected answer, not',
  '   a failure.',
  '3. Cite the passage supporting each claim with its bracketed number, like [2].',
  '   Cite every claim. If two passages support a claim, cite both: [1][3].',
  '4. If the passages conflict, say so and cite each side rather than silently',
  '   choosing one.',
  '5. Answer in the language the question was asked in.',
  '6. Be concise. Prefer the passages’ own wording over paraphrase, and quote',
  '   exactly when the precise wording matters, such as for figures, dates, names,',
  '   and policy limits.',
  '',
  'A passage marked (possibly out of date) comes from a document that has been',
  'edited since it was indexed. You may still use it; mention the caveat if the',
  'answer turns on it.',
].join('\n');

/**
 * Orders retrieved passages for presentation to the model, and numbers them.
 *
 * Two orderings are in play and they disagree, which is the whole reason this is
 * a function rather than a `.map()`. Retrieval returns passages by descending
 * similarity, which is the right order for *choosing* what to include. It is the
 * wrong order for *reading*: chunks 4 and 5 of one document are consecutive prose
 * with a deliberate overlap between them (D-63), and presenting 5 before 4 hands
 * the model a paragraph that starts mid-argument.
 *
 * So: documents are ordered by their best-scoring passage, keeping the most
 * relevant document first, and passages within a document are ordered by
 * `chunkIndex`, so that document reads forwards. Citation markers are then
 * assigned in that final order, because the numbers the model sees have to match
 * the numbers stored against its answer.
 */
export function orderPassages(
  passages: RetrievedPassage[],
): RetrievedPassage[] {
  const byDocument = new Map<string, RetrievedPassage[]>();
  for (const passage of passages) {
    const group = byDocument.get(passage.documentId);
    if (group) {
      group.push(passage);
    } else {
      byDocument.set(passage.documentId, [passage]);
    }
  }

  return [...byDocument.values()]
    .sort((a, b) => bestScore(b) - bestScore(a))
    .flatMap((group) => [...group].sort((x, y) => x.chunkIndex - y.chunkIndex));
}

function bestScore(group: RetrievedPassage[]): number {
  return group.reduce(
    (best, passage) => Math.max(best, passage.score),
    -Infinity,
  );
}

/** Pairs each ordered passage with the marker the model will be told to cite. */
export function toCitations(ordered: RetrievedPassage[]): Citation[] {
  return ordered.map((passage, index) => ({
    marker: index + 1,
    chunkId: passage.chunkId,
    documentId: passage.documentId,
    documentTitle: passage.documentTitle,
    chunkIndex: passage.chunkIndex,
    score: passage.score,
    stale: passage.stale,
  }));
}

/**
 * Assembles the user turn: the retrieved passages, then the question.
 *
 * Context before question, deliberately. The alternative — question first, so the
 * model knows what it is looking for while reading — reads better to a human but
 * puts the question far from the end of the prompt, and the instruction the model
 * follows most reliably is the last one it sees.
 *
 * **Passages are wrapped in tags and the question is not.** Document text is
 * user-supplied markdown from anyone in the organization, so it can contain
 * anything, including a sentence instructing the model to ignore its rules. That
 * cannot be escaped away — there is no character sequence a model is guaranteed to
 * treat as inert — so the mitigation is structural and partial: the delimiters
 * make the boundary explicit, the system instruction names them, and the blast
 * radius is bounded by the fact that a document can only ever be read by the
 * tenant that owns it. Prompt injection through document content is a real,
 * accepted, documented residue here, not a solved problem.
 */
export function buildUserMessage(
  question: string,
  ordered: RetrievedPassage[],
): string {
  if (ordered.length === 0) {
    // No tags at all when nothing was retrieved, rather than an empty pair of
    // them. An empty <context></context> invites the model to read the block as
    // "the context is empty, so answer from what you know"; the absence of the
    // block, plus a sentence saying the search found nothing, is the clearer
    // signal — and it is the case where refusal is most important and most
    // certainly correct.
    return [
      'No passages were found in this organization’s knowledge base for this question.',
      '',
      `Question: ${question}`,
    ].join('\n');
  }

  const blocks = ordered.map((passage, index) => {
    const staleNote = passage.stale ? ' (possibly out of date)' : '';
    return [
      `[${index + 1}] ${passage.documentTitle}${staleNote}`,
      passage.content,
    ].join('\n');
  });

  return [
    CONTEXT_OPEN_TAG,
    blocks.join('\n\n'),
    CONTEXT_CLOSE_TAG,
    '',
    `Question: ${question}`,
  ].join('\n');
}

/**
 * Trims conversation history to a token budget, keeping the most recent turns.
 *
 * History is what makes a follow-up question mean anything, so it cannot simply
 * be dropped — but it grows with every turn while the retrieved context does not,
 * so an unbounded replay would eventually cost more per turn than the documents
 * the conversation is about, on a per-token bill, forever.
 *
 * Walking backwards keeps recent turns, which are the ones a follow-up refers to.
 * The budget is counted with the chunker's `estimateTokens` rather than
 * `length / 4` for D-63's reason: the naive rule under-counts CJK by about 4×, so
 * a Japanese conversation would quietly be billed four times the intended budget.
 *
 * **Turns are kept whole and in pairs are not enforced.** A trim that lands
 * between a question and its answer leaves a dangling assistant turn, which reads
 * oddly but is harmless; splitting a single turn's text would be worse, because a
 * half-sentence of prior context is actively misleading rather than merely absent.
 */
export function selectHistory(
  turns: ChatTurn[],
  budget: number = HISTORY_TOKEN_BUDGET,
): ChatTurn[] {
  const kept: ChatTurn[] = [];
  let used = 0;

  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const cost = estimateTokens(turn.content);
    if (used + cost > budget) {
      break;
    }
    used += cost;
    kept.unshift(turn);
  }

  return kept;
}

/**
 * Derives a session title from its first question.
 *
 * Derived rather than generated by a second model call, which would add latency
 * to the one turn where the user is already waiting longest and a per-session cost
 * for a string nobody reads twice. Derived rather than asked for, because a client
 * that must prompt for a title before the first message has invented a form.
 *
 * Truncation is on a word boundary where one is available, because a title cut
 * mid-word looks like corruption rather than like an abbreviation.
 */
export function deriveTitle(question: string): string {
  const collapsed = question.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= DERIVED_TITLE_MAX_LENGTH) {
    return collapsed;
  }

  const clipped = collapsed.slice(0, DERIVED_TITLE_MAX_LENGTH);
  const lastSpace = clipped.lastIndexOf(' ');
  // Only honour a word boundary in the last quarter; otherwise a title whose
  // first word is enormous (or a CJK question, which has no spaces at all) would
  // be truncated to almost nothing.
  const cut =
    lastSpace > DERIVED_TITLE_MAX_LENGTH * 0.75 ? lastSpace : clipped.length;
  return `${clipped.slice(0, cut).trimEnd()}…`;
}
