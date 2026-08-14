import { ApiProperty } from '@nestjs/swagger';
import { MAX_DOCUMENTS_PER_ORG } from '../../documents/documents.constants';

/**
 * One organization, with the counts a client would otherwise have to derive by
 * walking paginated lists.
 *
 * `documentCount` in particular cannot be computed client-side at all: the
 * document list is keyset-paginated, so a client holds one page and has no way to
 * know the total short of walking every page. This is why the endpoint exists.
 *
 * `documentLimit` ships alongside `documentCount` so a client can draw a usage
 * meter — and, more importantly, warn *before* a create fails — without hardcoding
 * a server-side constant that it would then be free to drift from.
 */
export class OrgDetailDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({
    example: 'free',
    description:
      'Billing plan. Only `free` exists today; nothing enforces tiers yet.',
  })
  plan: string;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ description: 'Members, including the caller.' })
  memberCount: number;

  @ApiProperty({ description: 'Documents in this organization.' })
  documentCount: number;

  @ApiProperty({
    example: MAX_DOCUMENTS_PER_ORG,
    description:
      'How many documents this organization may hold. Creating past it is a `402`.',
  })
  documentLimit: number;
}
