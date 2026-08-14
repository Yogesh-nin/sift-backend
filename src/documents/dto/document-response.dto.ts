import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { EmbeddingStatus } from '../../generated/prisma/enums';

/**
 * The author, projected down to three fields.
 *
 * Deliberately a hand-written shape rather than the `User` model: an
 * `include: { createdBy: true }` would put `passwordHash` on the wire. That is
 * not hypothetical — it is exactly the bug D-08 records escaping through
 * `/auth/signup`. Every query in DocumentsService uses an explicit `select` for
 * this reason, and this DTO is the documented half of that rule.
 */
export class DocumentAuthorDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ nullable: true, type: String })
  name: string | null;

  @ApiProperty()
  email: string;
}

/**
 * A document as it appears in a list. **`content` is absent by design** — a page
 * of 100 documents at the maximum content length would be a 10MB response for a
 * view that only renders titles. Fetch the document by id to read it.
 */
export class DocumentSummaryDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({
    description:
      'Send this back in `PATCH` to detect concurrent edits. Increments on every successful update.',
  })
  version: number;

  @ApiProperty({
    enum: EmbeddingStatus,
    description:
      'Where this document stands relative to its search embeddings. `PENDING` means an edit has not been indexed yet, so it may not surface in semantic search until the background job catches up.',
  })
  embeddingStatus: EmbeddingStatus;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ type: DocumentAuthorDto })
  createdBy: DocumentAuthorDto;

  @ApiProperty({
    type: DocumentAuthorDto,
    nullable: true,
    description:
      'Who last saved an edit, or `null` if the document has never been edited since it was created. Not seeded from `createdBy`: a client showing "last edited by" wants a second fact, not the first one repeated.',
  })
  updatedBy: DocumentAuthorDto | null;
}

export class DocumentDto extends DocumentSummaryDto {
  @ApiProperty({
    description:
      'Raw markdown, exactly as submitted. Sanitize before rendering as HTML.',
  })
  content: string;
}

export class PaginatedDocumentsDto {
  @ApiProperty({ type: [DocumentSummaryDto] })
  data: DocumentSummaryDto[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Pass as `?cursor=` to fetch the next page. `null` means this was the last page.\n\nNote that a page arriving full is *not* a reliable signal that more exist — always follow `nextCursor` instead.',
  })
  nextCursor: string | null;
}
