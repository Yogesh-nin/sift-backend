import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_QUERY_LENGTH,
  MAX_SEARCH_RESULTS,
} from '../search.constants';

export class SearchQueryDto {
  @ApiProperty({
    description:
      'What to search for, in natural language. This is matched by *meaning*, not by keyword — a query can find a passage that shares none of its words.',
    maxLength: MAX_QUERY_LENGTH,
    example: 'how much notice do I have to give before taking leave',
  })
  // Trimmed before validation, so `?q=%20%20` fails `@MinLength(1)` as an empty
  // query rather than becoming a paid embedding call for two spaces. Same idiom
  // as ListDocumentsQueryDto.q; `value` is `any` off TransformFnParams, and
  // annotating it `unknown` is what stops the non-string branch laundering `any`
  // back into the DTO.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_QUERY_LENGTH)
  q: string;

  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_SEARCH_RESULTS,
    default: DEFAULT_SEARCH_LIMIT,
    description:
      'How many chunks to return. Results are ranked, so a larger number means less relevant results at the bottom — not more of the good ones.',
  })
  @IsOptional()
  // Query strings are always strings; the global ValidationPipe runs with
  // `transform: true`, but @Type is what tells it what to transform *to*.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_SEARCH_RESULTS)
  limit?: number;
}
