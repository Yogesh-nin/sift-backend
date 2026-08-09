import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';
import { Public } from './common/decorators/public.decorator';

@ApiTags('health')
@Controller('health')
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Public()
  @Get()
  @ApiOperation({
    summary: 'Liveness check',
    description:
      'Currently reports the process only — it does not verify database or Redis connectivity, so it is not yet a readiness probe.',
  })
  @ApiResponse({
    status: 200,
    schema: { example: { status: 'ok' } },
  })
  getHealth() {
    return this.appService.getHealth();
  }
}
