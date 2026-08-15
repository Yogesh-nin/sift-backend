import {
  SYSTEM_INSTRUCTION,
  buildUserMessage,
  deriveTitle,
  orderPassages,
  selectHistory,
  toCitations,
  type RetrievedPassage,
} from './build-prompt';
import { CONTEXT_CLOSE_TAG, CONTEXT_OPEN_TAG } from './chat-provider';
import { DERIVED_TITLE_MAX_LENGTH } from './chat.constants';

const passage = (
  overrides: Partial<RetrievedPassage> = {},
): RetrievedPassage => ({
  chunkId: 'chunk-1',
  documentId: 'doc-1',
  documentTitle: 'Employee Handbook',
  chunkIndex: 0,
  content: 'Expenses are reimbursed monthly.',
  score: 0.7,
  stale: false,
  ...overrides,
});

describe('SYSTEM_INSTRUCTION', () => {
  // These are not "the prompt contains a word" tests for their own sake. Each
  // asserts one of the four mechanisms the file's own comment claims does the
  // grounding work, so removing a mechanism fails a test rather than silently
  // weakening the only defence against hallucination the system has.
  it('names the context delimiters the user message actually uses', () => {
    expect(SYSTEM_INSTRUCTION).toContain(CONTEXT_OPEN_TAG);
    expect(SYSTEM_INSTRUCTION).toContain(CONTEXT_CLOSE_TAG);
  });

  it('tells the model to refuse rather than guess, in the exact words it should open with', () => {
    expect(SYSTEM_INSTRUCTION).toContain("I don't know");
    expect(SYSTEM_INSTRUCTION).toMatch(/do not guess/i);
  });

  it('forbids falling back on general knowledge', () => {
    expect(SYSTEM_INSTRUCTION).toMatch(/only the supplied passages/i);
    expect(SYSTEM_INSTRUCTION).toMatch(/do not use general knowledge/i);
  });

  it('requires a citation for every claim', () => {
    expect(SYSTEM_INSTRUCTION).toMatch(/cite every claim/i);
  });
});

describe('orderPassages', () => {
  it('keeps the most relevant document first', () => {
    const ordered = orderPassages([
      passage({ documentId: 'doc-b', chunkId: 'b1', score: 0.4 }),
      passage({ documentId: 'doc-a', chunkId: 'a1', score: 0.9 }),
    ]);

    expect(ordered.map((p) => p.documentId)).toEqual(['doc-a', 'doc-b']);
  });

  it('reads a document forwards even when a later chunk scored higher', () => {
    // The case the function exists for: chunk 5 outranks chunk 4, but they are
    // consecutive prose with a deliberate overlap, so presenting 5 first hands the
    // model a paragraph that begins mid-argument.
    const ordered = orderPassages([
      passage({ chunkId: 'c5', chunkIndex: 5, score: 0.9 }),
      passage({ chunkId: 'c4', chunkIndex: 4, score: 0.6 }),
    ]);

    expect(ordered.map((p) => p.chunkIndex)).toEqual([4, 5]);
  });

  it('ranks documents by their best chunk, not by their average or their first', () => {
    // doc-b's best chunk (0.95) beats doc-a's best (0.8), even though doc-a has
    // more chunks and a higher mean.
    const ordered = orderPassages([
      passage({
        documentId: 'doc-a',
        chunkId: 'a1',
        chunkIndex: 0,
        score: 0.8,
      }),
      passage({
        documentId: 'doc-a',
        chunkId: 'a2',
        chunkIndex: 1,
        score: 0.79,
      }),
      passage({
        documentId: 'doc-b',
        chunkId: 'b1',
        chunkIndex: 7,
        score: 0.95,
      }),
    ]);

    expect(ordered.map((p) => p.chunkId)).toEqual(['b1', 'a1', 'a2']);
  });

  it('returns an empty list unchanged', () => {
    expect(orderPassages([])).toEqual([]);
  });

  it('does not mutate its argument', () => {
    const input = [
      passage({ chunkId: 'c5', chunkIndex: 5, score: 0.9 }),
      passage({ chunkId: 'c4', chunkIndex: 4, score: 0.6 }),
    ];
    orderPassages(input);
    expect(input.map((p) => p.chunkId)).toEqual(['c5', 'c4']);
  });
});

describe('toCitations', () => {
  it('numbers passages from 1 in presentation order', () => {
    const citations = toCitations([
      passage({ chunkId: 'first' }),
      passage({ chunkId: 'second' }),
    ]);

    expect(citations.map((c) => [c.marker, c.chunkId])).toEqual([
      [1, 'first'],
      [2, 'second'],
    ]);
  });

  it('snapshots the title and score rather than referencing them', () => {
    const [citation] = toCitations([
      passage({ documentTitle: 'Handbook v1', score: 0.61, stale: true }),
    ]);

    expect(citation).toMatchObject({
      documentTitle: 'Handbook v1',
      score: 0.61,
      stale: true,
    });
  });
});

describe('buildUserMessage', () => {
  it('wraps passages in the delimiters the system instruction names', () => {
    const message = buildUserMessage('How do expenses work?', [passage()]);

    expect(message).toContain(CONTEXT_OPEN_TAG);
    expect(message).toContain(CONTEXT_CLOSE_TAG);
    expect(message.indexOf(CONTEXT_OPEN_TAG)).toBeLessThan(
      message.indexOf(CONTEXT_CLOSE_TAG),
    );
  });

  it('puts the question last, after the context', () => {
    const message = buildUserMessage('How do expenses work?', [passage()]);

    expect(message.indexOf(CONTEXT_CLOSE_TAG)).toBeLessThan(
      message.indexOf('Question: How do expenses work?'),
    );
  });

  it('numbers passages to match their citation markers', () => {
    const ordered = orderPassages([
      passage({ chunkId: 'a', documentId: 'doc-a', score: 0.9 }),
      passage({ chunkId: 'b', documentId: 'doc-b', score: 0.5 }),
    ]);
    const message = buildUserMessage('q', ordered);
    const citations = toCitations(ordered);

    // The numbers in the prompt and the markers stored against the answer have to
    // be the same numbers, or every citation the model produces points at the
    // wrong source.
    for (const citation of citations) {
      expect(message).toContain(
        `[${citation.marker}] ${citation.documentTitle}`,
      );
    }
  });

  it('flags a stale passage so the model can caveat it', () => {
    const message = buildUserMessage('q', [passage({ stale: true })]);
    expect(message).toContain('(possibly out of date)');
  });

  it('omits the caveat for a fresh passage', () => {
    const message = buildUserMessage('q', [passage({ stale: false })]);
    expect(message).not.toContain('possibly out of date');
  });

  it('emits no context block at all when nothing was retrieved', () => {
    const message = buildUserMessage('How do expenses work?', []);

    // An empty <context></context> reads as "the context is empty, answer from
    // what you know". Its absence, plus an explicit sentence, is the clearer
    // signal in the case where refusing matters most.
    expect(message).not.toContain(CONTEXT_OPEN_TAG);
    expect(message).toContain('No passages were found');
    expect(message).toContain('Question: How do expenses work?');
  });

  it('includes the passage text verbatim, heading breadcrumb and all', () => {
    const content = 'Handbook › Payroll\n\nExpenses are reimbursed monthly.';
    expect(buildUserMessage('q', [passage({ content })])).toContain(content);
  });
});

describe('selectHistory', () => {
  const turn = (role: 'user' | 'assistant', content: string) => ({
    role,
    content,
  });

  it('keeps everything when it fits', () => {
    const turns = [turn('user', 'hi'), turn('assistant', 'hello')];
    expect(selectHistory(turns, 1000)).toEqual(turns);
  });

  it('drops the oldest turns first, keeping recency', () => {
    const turns = [
      turn('user', 'a'.repeat(400)),
      turn('assistant', 'b'.repeat(400)),
      turn('user', 'c'.repeat(40)),
    ];

    const kept = selectHistory(turns, 30);

    // Only the last turn fits (~10 estimated tokens); the older 100-token ones
    // do not.
    expect(kept).toHaveLength(1);
    expect(kept[0].content).toBe('c'.repeat(40));
  });

  it('preserves chronological order in what it keeps', () => {
    const turns = [
      turn('user', 'first'),
      turn('assistant', 'second'),
      turn('user', 'third'),
    ];

    expect(selectHistory(turns, 1000).map((t) => t.content)).toEqual([
      'first',
      'second',
      'third',
    ]);
  });

  it('returns nothing when even the newest turn exceeds the budget', () => {
    expect(selectHistory([turn('user', 'x'.repeat(4000))], 10)).toEqual([]);
  });

  it('handles an empty history', () => {
    expect(selectHistory([], 100)).toEqual([]);
  });

  it('budgets CJK by character, not by length/4', () => {
    // D-63's units trap. 40 Japanese characters is ~40 tokens, not ~10, so a
    // 20-token budget must reject it. Getting this wrong bills four times the
    // intended budget on a Japanese conversation.
    const japanese = turn('user', 'あ'.repeat(40));
    expect(selectHistory([japanese], 20)).toEqual([]);
    expect(selectHistory([japanese], 60)).toEqual([japanese]);
  });
});

describe('deriveTitle', () => {
  it('uses a short question as-is', () => {
    expect(deriveTitle('How do expenses work?')).toBe('How do expenses work?');
  });

  it('collapses whitespace', () => {
    expect(deriveTitle('  How   do\nexpenses work? ')).toBe(
      'How do expenses work?',
    );
  });

  it('truncates a long question on a word boundary', () => {
    const title = deriveTitle(`${'word '.repeat(40)}end`);

    expect(title.length).toBeLessThanOrEqual(DERIVED_TITLE_MAX_LENGTH + 1);
    expect(title.endsWith('…')).toBe(true);
    // Cut between words, so no partial word before the ellipsis.
    expect(title).not.toMatch(/wor…$/);
  });

  it('truncates mid-token when there is no usable word boundary', () => {
    // A CJK question has no spaces at all, so insisting on a boundary would
    // truncate it to nothing.
    const title = deriveTitle('あ'.repeat(200));

    expect(title.endsWith('…')).toBe(true);
    expect(title.length).toBe(DERIVED_TITLE_MAX_LENGTH + 1);
  });

  it('does not truncate at exactly the limit', () => {
    const exact = 'a'.repeat(DERIVED_TITLE_MAX_LENGTH);
    expect(deriveTitle(exact)).toBe(exact);
  });
});
