import {
  EMBEDDING_DIMENSIONS,
  EmbeddingTask,
  FakeEmbeddingProvider,
  normalize,
} from './embedding-provider';

const magnitude = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
const cosine = (a: number[], b: number[]) =>
  a.reduce((s, x, i) => s + x * b[i], 0) / (magnitude(a) * magnitude(b));

describe('normalize', () => {
  it('scales a vector to unit length', () => {
    expect(magnitude(normalize([3, 4]))).toBeCloseTo(1, 10);
  });

  it('preserves direction', () => {
    const normalized = normalize([3, 4]);
    expect(normalized[0]).toBeCloseTo(0.6, 10);
    expect(normalized[1]).toBeCloseTo(0.8, 10);
  });

  /**
   * The measured case: Gemini returns a 768-dim vector at norm ~0.586 because
   * truncating a Matryoshka embedding leaves the remainder unnormalised.
   */
  it('brings an under-length vector up to unit length', () => {
    const under = new Array<number>(768).fill(0.586 / Math.sqrt(768));
    expect(magnitude(under)).toBeCloseTo(0.586, 3);
    expect(magnitude(normalize(under))).toBeCloseTo(1, 10);
  });

  it('leaves a zero vector alone rather than dividing by zero', () => {
    const zeros = new Array<number>(8).fill(0);
    expect(normalize(zeros)).toEqual(zeros);
    expect(normalize(zeros).every((v) => Number.isFinite(v))).toBe(true);
  });

  /**
   * Normalising twice must be a no-op. If it were not, a vector that made a round
   * trip through storage would drift.
   */
  it('is idempotent', () => {
    const once = normalize([1, 2, 3, 4]);
    const twice = normalize(once);
    once.forEach((v, i) => expect(twice[i]).toBeCloseTo(v, 12));
  });
});

describe('FakeEmbeddingProvider', () => {
  const provider = new FakeEmbeddingProvider();

  it('returns one vector per input, in order', async () => {
    const vectors = await provider.embed(
      ['first', 'second', 'third'],
      EmbeddingTask.DOCUMENT,
    );
    expect(vectors).toHaveLength(3);

    const again = await provider.embed(['second'], EmbeddingTask.DOCUMENT);
    expect(vectors[1]).toEqual(again[0]);
  });

  it('returns an empty array for no input', async () => {
    expect(await provider.embed([], EmbeddingTask.DOCUMENT)).toEqual([]);
  });

  it('produces vectors of the column-and-index dimensionality', async () => {
    const [vector] = await provider.embed(['text'], EmbeddingTask.DOCUMENT);
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(provider.dimensions).toBe(EMBEDDING_DIMENSIONS);
  });

  it('produces unit-length vectors, like the real provider', async () => {
    const vectors = await provider.embed(
      ['alpha', 'beta', 'a much longer piece of text with several words in it'],
      EmbeddingTask.DOCUMENT,
    );
    for (const vector of vectors) {
      expect(magnitude(vector)).toBeCloseTo(1, 10);
    }
  });

  /**
   * Determinism is the whole point: a test suite whose vectors change between runs
   * cannot assert anything about ordering.
   */
  it('is deterministic across calls', async () => {
    const [a] = await provider.embed(['stable'], EmbeddingTask.DOCUMENT);
    const [b] = await new FakeEmbeddingProvider().embed(
      ['stable'],
      EmbeddingTask.DOCUMENT,
    );
    expect(a).toEqual(b);
  });

  it('gives different vectors to different texts', async () => {
    const [a, b] = await provider.embed(
      ['one thing', 'another thing'],
      EmbeddingTask.DOCUMENT,
    );
    expect(a).not.toEqual(b);
  });

  /** Mirrors the real model, where task type changes the vector. */
  it('embeds the same text differently as a query and as a document', async () => {
    const [asDocument] = await provider.embed(['text'], EmbeddingTask.DOCUMENT);
    const [asQuery] = await provider.embed(['text'], EmbeddingTask.QUERY);
    expect(asDocument).not.toEqual(asQuery);
  });

  /**
   * Vectors must point in varied directions. If every component were positive the
   * whole space would crowd into one orthant, every pair would score near 1.0, and
   * a ranking test would pass no matter what the code under test did.
   */
  it('spreads vectors rather than crowding them together', async () => {
    const texts = Array.from({ length: 12 }, (_, i) => `document number ${i}`);
    const vectors = await provider.embed(texts, EmbeddingTask.DOCUMENT);

    for (let i = 0; i < vectors.length; i++) {
      for (let j = i + 1; j < vectors.length; j++) {
        expect(Math.abs(cosine(vectors[i], vectors[j]))).toBeLessThan(0.3);
      }
    }
  });

  /**
   * Guards against the fake accidentally looking semantic. It is not, and a test
   * elsewhere that assumed it was would be asserting a property of SHA-256.
   */
  it('is not semantic — related words are no closer than unrelated ones', async () => {
    const [cat, kitten, tuesday] = await provider.embed(
      ['cat', 'kitten', 'tuesday'],
      EmbeddingTask.DOCUMENT,
    );
    expect(Math.abs(cosine(cat, kitten))).toBeLessThan(0.3);
    expect(Math.abs(cosine(cat, tuesday))).toBeLessThan(0.3);
  });
});
