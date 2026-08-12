import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { MAX_CONTENT_LENGTH, MAX_TITLE_LENGTH } from '../documents.constants';

export class UpdateDocumentDto {
  /**
   * Required, not optional, and that is the whole point of it.
   *
   * An optional version would make conflict detection something a client opts
   * into, which means the guarantee doesn't hold: any client that omits it can
   * still clobber a concurrent edit, and the ones most likely to omit it are the
   * naive ones that need the protection most. Making it required means a lost
   * update is impossible rather than merely discouraged.
   */
  @ApiProperty({
    example: 3,
    description:
      'The `version` you read from the document you are editing. If it no longer matches, someone else has saved in the meantime and the request is rejected with `409` — re-read, merge, retry.',
  })
  @IsInt()
  @Min(1)
  version: number;

  @ApiPropertyOptional({ example: 'Onboarding checklist (2026)' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_TITLE_LENGTH)
  title?: string;

  @ApiPropertyOptional({
    example: '# Onboarding\n\nUpdated for the new access process...',
    description:
      'Omit to leave the content untouched. Sending content identical to what is stored is treated as no change at all, so it will not invalidate the document’s embeddings.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CONTENT_LENGTH)
  content?: string;
}
