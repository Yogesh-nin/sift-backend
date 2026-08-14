/**
 * A local, deliberately approximate token count.
 *
 * Gemini exposes a real `countTokens` endpoint, and it is not used here: it is a
 * network round trip, and the chunker needs a count for every candidate boundary
 * it considers, not just for the chunks it settles on. Calling it would turn a
 * pure function into an async one, make chunking untestable offline, and spend
 * quota on bookkeeping. The number this produces feeds two things — where chunk
 * boundaries fall, and the `tokenCount` column — and both tolerate being off by
 * a fraction as long as the error is bounded and in the safe direction.
 *
 * **The naive `length / 4` rule is not bounded, and this project has already been
 * bitten by exactly that assumption.** D-53 records the JSON body limit turning
 * out to be language-dependent, because one layer counted bytes while another
 * counted UTF-16 code units, so 50,000 Japanese characters blew a limit that
 * 100,000 English ones did not. Token counting has the same shape of failure:
 * `length / 4` is roughly right for English prose and wrong by a factor of about
 * four for CJK, where a character is very nearly a token on its own. A CJK
 * document chunked on that estimate would produce chunks four times their
 * intended size — and once past the model's 8,192-token input ceiling, the
 * embedding call fails outright on content that looks unremarkable.
 *
 * So CJK-range characters are counted at a heavier rate than Latin ones. This is
 * still an estimate and is not claimed to match Gemini's tokenizer; it is claimed
 * to be wrong by a similar factor in every script rather than by a wildly
 * different one in each.
 */

/**
 * Characters that carry roughly one token each: CJK ideographs, kana, Hangul, and
 * the CJK punctuation that surrounds them. Everything outside these ranges is
 * treated as alphabetic-ish and amortised over several characters per token.
 */
const CJK_PATTERN = /[ᄀ-ᇿ⺀-〿぀-ゟ゠-ヿ㄰-㆏㐀-䶿一-鿿ꥠ-꥿가-힯豈-﫿＀-ﾟ]/gu;

/** Latin/Cyrillic/etc. text averages near four characters per token. */
const CHARS_PER_TOKEN_ALPHABETIC = 4;

/** CJK sits near one token per character; 1 is the conservative end of that. */
const CHARS_PER_TOKEN_CJK = 1;

export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }

  const cjkCount = (text.match(CJK_PATTERN) ?? []).length;
  // Uses code-point length, not `.length`: `.length` counts UTF-16 code units, so
  // an emoji or a rare ideograph outside the BMP counts twice. That is the same
  // units mismatch D-53 was about, and it is cheap to not repeat it.
  const totalCount = [...text].length;
  const otherCount = Math.max(0, totalCount - cjkCount);

  return Math.ceil(
    cjkCount / CHARS_PER_TOKEN_CJK + otherCount / CHARS_PER_TOKEN_ALPHABETIC,
  );
}
