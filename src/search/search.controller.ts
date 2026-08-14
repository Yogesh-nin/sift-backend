import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SearchService } from './search.service';
import { SearchQueryDto } from './dto/search-query.dto';
import { SearchResultsDto } from './dto/search-response.dto';
import { SEARCH_RATE_LIMIT } from './search.constants';
import { ErrorResponseDto } from '../common/dto/error-response.dto';
import { CurrentOrg } from '../common/decorators/current-org.decorator';
import type { OrgContext } from '../common/types/request-context';

/**
 * Nested under `/orgs/:orgId` for the same reason documents are, and it is worth
 * restating because search is the route where getting it wrong would hurt most:
 * `OrgMembershipGuard` is global and keys off the presence of an `:orgId` route
 * param (D-44), so a flat `/search?orgId=` could not be membership-checked at all.
 * The one endpoint that returns other people's document text verbatim is not the
 * place to find that out.
 *
 * No `@UseGuards`, and no `@Roles()`: any member may search. Search re-presents
 * content the caller can already read document-by-document — the same reasoning
 * as the chunk-inspection endpoint.
 */
@ApiTags('search')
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
@Controller('orgs/:orgId/search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @Throttle({ default: SEARCH_RATE_LIMIT })
  @ApiOperation({
    summary: 'Search this organization’s documents by meaning',
    description:
      'Embeds `q` and ranks the organization’s document chunks against it by cosine similarity, returning the closest first.\n\nThis is **semantic**, not keyword: a query for "time off for a new baby" finds a passage about parental leave that contains none of those words. Conversely it will not reliably find an exact string — for that, `?q=` on the document list matches titles.\n\nOnly documents that have been embedded are searchable. A newly created or newly edited document appears once its background embedding job completes (`embeddingStatus: READY`); until then an *older* version of it may be returned, marked `document.stale`.\n\nThe response carries `score` on every hit. It is for display — there is no threshold below which a result is "not a match", because unrelated text still scores around 0.54 with this model. Only the ranking means anything.',
  })
  @ApiResponse({
    status: 200,
    description:
      'Hits, most similar first. Fewer than `limit` results — including none — means the organization has nothing closer, not that the search failed.',
    type: SearchResultsDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Missing or empty `q`, an over-long `q`, or a `limit` outside the allowed range.',
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 429,
    description: `More than ${SEARCH_RATE_LIMIT.limit} searches in a minute. Each one embeds the query with a paid model, which the global rate limit does not price in.`,
    type: ErrorResponseDto,
  })
  @ApiResponse({
    status: 503,
    description:
      'The embedding provider is unavailable, so the query could not be turned into a vector. Deliberately not an empty result set: "nothing matched" and "we could not look" are different answers.',
    type: ErrorResponseDto,
  })
  search(@CurrentOrg() org: OrgContext, @Query() query: SearchQueryDto) {
    return this.searchService.search(org.orgId, query);
  }
}
