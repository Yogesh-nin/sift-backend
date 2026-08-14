import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_SEARCH_LENGTH,
} from '../documents.constants';
import {
  DEFAULT_DOCUMENT_SORT,
  DOCUMENT_SORTS,
  type DocumentSort,
} from '../document-cursor';

export class ListDocumentsQueryDto {
  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_PAGE_SIZE,
    default: DEFAULT_PAGE_SIZE,
  })
  @IsOptional()
  // Query strings are always strings; the global ValidationPipe runs with
  // `transform: true`, but @Type is what tells it what to transform *to*.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'The `nextCursor` from the previous page. Opaque — do not construct or parse these; the encoding is an implementation detail.\n\nA cursor is bound to the `sort` it was issued under. Changing `sort` mid-walk is a `400`: start the list again instead.',
  })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({
    description:
      'Case-insensitive substring match on the **title only** — document bodies are not searched here. Full-text and semantic search over content arrive with M4; this exists so a list of hundreds of documents is navigable without one.',
    maxLength: MAX_SEARCH_LENGTH,
  })
  @IsOptional()
  // Trimmed before validation so `?q=%20%20` is an absent filter rather than a
  // search for two spaces, which would match nearly every title.
  // `value` is `any` off TransformFnParams; annotating it as `unknown` is what
  // keeps the non-string branch from laundering `any` back into the DTO.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(MAX_SEARCH_LENGTH)
  q?: string;

  @ApiPropertyOptional({
    enum: DOCUMENT_SORTS,
    default: DEFAULT_DOCUMENT_SORT,
    description:
      '`created` walks newest-created first and is stable: a row cannot move under a paginating client, because its creation time never changes.\n\n`updated` walks most-recently-edited first, which is what a knowledge base usually wants — at the cost that editing a document *does* move it, so a concurrent edit can shift a row across a page boundary. That is the honest trade, and why `created` remains the default.',
  })
  @IsOptional()
  @IsIn(DOCUMENT_SORTS)
  sort?: DocumentSort;
}
