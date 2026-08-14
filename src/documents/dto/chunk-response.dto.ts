import { ApiProperty } from '@nestjs/swagger';
import { EmbeddingStatus } from '../../generated/prisma/enums';

/**
 * One chunk, as the inspection endpoint reports it.
 *
 * **The embedding vector is deliberately absent.** 768 floats per chunk is
 * roughly 15KB of JSON that no client can do anything with — similarity search
 * happens in Postgres, next to the index, not in a browser. Returning it would
 * make a modest document a multi-megabyte response in exchange for nothing.
 */
export class ChunkDto {
  @ApiProperty()
  id: string;

  @ApiProperty({
    description:
      'Zero-based position within the document. Chunks overlap slightly at their edges, so consecutive chunks repeat a little text — that is intentional, and is what stops a sentence being lost to an arbitrary boundary.',
  })
  chunkIndex: number;

  @ApiProperty({
    description:
      'The exact text that was embedded, including the heading path prefix (e.g. `Handbook › Payroll`). It is the text, not a summary of it: what you see here is what the vector represents and what M5 will put into a prompt.',
  })
  content: string;

  @ApiProperty({
    description:
      'Estimated, not measured. Counted locally rather than through the model’s token endpoint, which would be a network round trip per candidate boundary; CJK characters are weighted far more heavily than Latin ones.',
  })
  tokenCount: number;

  @ApiProperty()
  createdAt: Date;
}

/**
 * The chunk listing for one document.
 *
 * Not paginated, and that is a bounded decision rather than an oversight: a
 * document is capped at 100,000 characters, which at the target chunk size is a
 * couple of hundred chunks. The envelope still carries a count so a client never
 * has to derive one by measuring the array.
 */
export class DocumentChunksDto {
  @ApiProperty()
  documentId: string;

  @ApiProperty({
    enum: EmbeddingStatus,
    description:
      'Where the document stands relative to these chunks. `PENDING` or `PROCESSING` means what is listed here is the *previous* content’s chunks, or nothing yet.',
  })
  embeddingStatus: EmbeddingStatus;

  @ApiProperty({
    description:
      'True when the document has been edited since these chunks were generated, so they describe older content. Derived by comparing the current content hash against the one the chunks were built from — a comparison of two recorded facts rather than a flag something has to remember to set.',
  })
  stale: boolean;

  @ApiProperty()
  chunkCount: number;

  @ApiProperty({
    description:
      'Sum of the estimated token counts — what embedding this document costs.',
  })
  totalTokens: number;

  @ApiProperty({ type: [ChunkDto] })
  data: ChunkDto[];
}

/** Acknowledgement that a re-embed was queued. */
export class ReembedResponseDto {
  @ApiProperty()
  documentId: string;

  @ApiProperty({
    enum: EmbeddingStatus,
    description:
      'Always `PENDING` — the work is queued, not done. Poll the document, or read its chunks, to see when it lands.',
  })
  embeddingStatus: EmbeddingStatus;
}
