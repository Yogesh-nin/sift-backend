import { estimateTokens } from './token-estimate';

describe('estimateTokens', () => {
  it('returns zero for empty input', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('amortises Latin text over roughly four characters per token', () => {
    const text = 'a'.repeat(400);
    expect(estimateTokens(text)).toBe(100);
  });

  /**
   * The point of the whole function. A naive `length / 4` would report 25 here,
   * when the real count is near 100 — the four-times underestimate that would let
   * a CJK chunk sail past the model's input ceiling while looking well within it.
   */
  it('counts CJK far more heavily than Latin text of the same length', () => {
    const japanese = 'こ'.repeat(100);
    const latin = 'a'.repeat(100);

    expect(estimateTokens(japanese)).toBe(100);
    expect(estimateTokens(latin)).toBe(25);
    expect(estimateTokens(japanese)).toBeGreaterThan(estimateTokens(latin) * 3);
  });

  it('handles Hangul and Chinese, not only Japanese', () => {
    expect(estimateTokens('한'.repeat(50))).toBe(50);
    expect(estimateTokens('中'.repeat(50))).toBe(50);
  });

  it('mixes scripts additively', () => {
    // 40 Latin characters (10 tokens) plus 10 ideographs (10 tokens).
    expect(estimateTokens('a'.repeat(40) + '中'.repeat(10))).toBe(20);
  });

  /**
   * An emoji is two UTF-16 code units and one code point. Counting `.length`
   * would double it — the same units mismatch that produced the body-limit bug
   * recorded in D-53.
   */
  it('counts astral-plane characters once, not twice', () => {
    const emoji = '😀'.repeat(4); // 4 code points, 8 UTF-16 units
    expect(estimateTokens(emoji)).toBe(1);
  });

  it('never returns a fractional count', () => {
    for (const text of ['a', 'ab', 'abc', 'abcde', '中a']) {
      expect(Number.isInteger(estimateTokens(text))).toBe(true);
    }
  });
});
