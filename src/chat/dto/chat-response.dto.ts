import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_TURNS_PER_SESSION } from '../chat.constants';

export class CitationDto {
  @ApiProperty({
    description:
      'The bracketed number the answer cites, as in `[2]`. 1-based, and matching the order the passages were shown to the model.',
  })
  marker: number;

  @ApiProperty({
    description:
      'The chunk this passage came from. A **historical** reference: chunks are deleted and recreated whenever their document is re-embedded, so this id may no longer resolve. The snapshot below is what the answer was actually based on.',
  })
  chunkId: string;

  @ApiProperty()
  documentId: string;

  @ApiProperty({
    description:
      'The document’s title **as it was when the answer was generated**, not as it is now.',
  })
  documentTitle: string;

  @ApiProperty()
  chunkIndex: number;

  @ApiProperty({
    description:
      'Cosine similarity of this passage to the question. For display and debugging only — there is no value below which a passage is "not a match" (unrelated text scores about 0.54 with this model), so do not filter on it.',
  })
  score: number;

  @ApiProperty({
    description:
      'The source document had been edited but not yet re-embedded when this answer was generated, so the passage reflected an older version of its text.',
  })
  stale: boolean;
}

export class ChatMessageDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: ['USER', 'ASSISTANT'] })
  role: string;

  @ApiProperty()
  content: string;

  @ApiProperty({
    type: [CitationDto],
    description:
      'The passages that grounded this answer. Empty on user messages, and empty on an assistant message generated when retrieval found nothing — which is the case where the answer should be a refusal.',
  })
  citations: CitationDto[];

  @ApiProperty()
  createdAt: Date;
}

export class ChatSessionDto {
  @ApiProperty()
  id: string;

  @ApiProperty({
    nullable: true,
    description:
      'Null until the first question, which the title is then derived from.',
  })
  title: string | null;

  @ApiProperty({
    description: `Turns taken so far, out of a maximum of ${MAX_TURNS_PER_SESSION}.`,
  })
  turnCount: number;

  @ApiProperty({
    description: `The ceiling on \`turnCount\`. Exposed so a client can warn before the ${MAX_TURNS_PER_SESSION}th turn returns 409 rather than after.`,
  })
  turnLimit: number;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty({
    description:
      'Last activity, not last edit — taking a turn moves this. It is the ordering key for the session list.',
  })
  updatedAt: Date;
}

export class ChatSessionDetailDto extends ChatSessionDto {
  @ApiProperty({
    type: [ChatMessageDto],
    description: `The full transcript, oldest first. Not paginated: a session is capped at ${MAX_TURNS_PER_SESSION} turns, which bounds this response by construction.`,
  })
  messages: ChatMessageDto[];
}

export class ChatSessionListDto {
  @ApiProperty({
    type: [ChatSessionDto],
    description:
      'Sessions you own in this organization, most recent activity first.',
  })
  data: ChatSessionDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Pass as `cursor` for the next page. Null on the last page. Same envelope as the document list, so clients share one pagination code path.',
  })
  nextCursor: string | null;
}

/**
 * Documents the SSE stream for OpenAPI's benefit.
 *
 * Not a response body any endpoint actually serialises — the ask endpoint writes
 * `text/event-stream`, which OpenAPI cannot describe usefully. This type exists so
 * the `data:` payload of a `done` event has a published shape rather than being
 * described only in prose that will drift.
 */
export class ChatAnswerDto {
  @ApiProperty()
  sessionId: string;

  @ApiProperty({ description: 'The persisted user message.' })
  userMessageId: string;

  @ApiProperty({ description: 'The persisted assistant message.' })
  assistantMessageId: string;

  @ApiProperty({
    description: 'The complete answer, reassembled from the deltas.',
  })
  content: string;

  @ApiProperty({ type: [CitationDto] })
  citations: CitationDto[];

  @ApiPropertyOptional({
    description:
      'Present only on the first turn, when the session was titled from the question. Lets a client update its sidebar without re-fetching.',
  })
  title?: string;

  @ApiProperty({ description: 'Which model generated the answer.' })
  model: string;
}
