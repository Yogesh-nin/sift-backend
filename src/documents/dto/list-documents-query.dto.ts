import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../documents.constants';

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
      'The `nextCursor` from the previous page. Opaque — do not construct or parse these; the encoding is an implementation detail and will change if the sort order does.',
  })
  @IsOptional()
  @IsString()
  cursor?: string;
}
