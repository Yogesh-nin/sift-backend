import { estimateTokens } from './token-estimate';
import {
  CHUNK_OVERLAP_TOKENS,
  HEADING_PATH_SEPARATOR,
  MAX_CHUNK_TOKENS,
  TARGET_CHUNK_TOKENS,
} from './embeddings.constants';

/**
 * Splitting a markdown document into embeddable chunks.
 *
 * A pure function, deliberately: it is the piece of the pipeline with real
 * branching logic and no I/O, so it can be tested exhaustively without Redis, a
 * database, or an API key. Everything around it — the queue, the worker, the
 * provider — is plumbing that is hard to test and easy to reason about; this is
 * the reverse, and CLAUDE.md names it as required unit-test surface.
 *
 * Three properties matter, in order:
 *
 *   1. **Nothing is lost.** Every non-whitespace character of the source appears
 *      in at least one chunk. A chunker that drops a paragraph produces a search
 *      index that is quietly missing an answer, which is indistinguishable from
 *      the model simply not knowing it.
 *   2. **Chunks are semantically whole.** Boundaries prefer paragraph and section
 *      edges over arbitrary offsets, and a fenced code block is kept intact unless
 *      it is too large to be.
 *   3. **Each chunk carries its context.** A chunk is embedded together with the
 *      headings it lives under, because a fragment reading "submit it before the
 *      15th" has no retrievable subject on its own.
 *
 * The returned `content` is exactly the string that gets embedded — heading prefix
 * included. That equivalence is worth preserving: the chunk-inspection endpoint
 * then shows what the vector actually represents rather than an approximation of
 * it, and M5 can put the stored text into a prompt knowing it matches what was
 * searched.
 */
export interface MarkdownChunk {
  /** Zero-based position in the document, stored as `chunks.chunkIndex`. */
  chunkIndex: number;
  /** The exact text handed to the embedding model, heading prefix included. */
  content: string;
  /** Estimated, not measured — see `estimateTokens`. */
  tokenCount: number;
}

interface Block {
  text: string;
  headingPath: string[];
  /** Fenced code: prefer to keep whole, and split by lines rather than sentences. */
  isCode: boolean;
}

const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Sentence boundaries: a terminator followed by whitespace. Imperfect on
 * abbreviations ("e.g. this") and it does not need to be perfect — a wrong split
 * here costs a slightly odd boundary inside an oversized block, not lost text.
 */
const SENTENCE_RE = /(?<=[.!?])\s+/;

/**
 * Parse into blocks, tracking which headings each block sits under.
 *
 * Fence state is tracked first and dominates everything else: a `#` inside a code
 * fence is a comment in some language, not a heading, and treating it as one would
 * corrupt the heading path for the rest of the document.
 */
function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const headingStack: { level: number; text: string }[] = [];
  let buffer: string[] = [];
  let bufferHasFence = false;
  let openFence: string | null = null;

  const headingPath = () => headingStack.map((h) => h.text);

  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text.length > 0) {
      blocks.push({ text, headingPath: headingPath(), isCode: bufferHasFence });
    }
    buffer = [];
    bufferHasFence = false;
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (openFence !== null) {
      buffer.push(line);
      // A closing fence must be at least as long as the opening one and of the
      // same character, which is what lets ``` appear inside a ~~~~ block.
      const close = FENCE_RE.exec(line);
      if (
        close &&
        close[1][0] === openFence[0] &&
        close[1].length >= openFence.length
      ) {
        openFence = null;
      }
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      openFence = fence[1];
      bufferHasFence = true;
      buffer.push(line);
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      // Pop to the parent level, so an h2 following an h3 replaces it rather
      // than nesting under it.
      while (
        headingStack.length > 0 &&
        headingStack[headingStack.length - 1].level >= level
      ) {
        headingStack.pop();
      }
      const text = heading[2].trim();
      if (text.length > 0) {
        headingStack.push({ level, text });
      }
      continue;
    }

    if (line.trim().length === 0) {
      flush();
      continue;
    }

    buffer.push(line);
  }

  // An unterminated fence still has to yield its text — a document ending
  // mid-code-block is malformed markdown, not a reason to drop the tail.
  flush();

  return blocks;
}

/**
 * Greedily pack units into pieces no larger than `maxTokens`.
 *
 * The joiner is charged for, which is not a rounding detail: packing 400 lines
 * joined by newlines adds 400 characters nobody measured, and the first version of
 * this overshot a 1,000-token ceiling by 6% for exactly that reason. Since
 * `estimateTokens` rounds up, a separator costs a whole token — an overcharge, and
 * the safe direction to be wrong in.
 */
function packUnits(
  units: string[],
  joiner: string,
  maxTokens: number,
): string[] {
  const pieces: string[] = [];
  const joinerTokens = estimateTokens(joiner);
  let current: string[] = [];
  let currentTokens = 0;

  for (const unit of units) {
    const cost = estimateTokens(unit) + (current.length > 0 ? joinerTokens : 0);
    if (current.length > 0 && currentTokens + cost > maxTokens) {
      pieces.push(current.join(joiner));
      current = [];
      currentTokens = 0;
      current.push(unit);
      currentTokens = estimateTokens(unit);
      continue;
    }
    current.push(unit);
    currentTokens += cost;
  }

  if (current.length > 0) {
    pieces.push(current.join(joiner));
  }

  return pieces;
}

/**
 * Last resort for a single indivisible unit — one enormous line with no sentence
 * breaks, such as a minified bundle or a base64 blob pasted into a fence.
 *
 * Slices on code points rather than UTF-16 units so a surrogate pair is never cut
 * in half, which would produce a replacement character in the stored text.
 */
function sliceByCodePoints(text: string, maxTokens: number): string[] {
  const points = [...text];
  const estimated = estimateTokens(text);
  if (estimated <= maxTokens) {
    return [text];
  }

  // Derive the ratio from this specific text rather than assuming a script: a
  // fixed chars-per-token constant is the exact mistake `estimateTokens` exists
  // to avoid.
  const charsPerToken = Math.max(1, Math.floor(points.length / estimated));
  const sliceLength = Math.max(1, maxTokens * charsPerToken);

  const out: string[] = [];
  for (let i = 0; i < points.length; i += sliceLength) {
    out.push(points.slice(i, i + sliceLength).join(''));
  }
  return out;
}

/**
 * Break a block that is too large for one chunk.
 *
 * Code is split on newlines: a line is the smallest unit of code that still means
 * something, and sentence-splitting source produces nonsense. Prose is split on
 * sentences. Either way, any unit still over the ceiling is sliced bluntly — that
 * path exists so the pipeline degrades instead of failing.
 */
function splitOversized(block: Block, maxTokens: number): string[] {
  if (estimateTokens(block.text) <= maxTokens) {
    return [block.text];
  }

  const joiner = block.isCode ? '\n' : ' ';
  const rawUnits = block.isCode
    ? block.text.split('\n')
    : block.text.split(SENTENCE_RE);

  const units = rawUnits.flatMap((unit) => sliceByCodePoints(unit, maxTokens));
  return packUnits(units, joiner, maxTokens);
}

/** Take trailing units while they fit the budget, charging for the joiner. */
function takeTail(units: string[], joiner: string, maxTokens: number): string {
  const joinerTokens = estimateTokens(joiner);
  const kept: string[] = [];
  let tokens = 0;

  for (let i = units.length - 1; i >= 0; i--) {
    const cost =
      estimateTokens(units[i]) + (kept.length > 0 ? joinerTokens : 0);
    if (tokens + cost > maxTokens) {
      break;
    }
    kept.unshift(units[i]);
    tokens += cost;
  }

  return kept.join(joiner).trim();
}

/**
 * The tail of a chunk, up to `maxTokens`, used to seed the next chunk's overlap.
 *
 * Three levels, each a fallback for the one above being too coarse. The first
 * version only walked whole lines, which meant that for any document whose
 * paragraphs are longer than the overlap budget — a 125-token paragraph against a
 * 60-token budget is entirely ordinary — the first line already overflowed and the
 * function returned nothing. Overlap silently did not happen, and nothing failed:
 * the chunks were valid, just missing the property they were supposed to have.
 * That is the kind of absence a test has to assert on directly, because no error
 * ever surfaces.
 *
 * Falling all the way through to words can cut mid-sentence. That is accepted:
 * overlap is duplicated context whose whole job is to keep a boundary-straddling
 * sentence retrievable, and a partial sentence serves that better than nothing.
 */
function tailWithin(text: string, maxTokens: number): string {
  if (maxTokens <= 0) {
    return '';
  }

  const lines = text.split('\n');
  const byLine = takeTail(lines, '\n', maxTokens);
  if (byLine.length > 0) {
    return byLine;
  }

  const lastLine = lines[lines.length - 1] ?? text;
  const bySentence = takeTail(lastLine.split(SENTENCE_RE), ' ', maxTokens);
  if (bySentence.length > 0) {
    return bySentence;
  }

  return takeTail(lastLine.split(/\s+/), ' ', maxTokens);
}

export function chunkMarkdown(markdown: string): MarkdownChunk[] {
  let blocks = parseBlocks(markdown);

  // A document of nothing but headings parses to zero blocks, because headings
  // are context rather than content. It still has text a user can search for, so
  // it falls back to being its own single chunk rather than becoming invisible.
  if (blocks.length === 0) {
    const trimmed = markdown.trim();
    if (trimmed.length === 0) {
      return [];
    }
    blocks = [{ text: trimmed, headingPath: [], isCode: false }];
  }

  const chunks: MarkdownChunk[] = [];
  const emit = (prefix: string, body: string) => {
    const content = prefix.length > 0 ? `${prefix}\n\n${body}` : body;
    chunks.push({
      chunkIndex: chunks.length,
      content,
      tokenCount: estimateTokens(content),
    });
  };

  // Consecutive blocks sharing a heading path form one section. Chunks never span
  // a section boundary and overlap is never carried across one: repeating the tail
  // of "Payroll" into the head of "Holidays" would put text under a heading it
  // does not belong to, which is worse than a missing overlap.
  let index = 0;
  while (index < blocks.length) {
    const headingPath = blocks[index].headingPath;
    const section: Block[] = [];
    while (
      index < blocks.length &&
      blocks[index].headingPath.length === headingPath.length &&
      blocks[index].headingPath.every((h, i) => h === headingPath[i])
    ) {
      section.push(blocks[index]);
      index++;
    }

    const prefix = headingPath.join(HEADING_PATH_SEPARATOR);
    // The prefix is repeated in every chunk of the section, so it comes out of the
    // budget — otherwise a deeply nested section silently produces chunks larger
    // than the target by the length of its own heading trail.
    const prefixTokens =
      prefix.length > 0 ? estimateTokens(`${prefix}\n\n`) : 0;
    const targetBody = Math.max(1, TARGET_CHUNK_TOKENS - prefixTokens);
    const maxBody = Math.max(1, MAX_CHUNK_TOKENS - prefixTokens);

    const pieces = section.flatMap((block) => splitOversized(block, maxBody));

    let current: string[] = [];
    let currentTokens = 0;
    // Pieces are rejoined with a blank line, which costs tokens like anything else.
    const pieceJoinerTokens = estimateTokens('\n\n');

    for (const piece of pieces) {
      const pieceTokens =
        estimateTokens(piece) + (current.length > 0 ? pieceJoinerTokens : 0);
      if (current.length > 0 && currentTokens + pieceTokens > targetBody) {
        const body = current.join('\n\n');
        emit(prefix, body);

        // Seed the next chunk with the tail of the one just emitted. Capped below
        // the target so a chunk can never be all overlap, which would stop the
        // walk making progress.
        const overlap = tailWithin(
          body,
          Math.min(CHUNK_OVERLAP_TOKENS, Math.floor(targetBody / 2)),
        );
        current = overlap.length > 0 ? [overlap] : [];
        currentTokens = overlap.length > 0 ? estimateTokens(overlap) : 0;
      }
      current.push(piece);
      currentTokens += pieceTokens;
    }

    if (current.length > 0) {
      emit(prefix, current.join('\n\n'));
    }
  }

  return chunks;
}
