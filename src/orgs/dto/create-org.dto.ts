import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class CreateOrgDto {
  @ApiProperty({
    example: 'Acme',
    description: 'The creating user automatically becomes the OWNER.',
  })
  @IsString()
  @MinLength(1)
  name: string;
}
