import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { App } from 'supertest/types';
import { AppModule } from '../../../src/app.module';
import { AllExceptionsFilter } from '../../../src/common/filters/all-exceptions.filter';
import { setupTrustProxy } from '../../../src/common/trust-proxy';

/**
 * Boots a real Nest app configured exactly as main.ts does, against the real dev DB.
 * Keep this in sync with main.ts — an e2e suite running a different pipe/filter
 * setup than production tests something nobody ships.
 */
export async function createTestApp(): Promise<INestApplication<App>> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleFixture.createNestApplication();
  // A no-op unless TRUST_PROXY is set, but it stays here so this bootstrap keeps
  // matching main.ts rather than drifting the moment someone configures it.
  setupTrustProxy(app, app.get(ConfigService));
  app.use(helmet());
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  return app;
}

/** A short, unique-per-run suffix so parallel/repeated test runs never collide on unique columns (email). */
export function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
