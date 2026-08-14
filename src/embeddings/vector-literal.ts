/**
 * pgvector's text input format.
 *
 * A vector never travels to Postgres as an array parameter — it goes as an
 * ordinary string, `[0.1,0.2,...]`, with a `::vector` cast as the only literal
 * SQL at the call site:
 *
 * ```ts
 * tx.$executeRaw`... VALUES (${toVectorLiteral(v)}::vector)`
 * ```
 *
 * This lives in its own file because two call sites now depend on the exact
 * format — the write path in `embeddings.service.ts` and the similarity query in
 * `search.service.ts`. A second copy of a wire format is a thing that drifts, and
 * the failure mode if it ever did is not a type error: Postgres would reject the
 * literal at runtime, or worse, parse a subtly different vector.
 */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}
