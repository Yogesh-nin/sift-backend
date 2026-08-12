import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { MAX_CONTENT_LENGTH, MAX_TITLE_LENGTH } from '../documents.constants';

export class CreateDocumentDto {
  @ApiProperty({
    example: 'Onboarding checklist',
    maxLength: MAX_TITLE_LENGTH,
    description:
      'Titles are not required to be unique — two teams can both have a "Roadmap".',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_TITLE_LENGTH)
  title: string;

  @ApiProperty({
    example: '# Onboarding\n\nFirst, request access to...',
    maxLength: MAX_CONTENT_LENGTH,
    description:
      'Markdown, stored verbatim. It is **not** sanitized on write: escaping is the renderer’s job, and stripping tags here would silently corrupt documents that legitimately discuss HTML. A client that renders this to HTML must sanitize it first.',
  })
  @IsString()
  // Empty is allowed on purpose — creating a titled placeholder and filling it in
  // later is a normal way to use a knowledge base.
  @MaxLength(MAX_CONTENT_LENGTH)
  content: string;
}
