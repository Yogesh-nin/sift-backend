import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GoogleGenAI, type EmbedContentResponse } from '@google/genai';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';

/**
 * How a text is being used, which the model is told so it can embed accordingly.
 *
 * This is not decoration. `gemini-embedding-001` produces a *different* vector for
 * the same string depending on the task, because a question and the passage that
 * answers it are not similar texts — they are complementary ones. Embedding both
 * as `RETRIEVAL_DOCUMENT` compares a question to other questions, which is the
 * wrong axis and quietly costs retrieval quality rather than failing.
 *
 * Measured on this project's own key: a payroll question against the passage that
 * answers it scores 0.6697 asymmetrically, against 0.5394 for an unrelated
 * sentence about a dog. **Note how high that floor is** — arbitrary text scores
 * 0.54, so there is no absolute cosine threshold separating "relevant" from
 * "irrelevant". Only the ranking is meaningful. M4 must not ship a
 * `similarity > 0.5` cutoff, and M5 must not use one to decide whether it knows
 * the answer.
 */
export enum EmbeddingTask {
  /** Text being stored and searched over — a chunk. */
  DOCUMENT = 'RETRIEVAL_DOCUMENT',
  /** Text being searched with — a user's query. */
  QUERY = 'RETRIEVAL_QUERY',
}

/**
 * The seam between "this code needs vectors" and "an API produced them".
 *
 * An abstract class rather than an interface, for the same reason as
 * `MailerService`: it is then its own DI token, so tests can substitute a fake
 * without a single call site knowing. That matters more here than it does for
 * mail — without it, every e2e test of the pipeline would need a live API key, a
 * network round trip, and tolerance for a model that is allowed to return
 * slightly different numbers tomorrow.
 */
@Injectable()
export abstract class EmbeddingProvider {
  /** Vectors come back in the same order as `texts`, one per input. */
  abstract embed(texts: string[], task: EmbeddingTask): Promise<number[][]>;

  /** The dimensionality every vector this provider returns will have. */
  abstract readonly dimensions: number;
}

/**
 * The dimension the `chunks.embedding` column and its HNSW index are built for.
 *
 * `gemini-embedding-001` defaults to 3072. That default is unusable here and the
 * reason is a hard limit rather than a preference: **pgvector cannot build an HNSW
 * index on a `vector` with more than 2000 dimensions.** At 3072 every similarity
 * search degrades to a sequential scan of the entire chunk table, which is exactly
 * the property a vector index exists to provide. The alternatives were 1536 (also
 * indexable, twice the storage) or switching the column to `halfvec`, which raises
 * the index ceiling to 4000 at half precision. 768 keeps the schema, the migration
 * and the index already built in M0 unchanged, and is ample for a corpus of this
 * size.
 */
export const EMBEDDING_DIMENSIONS = 768;

const EMBEDDING_MODEL = 'gemini-embedding-001';

/**
 * Scale a vector to unit length.
 *
 * Required by the model's documentation whenever `outputDimensionality` is below
 * the native 3072 — truncating a Matryoshka embedding drops the tail of the vector
 * and leaves the remainder no longer normalised. Measured on this project's key at
 * norm **0.586** for a 768-dim output, so the requirement is real and not
 * theoretical.
 *
 * What it does *not* fix is worth stating precisely, because the honest version of
 * this is less dramatic than it first appears: cosine similarity is scale
 * invariant, and `vector_cosine_ops` — the operator class this project's HNSW index
 * actually uses — ranks an unnormalised vector identically. Skipping this would not
 * corrupt search results. It is done because stored vectors should be canonical:
 * cosine then reduces to a dot product, `vector_ip_ops` stays available as a faster
 * option, and any similarity score handed to a client means what it claims to.
 */
export function normalize(vector: number[]): number[] {
  let sumOfSquares = 0;
  for (const value of vector) {
    sumOfSquares += value * value;
  }
  const magnitude = Math.sqrt(sumOfSquares);

  // A zero vector has no direction to preserve. Returning it unchanged is the only
  // option that isn't a division by zero, and it is not silently swallowed: a zero
  // vector from the API would be a real anomaly, so the caller checks for it.
  if (magnitude === 0) {
    return vector;
  }

  return vector.map((value) => value / magnitude);
}

/**
 * Whether a vector points anywhere at all.
 *
 * The check `normalize`'s comment promises and nothing used to perform. A vector
 * of all zeros — or one carrying a `NaN` — survives normalisation unchanged and
 * looks entirely ordinary in storage, and the damage surfaces much later and
 * somewhere else: **pgvector returns `NaN` for cosine distance against a zero
 * vector**, `1 - NaN` is `NaN`, and `JSON.stringify` turns that into `null`. So a
 * single directionless vector puts `"score": null` on the wire against a contract
 * that promises a number, and a directionless *query* vector does it to every
 * result at once.
 *
 * Rejecting it here catches both paths, since search and the worker embed through
 * the same provider.
 */
export function hasDirection(values: number[]): boolean {
  let sumOfSquares = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) return false;
    sumOfSquares += value * value;
  }
  return sumOfSquares > 0;
}

@Injectable()
export class GeminiEmbeddingProvider extends EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  private readonly logger = new Logger('GeminiEmbeddingProvider');
  private readonly client: GoogleGenAI;

  constructor(config: ConfigService) {
    super();
    this.client = new GoogleGenAI({
      apiKey: config.get<string>('GEMINI_API_KEY'),
    });
  }

  /**
   * One request for all of a document's chunks, not one per chunk.
   *
   * Verified against the live API before relying on it: passing an array to
   * `contents` returns one vector per element, in order. A 40-chunk document is
   * therefore a single call against the rate limit rather than forty — which is
   * the difference between a large document being embeddable and being a
   * self-inflicted denial of service on the account's own quota.
   *
   * Worth recording that `gemini-embedding-2-preview` behaves differently here: it
   * *aggregates* multiple inputs into one vector, so this code would silently
   * produce a single embedding for the whole document if the model id were swapped
   * without reading its docs.
   */
  async embed(texts: string[], task: EmbeddingTask): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    // Explicitly typed. Left to inference from a bare `let`, this is `any`, and
    // every field access below silently becomes unchecked — including the
    // dimension check, which would then be comparing `any` to a number and could
    // not fail. The type is the reason those guards mean anything.
    let response: EmbedContentResponse;
    try {
      response = await this.client.models.embedContent({
        model: EMBEDDING_MODEL,
        contents: texts,
        config: {
          taskType: task,
          outputDimensionality: EMBEDDING_DIMENSIONS,
        },
      });
    } catch (error) {
      // Rethrown as a typed failure so the worker can decide whether to retry,
      // rather than letting a raw SDK error escape into the job's failure record.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Embedding request failed: ${message}`);
      throw new ServiceUnavailableException('Embedding provider unavailable');
    }

    const embeddings = response.embeddings ?? [];

    // A short response would otherwise misalign vectors with their chunks — chunk
    // 5's text stored against chunk 6's vector, which is unsearchable in a way
    // nothing downstream could detect. Checked rather than assumed.
    if (embeddings.length !== texts.length) {
      throw new ServiceUnavailableException(
        `Embedding provider returned ${embeddings.length} vectors for ${texts.length} inputs`,
      );
    }

    return embeddings.map((embedding, index) => {
      const values = embedding.values ?? [];
      if (values.length !== EMBEDDING_DIMENSIONS) {
        throw new ServiceUnavailableException(
          `Embedding ${index} has ${values.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`,
        );
      }
      // Right dimensions, no direction — stored happily, then poisons cosine
      // distance with NaN whenever it is compared. See `hasDirection`.
      if (!hasDirection(values)) {
        throw new ServiceUnavailableException(
          `Embedding ${index} has no direction — every component is zero or non-finite`,
        );
      }
      return normalize(values);
    });
  }
}

/**
 * Offline provider: derives a vector deterministically from the text itself.
 *
 * Exists so the entire pipeline — queue, worker, chunk replacement, the search
 * that comes in M4 — can be tested without a network call, an API key, or a bill,
 * and so those tests give the same answer on every run. A test suite that depends
 * on a remote model is testing the model.
 *
 * It is a real embedding in the only senses the tests need: identical texts give
 * identical vectors, different texts give different ones, and every vector is unit
 * length and of the right dimensionality. It is emphatically **not** semantic —
 * "cat" and "kitten" are as unrelated here as "cat" and "tuesday" — so it can
 * verify that plumbing carries vectors correctly, and can never verify that
 * retrieval finds the right document. That distinction has to stay clear: an e2e
 * test asserting a *specific* document ranks first under this provider would be
 * asserting a property of a hash function.
 */
@Injectable()
export class FakeEmbeddingProvider extends EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;

  embed(texts: string[], task: EmbeddingTask): Promise<number[][]> {
    return Promise.resolve(texts.map((text) => this.vectorFor(text, task)));
  }

  private vectorFor(text: string, task: EmbeddingTask): number[] {
    const values: number[] = [];
    let counter = 0;

    // SHA-256 gives 32 bytes at a time; keep hashing with an incrementing counter
    // until the vector is full. The task is folded into the seed so a text embedded
    // as a query differs from the same text embedded as a document, mirroring the
    // real model's asymmetry.
    while (values.length < EMBEDDING_DIMENSIONS) {
      const digest = createHash('sha256')
        .update(`${task}:${counter}:${text}`)
        .digest();
      for (const byte of digest) {
        if (values.length === EMBEDDING_DIMENSIONS) {
          break;
        }
        // Centred on zero so vectors point in all directions rather than crowding
        // into one orthant, where everything would be similar to everything.
        values.push(byte / 255 - 0.5);
      }
      counter++;
    }

    return normalize(values);
  }
}
