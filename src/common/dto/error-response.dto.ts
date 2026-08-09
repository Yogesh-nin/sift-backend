import { ApiProperty } from '@nestjs/swagger';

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
}
