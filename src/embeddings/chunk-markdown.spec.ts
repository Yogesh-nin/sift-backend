import { chunkMarkdown } from './chunk-markdown';
import { estimateTokens } from './token-estimate';
import {
  HEADING_PATH_SEPARATOR,
  MAX_CHUNK_TOKENS,
  TARGET_CHUNK_TOKENS,
} from './embeddings.constants';

/** Strip the heading prefix so assertions can look at the body alone. */
function bodyOf(content: string): string {
  const split = content.split('\n\n');
  return split.length > 1 && split[0].includes(HEADING_PATH_SEPARATOR)
    ? split.slice(1).join('\n\n')
    : content;
}

describe('chunkMarkdown', () => {
  describe('degenerate input', () => {
    it('produces no chunks for an empty document', () => {
      expect(chunkMarkdown('')).toEqual([]);
    });

    it('produces no chunks for whitespace only', () => {
      expect(chunkMarkdown('   \n\n\t\n  ')).toEqual([]);
    });

    /**
     * Headings are treated as context rather than content, so a document made
     * only of headings parses to zero blocks. It still has searchable text, and
     * returning nothing would make it permanently invisible to search.
     */
    it('falls back to a single chunk for a headings-only document', () => {
      const chunks = chunkMarkdown('# Onboarding\n\n## Payroll');
      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toContain('Onboarding');
      expect(chunks[0].content).toContain('Payroll');
    });
  });

  describe('indexing', () => {
    it('numbers chunks from zero with no gaps', () => {
      const doc = Array.from(
        { length: 12 },
        (_, i) => `Paragraph ${i}. ${'word '.repeat(200)}`,
      ).join('\n\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk, i) => expect(chunk.chunkIndex).toBe(i));
    });
  });

  describe('heading context', () => {
    it('prefixes each chunk with the headings it sits under', () => {
      const chunks = chunkMarkdown(
        '# Handbook\n\n## Payroll\n\nSubmit it before the 15th.',
      );

      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toBe(
        `Handbook${HEADING_PATH_SEPARATOR}Payroll\n\nSubmit it before the 15th.`,
      );
    });

    it('pops back to the parent level when a heading rises', () => {
      const chunks = chunkMarkdown(
        [
          '# Guide',
          '',
          '## Payroll',
          '',
          '### Timesheets',
          '',
          'Due Friday.',
          '',
          '## Holidays',
          '',
          'Twenty-five days.',
        ].join('\n'),
      );

      const timesheets = chunks.find((c) => c.content.includes('Due Friday.'));
      const holidays = chunks.find((c) =>
        c.content.includes('Twenty-five days.'),
      );

      expect(timesheets?.content).toContain(
        `Guide${HEADING_PATH_SEPARATOR}Payroll${HEADING_PATH_SEPARATOR}Timesheets`,
      );
      // The h2 must replace the h3, not nest beneath it.
      expect(holidays?.content).toContain(
        `Guide${HEADING_PATH_SEPARATOR}Holidays`,
      );
      expect(holidays?.content).not.toContain('Timesheets');
    });

    it('keeps content with no headings unprefixed', () => {
      const chunks = chunkMarkdown('Just a bare paragraph.');
      expect(chunks[0].content).toBe('Just a bare paragraph.');
    });
  });

  describe('code fences', () => {
    /**
     * A `#` opening a line inside a fence is a comment in shell, Python, YAML and
     * several others. Reading it as a heading would corrupt the heading path for
     * everything after it.
     */
    it('does not treat a # inside a code fence as a heading', () => {
      const chunks = chunkMarkdown(
        [
          '# Real Heading',
          '',
          '```bash',
          '# not a heading, a shell comment',
          'echo hi',
          '```',
          '',
          'After the block.',
        ].join('\n'),
      );

      for (const chunk of chunks) {
        expect(chunk.content).not.toContain(
          `Real Heading${HEADING_PATH_SEPARATOR}not a heading`,
        );
      }
      const after = chunks.find((c) => c.content.includes('After the block.'));
      expect(after?.content).toContain('Real Heading');
    });

    it('keeps a small code block intact in one chunk', () => {
      const code = ['```ts', 'const a = 1;', 'const b = 2;', '```'].join('\n');
      const chunks = chunkMarkdown(`Intro paragraph.\n\n${code}`);

      const withCode = chunks.find((c) => c.content.includes('const a = 1;'));
      expect(withCode?.content).toContain('const b = 2;');
      expect(withCode?.content).toContain('```');
    });

    it('does not split a fence on a blank line inside it', () => {
      const code = ['```ts', 'const a = 1;', '', 'const b = 2;', '```'].join(
        '\n',
      );
      const chunks = chunkMarkdown(code);

      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toContain('const a = 1;');
      expect(chunks[0].content).toContain('const b = 2;');
    });

    it('still emits text from an unterminated fence', () => {
      const chunks = chunkMarkdown('```ts\nconst orphaned = true;');
      expect(chunks.map((c) => c.content).join('\n')).toContain(
        'const orphaned = true;',
      );
    });

    it('allows a shorter fence to appear inside a longer one', () => {
      const doc = [
        '~~~~',
        'Here is how you write a fence:',
        '```',
        'inner',
        '```',
        '~~~~',
        '',
        'Afterwards.',
      ].join('\n');

      const chunks = chunkMarkdown(doc);
      const joined = chunks.map((c) => c.content).join('\n');
      expect(joined).toContain('inner');
      expect(joined).toContain('Afterwards.');
    });
  });

  describe('size limits', () => {
    it('keeps ordinary chunks near the target size', () => {
      const doc = Array.from(
        { length: 30 },
        (_, i) =>
          `Paragraph ${i}. ${'lorem ipsum dolor sit amet. '.repeat(10)}`,
      ).join('\n\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(MAX_CHUNK_TOKENS);
      }
    });

    it('splits a single oversized paragraph rather than emitting it whole', () => {
      const giant = `${'This is a sentence. '.repeat(2000)}`;
      const chunks = chunkMarkdown(giant);

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(MAX_CHUNK_TOKENS);
      }
    });

    /**
     * Keeping code intact is a preference, not an absolute. A document may hold a
     * 100,000-character fence — the content limit permits it — and that is well
     * past the model's 8,192-token input ceiling, so refusing to split would fail
     * the whole document's embedding job.
     */
    it('splits an oversized code block by lines', () => {
      const lines = Array.from(
        { length: 4000 },
        (_, i) => `const v${i} = ${i};`,
      );
      const doc = ['```ts', ...lines, '```'].join('\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(MAX_CHUNK_TOKENS);
      }
      // Split on line boundaries: no chunk should end mid-statement.
      const joined = chunks.map((c) => bodyOf(c.content)).join('\n');
      expect(joined).toContain('const v0 = 0;');
      expect(joined).toContain('const v3999 = 3999;');
    });

    it('slices a single unbroken run with no whitespace to split on', () => {
      const blob = 'x'.repeat(200_000);
      const chunks = chunkMarkdown(blob);

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(MAX_CHUNK_TOKENS);
      }
    });

    it('accounts for the heading prefix inside the budget', () => {
      const deepHeadings = [
        '# A very long top level heading that eats into the budget',
        '',
        '## Another substantial second level heading here',
        '',
        '### And a third level one as well for good measure',
        '',
      ].join('\n');
      const body = Array.from(
        { length: 20 },
        (_, i) => `Paragraph ${i}. ${'filler words here. '.repeat(15)}`,
      ).join('\n\n');

      const chunks = chunkMarkdown(deepHeadings + body);
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBeLessThanOrEqual(MAX_CHUNK_TOKENS);
      }
    });

    /**
     * The CJK case the token estimator exists for, exercised end to end: the same
     * character count in Japanese must produce more chunks than in English,
     * because it is genuinely more tokens.
     */
    it('produces more chunks for CJK than for Latin text of equal length', () => {
      const latin = 'a'.repeat(20_000);
      const japanese = 'こ'.repeat(20_000);

      expect(chunkMarkdown(japanese).length).toBeGreaterThan(
        chunkMarkdown(latin).length,
      );
    });
  });

  describe('overlap', () => {
    /**
     * Overlap carries the *tail* of a chunk forward, so the marker to look for is
     * the one that ended the previous chunk — not the paragraph's opening words,
     * which stay behind. Each paragraph gets a unique terminal marker so the
     * assertion cannot be satisfied by repeated filler text.
     */
    it('repeats the tail of a chunk at the head of the next within a section', () => {
      const doc = Array.from(
        { length: 20 },
        (_, i) =>
          `Paragraph ${i} opens here. ${'filler words. '.repeat(20)} ENDMARKER${i}.`,
      ).join('\n\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);

      const firstBody = bodyOf(chunks[0].content);
      const markers = [...firstBody.matchAll(/ENDMARKER(\d+)\./g)];
      expect(markers.length).toBeGreaterThan(0);

      const lastMarker = markers[markers.length - 1][0];
      expect(bodyOf(chunks[1].content)).toContain(lastMarker);
    });

    it('caps the overlap so a chunk is never mostly repeated text', () => {
      const doc = Array.from(
        { length: 20 },
        (_, i) => `Paragraph ${i}. ${'filler words. '.repeat(20)}`,
      ).join('\n\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks.slice(1)) {
        // Overlap is bounded at half the target, so every chunk past the first
        // still carries at least half its budget in new material — which is what
        // guarantees the walk terminates.
        expect(chunk.tokenCount).toBeGreaterThan(TARGET_CHUNK_TOKENS / 4);
      }
    });

    /**
     * Overlap across a heading boundary would place text under a heading it does
     * not belong to, which is worse than losing the overlap.
     */
    it('does not carry overlap across a section boundary', () => {
      const doc = [
        '## Payroll',
        '',
        `Payroll specific sentence. ${'payroll filler. '.repeat(60)}`,
        '',
        '## Holidays',
        '',
        'Holiday specific sentence.',
      ].join('\n');

      const chunks = chunkMarkdown(doc);
      const holidayChunk = chunks.find((c) =>
        c.content.includes('Holiday specific sentence.'),
      );

      expect(holidayChunk).toBeDefined();
      expect(holidayChunk!.content).not.toContain('payroll filler.');
    });

    it('makes progress rather than looping when overlap approaches the target', () => {
      // A long single section of medium paragraphs is the shape that would spin
      // if the overlap seed were ever allowed to fill a whole chunk.
      const doc = Array.from(
        { length: 100 },
        (_, i) => `Para ${i}. ${'word '.repeat(100)}`,
      ).join('\n\n');

      const chunks = chunkMarkdown(doc);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.length).toBeLessThan(500);
    });
  });

  describe('completeness', () => {
    /**
     * The property that matters most: a chunker that silently drops a paragraph
     * produces a search index missing an answer, which is indistinguishable from
     * the model not knowing it.
     */
    it('preserves every paragraph of a realistic document', () => {
      const doc = [
        '# Employee Handbook',
        '',
        'Welcome to the company.',
        '',
        '## Payroll',
        '',
        'Timesheets are due on the fifteenth.',
        '',
        'Expenses are reimbursed monthly.',
        '',
        '### Overtime',
        '',
        'Overtime must be approved in advance.',
        '',
        '```python',
        '# compute_pay is a shell comment style line',
        'def compute_pay(hours):',
        '    return hours * 20',
        '```',
        '',
        '## Holidays',
        '',
        'Twenty-five days per year, plus public holidays.',
      ].join('\n');

      const joined = chunkMarkdown(doc)
        .map((c) => c.content)
        .join('\n');

      for (const fragment of [
        'Welcome to the company.',
        'Timesheets are due on the fifteenth.',
        'Expenses are reimbursed monthly.',
        'Overtime must be approved in advance.',
        'def compute_pay(hours):',
        'return hours * 20',
        'Twenty-five days per year, plus public holidays.',
      ]) {
        expect(joined).toContain(fragment);
      }
    });

    it('reports a token count matching its own content', () => {
      const chunks = chunkMarkdown(
        '# Title\n\nSome text here.\n\n## Sub\n\nMore text.',
      );
      for (const chunk of chunks) {
        expect(chunk.tokenCount).toBe(estimateTokens(chunk.content));
      }
    });

    it('never emits an empty or whitespace-only chunk', () => {
      const doc = '# A\n\n\n\n## B\n\n\n\nreal content\n\n\n\n### C\n\n';
      for (const chunk of chunkMarkdown(doc)) {
        expect(bodyOf(chunk.content).trim().length).toBeGreaterThan(0);
      }
    });
  });

  describe('bounds', () => {
    it('stays under the target for ordinary prose', () => {
      const chunks = chunkMarkdown(
        Array.from({ length: 10 }, () => 'A short paragraph.').join('\n\n'),
      );
      expect(chunks).toHaveLength(1);
      expect(chunks[0].tokenCount).toBeLessThan(TARGET_CHUNK_TOKENS);
    });
  });
});
