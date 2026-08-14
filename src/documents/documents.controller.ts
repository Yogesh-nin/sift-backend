import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  DOCUMENT_CREATE_RATE_LIMIT,
  DOCUMENT_UPDATE_RATE_LIMIT,
} from './documents.constants';
import { DocumentsService } from './documents.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { ListDocumentsQueryDto } from './dto/list-documents-query.dto';
import {
  DocumentDto,
  PaginatedDocumentsDto,
} from './dto/document-response.dto';
import {
  DocumentChunksDto,
  ReembedResponseDto,
} from './dto/chunk-response.dto';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import type {
  AuthenticatedUser,
  OrgContext,
} from '../common/types/request-context';

/**
 * Documents are nested under `/orgs/:orgId` rather than living at a flat
 * `/documents?orgId=`, and that is forced by the guard design rather than chosen
 * for tidiness: `OrgMembershipGuard` is registered globally and keys off the
 * presence of an `:orgId` route param (D-44). A flat route would sail past it
 * unverified, and `@CurrentOrg()` would then throw a 500 — which is the failure
 * mode that decorator exists to produce, but it means the flat shape simply
 * cannot work here.
 *
 * So no `@UseGuards` appears below. Membership is verified before any handler
 * runs, `@CurrentOrg()` yields an org id that has already been checked against
 * the caller's memberships, and `orgId` is never read from the body or query.
 *
 * Note there is no `@Roles()` either: any member may write documents, and the
 * "author, admin, or owner" rule for *editing* one depends on who wrote it, which
 * `RolesGuard` cannot express. That check lives in the service — see
 * document-permissions.ts.
 */
@ApiTags('documents')
@ApiBearerAuth('bearer')
@ApiResponse({
  status: 401,
  description: 'Missing, expired, or invalid token.',
  type: ErrorResponseDto,
})
@ApiResponse({
  status: 403,
  description: 'Caller is not a member of this organization.',
  type: ErrorResponseDto,
})
@ApiParam({
  name: 'orgId',
  description: 'Verified against the caller’s memberships on every request.',
})
@Controller('orgs/:orgId/documents')
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Post()
  @Throttle({ default: DOCUMENT_CREATE_RATE_LIMIT })
  @ApiOperation({
    summary: 'Create a document',
    description:
      'Any member of the organization may create documents. The new document starts with `embeddingStatus: PENDING` — it is searchable by title immediately, but will not appear in semantic search until the embedding job has run.',
  })
  @ApiResponse({
    status: 201,
    description: 'The created document.',
    type: DocumentDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Title or content failed validation (see the field limits).',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 402,
    description:
      'The organization is at its document limit. `details.limit` carries the ceiling.\n\n**Deliberately not 403.** On an org-scoped route 403 means "you are not a member here", which clients act on by sending the user back to the organization picker — answering a quota with it would eject a legitimate member and misattribute the cause.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: `More than ${DOCUMENT_CREATE_RATE_LIMIT.limit} documents created in a minute.`,
    type: ErrorResponseDto,
  })
  create(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateDocumentDto,
  ) {
    return this.documentsService.create(org.orgId, user.id, dto);
  }

  @Get()
  @ApiOperation({
    summary: 'List documents, newest first',
    description:
      'Cursor-paginated. **`content` is omitted** — fetch a document by id to read it.\n\nFollow `nextCursor` to walk pages; a `null` cursor means the end. A page arriving full is *not* a signal that more exist.\n\nOptionally filtered by `q` (title substring) and ordered by `sort`. A cursor is bound to the `sort` it was issued under — changing `sort` mid-walk is a `400`, because reinterpreting a position under a different ordering silently skips and repeats rows.',
  })
  @ApiResponse({
    status: 200,
    description: 'One page of documents.',
    type: PaginatedDocumentsDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Malformed cursor, a cursor from a different sort order, a limit outside the allowed range, or an over-long `q`.',
    type: ErrorResponseDto,
  })
  list(@CurrentOrg() org: OrgContext, @Query() query: ListDocumentsQueryDto) {
    return this.documentsService.list(org.orgId, query);
  }

  @Get(':documentId')
  @ApiParam({ name: 'documentId' })
  @ApiOperation({
    summary: 'Read a document, including its content',
    description:
      'Any member of the organization may read any of its documents — there are no per-document permissions.',
  })
  @ApiResponse({ status: 200, description: 'The document.', type: DocumentDto })
  @ApiResponse({
    status: 404,
    description:
      'No document with that id in this organization. A document belonging to a different organization is reported the same way, so this response reveals nothing about other tenants.',
    type: ErrorResponseDto,
  })
  findOne(
    @CurrentOrg() org: OrgContext,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.findOne(org.orgId, documentId);
  }

  @Patch(':documentId')
  @Throttle({ default: DOCUMENT_UPDATE_RATE_LIMIT })
  @ApiParam({ name: 'documentId' })
  @ApiOperation({
    summary: 'Update a document',
    description:
      'The author, or any ADMIN/OWNER, may edit a document.\n\n**`version` is required.** Send the version you read; if someone else has saved since, the request is rejected with `409` rather than silently overwriting their edit.\n\nChanging the content resets `embeddingStatus` to `PENDING` so the document is re-indexed. Editing only the title, or resending identical content, deliberately does not — stale embeddings and needless re-embedding are both bugs.',
  })
  @ApiResponse({
    status: 200,
    description: 'The updated document.',
    type: DocumentDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Missing `version`, or a field failed validation.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Caller is not a member, or is a MEMBER who did not write this document.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No document with that id in this organization.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description:
      'The document changed since the supplied `version` — reload and reapply.\n\n`details` carries `currentVersion` and `updatedAt`, so a client can tell the user what it is now, and retry against it, without another round trip. Retrying should be a deliberate act by the person editing: re-sending automatically with the fresh version reintroduces exactly the lost update this check exists to prevent.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: `More than ${DOCUMENT_UPDATE_RATE_LIMIT.limit} edits in a minute. Saving while writing is well inside this; an autosave loop is not — debounce it client-side.`,
    type: ErrorResponseDto,
  })
  update(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('documentId') documentId: string,
    @Body() dto: UpdateDocumentDto,
  ) {
    return this.documentsService.update(
      org.orgId,
      user.id,
      org.role,
      documentId,
      dto,
    );
  }

  @Get(':documentId/chunks')
  @ApiParam({ name: 'documentId' })
  @ApiOperation({
    summary: 'Inspect how a document was split for embedding',
    description:
      'Readable by **any member**, unlike editing — it rearranges content the caller can already fetch in full.\n\nChunks are returned in `chunkIndex` order and include the exact text that was embedded, heading path prefix and all. Consecutive chunks overlap slightly; that is deliberate, so a sentence spanning a boundary survives in one of them.\n\n**The vectors themselves are not returned** — 768 floats per chunk is unusable to a client, and similarity search runs in Postgres next to the index.\n\nIf `stale` is true, these chunks describe an older version of the content and semantic search will still be answering from it until the embedding job catches up.',
  })
  @ApiResponse({
    status: 200,
    description: 'The document’s chunks, in order.',
    type: DocumentChunksDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No document with that id in this organization.',
    type: ErrorResponseDto,
  })
  listChunks(
    @CurrentOrg() org: OrgContext,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.listChunks(org.orgId, documentId);
  }

  @Post(':documentId/reembed')
  @HttpCode(202)
  @Throttle({ default: DOCUMENT_UPDATE_RATE_LIMIT })
  @ApiParam({ name: 'documentId' })
  @ApiOperation({
    summary: 'Queue a document to be embedded again',
    description:
      'The author, or any ADMIN/OWNER — the same rule as editing, because re-embedding is a consequence of writing.\n\nExists mainly to recover a `FAILED` document: its job retries are spent and the background reconciler deliberately will not retry it, so without this the only way back would be to edit content you did not want to change.\n\nReturns `202` — the work is queued, not done. Poll the document or its chunks to see it land.',
  })
  @ApiResponse({
    status: 202,
    description: 'Re-embedding queued.',
    type: ReembedResponseDto,
  })
  @ApiResponse({
    status: 403,
    description:
      'Caller is not a member, or is a MEMBER who did not write this document.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No document with that id in this organization.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 409,
    description:
      'The document is already being embedded. This is not permanent: a worker that dies mid-job has its document released back to `PENDING` by the reconciler, so this cannot wedge a document forever.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: `More than ${DOCUMENT_UPDATE_RATE_LIMIT.limit} write requests in a minute. Shares the edit budget on purpose — both spend embedding quota.`,
    type: ErrorResponseDto,
  })
  reembed(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.requestReembed(
      org.orgId,
      user.id,
      org.role,
      documentId,
    );
  }

  @Delete(':documentId')
  @HttpCode(204)
  @ApiParam({ name: 'documentId' })
  @ApiOperation({
    summary: 'Delete a document',
    description:
      'The author, or any ADMIN/OWNER. Permanent — the document and its embedding chunks are removed, and there is no trash to restore from.',
  })
  @ApiResponse({ status: 204, description: 'Document deleted.' })
  @ApiResponse({
    status: 403,
    description:
      'Caller is not a member, or is a MEMBER who did not write this document.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No document with that id in this organization.',
    type: ErrorResponseDto,
  })
  remove(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('documentId') documentId: string,
  ) {
    return this.documentsService.remove(
      org.orgId,
      user.id,
      org.role,
      documentId,
    );
  }
}
