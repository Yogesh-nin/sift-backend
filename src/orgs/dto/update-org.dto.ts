import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Renaming an organization. Signup no longer collects an org name, so every
 * founder's first organization starts with a derived placeholder — this is how
 * it gets a real one.
 */
export class UpdateOrgDto {
  @ApiProperty({
    example: 'Acme',
    minLength: 1,
    maxLength: 100,
    description: 'The new display name. Not unique across organizations.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;
}
