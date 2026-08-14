import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * The document a hit came from, projected to what a result list needs to link
 * back to it.
 *
 * Deliberately not the full document: search returns chunks, and a client that
 * wants the whole thing fetches it by id. Note the same rule as
 * `DocumentAuthorDto` applies — an explicit shape, never a Prisma `include`.
 */
export class SearchHitDocumentDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({
    description:
      'The document has been edited since it was last embedded, so this chunk reflects an **older version** of its text.\n\nStale chunks are returned rather than hidden: re-embedding takes seconds normally and indefinitely long if the worker is down, and a document silently vanishing from search every time someone edits it is the worse failure. Show it, and say it may be out of date.',
  })
  stale: boolean;
}

export class SearchHitDto {
  @ApiProperty({
    description:
      'The chunk id. Chunks are replaced wholesale on every re-embed, so this is not a stable handle across edits.',
  })
  id: string;

  @ApiProperty({
    description:
      'Cosine similarity against the query, in `[-1, 1]` — higher is closer.\n\n**Do not threshold this.** Unrelated text scores around **0.54** with this model, and a genuine match around **0.67**, so there is no absolute value that separates "relevant" from "irrelevant" — only the ordering is meaningful. It is returned for display and debugging.',
  })
  score: number;

  @ApiProperty({
    description:
      'Position of this chunk within its document, zero-based. Use it to order multiple hits from one document back into reading order.',
  })
  chunkIndex: number;

  @ApiProperty({
    description:
      'The chunk text, exactly as it was embedded — including the `Heading › Subheading` breadcrumb prefix, if the chunk sits under any headings. What you see here is what the vector represents.',
  })
  content: string;

  @ApiProperty({ description: 'Estimated tokens in `content`.' })
  tokenCount: number;

  @ApiProperty({ type: SearchHitDocumentDto })
  document: SearchHitDocumentDto;
}

export class SearchResultsDto {
  @ApiProperty({
    type: [SearchHitDto],
    description: 'Hits, most similar first.',
  })
  data: SearchHitDto[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      "**Always `null`.** Search returns a ranked top-K and does not paginate: past the index's candidate list the ordering stops being meaningful, and every additional page would cost another embedding of the same query. Refine the query or raise `limit` instead.\n\nThe field exists so this response shares an envelope with the paginated list endpoints and a client can use one code path for both.",
  })
  nextCursor: string | null;
}
