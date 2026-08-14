/**
 * Escapes the LIKE metacharacters in a user-supplied search term.
 *
 * **The bug this fixes.** Prisma's `contains` builds a `LIKE`/`ILIKE` pattern by
 * wrapping the value in `%…%`, and it does *not* escape what the value already
 * contains. The term is still a bound parameter, so this was never an injection
 * — it is pattern semantics leaking into user input. Measured before the fix:
 *
 *     q="%"   -> every document in the organization
 *     q="_"   -> every document in the organization
 *
 * and, in the other direction, an honest search for `snake_case` or
 * `100% uptime` silently matched rows that contain neither.
 *
 * **Order matters.** The backslash has to be escaped first, or the backslashes
 * this function *adds* would themselves be re-escaped on a second pass and the
 * pattern would search for literal backslashes. A single regex with an
 * alternation does all three in one traversal, which sidesteps the ordering
 * question entirely.
 *
 * Postgres treats `\` as the escape character for `LIKE` by default, so no
 * `ESCAPE` clause is needed — and Prisma gives us nowhere to put one anyway.
 */
export function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}
