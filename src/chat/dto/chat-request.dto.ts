import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  DEFAULT_SESSION_PAGE_SIZE,
  MAX_QUESTION_LENGTH,
  MAX_SESSION_PAGE_SIZE,
  MAX_SESSION_TITLE_LENGTH,
} from '../chat.constants';

/** Trims a string field before validation, leaving non-strings for the type check. */
const trim = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );

export class CreateChatSessionDto {
  @ApiPropertyOptional({
    maxLength: MAX_SESSION_TITLE_LENGTH,
    description:
      'Optional. Leave it out and the session is titled from its first question, which is what a client should normally do — asking for a title before the conversation exists is a form nobody wants to fill in.',
  })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(MAX_SESSION_TITLE_LENGTH)
  title?: string;
}

export class RenameChatSessionDto {
  @ApiProperty({ maxLength: MAX_SESSION_TITLE_LENGTH })
  @trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_SESSION_TITLE_LENGTH)
  title: string;
}

export class AskDto {
  @ApiProperty({
    maxLength: MAX_QUESTION_LENGTH,
    description:
      'The question, in any language. It is embedded and matched against this organization’s document chunks by meaning, so it need share no words with the passage that answers it.',
  })
  @trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_QUESTION_LENGTH)
  question: string;
}

export class ListSessionsQueryDto {
  @ApiPropertyOptional({
    minimum: 1,
    maximum: MAX_SESSION_PAGE_SIZE,
    default: DEFAULT_SESSION_PAGE_SIZE,
  })
  @IsOptional()
  // Query strings are always strings; the global ValidationPipe runs with
  // `transform: true`, but @Type is what tells it what to transform *to*.
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_SESSION_PAGE_SIZE)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'The `nextCursor` from the previous page. Opaque — do not construct or parse these.\n\nSessions are ordered by most recent activity, so a session you reply to during a walk moves to the front and the walk may not reach it again. That is intentional for a conversation list.',
  })
  @IsOptional()
  @IsString()
  cursor?: string;
}
