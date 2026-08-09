import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength } from 'class-validator';

export class AcceptInvitationDto {
  @ApiProperty({
    example: 'ecd735f750f80ce51683cd53f720a4d20b081d05227f3c528ca3d0233ff12883',
    description:
      'The token from the invitation. Single-use, expires after 7 days, and only accepted by the email it was issued to.',
  })
  @IsString()
  @MinLength(1)
  token: string;
}
