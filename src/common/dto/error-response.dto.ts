import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * The single error shape every failed request returns, produced by
 * AllExceptionsFilter. Documented as a type so the contract is visible in the
 * API docs rather than something clients discover by trial and error.
 */
export class ErrorResponseDto {
  @ApiProperty({ example: 409, description: 'HTTP status code.' })
  statusCode: number;

  @ApiProperty({
    description:
      'Human-readable explanation. An array of per-field messages when validation fails.',
    oneOf: [
      { type: 'string', example: 'An account with this email already exists' },
      {
        type: 'array',
        items: { type: 'string' },
        example: ['password must be longer than or equal to 8 characters'],
      },
    ],
  })
  message: string | string[];

  @ApiProperty({ example: 'Conflict', description: 'Status text.' })
  error: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    example: { currentVersion: 4 },
    description:
      'Machine-readable context for errors where the prose alone forces the client into another round trip. Present only where the endpoint documents it — see `PATCH /orgs/:orgId/documents/:documentId`, whose `409` carries `currentVersion`.\n\nOpt-in rather than a general passthrough of the thrown exception: an error body is the one response nobody inspects closely, and "whatever the exception happened to carry" is how internals end up on the wire.',
  })
  details?: Record<string, unknown>;
}
