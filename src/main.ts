import { NestFactory } from '@nestjs/core';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { setupTrustProxy } from './common/trust-proxy';
import { setupBodyLimits } from './common/body-limits';
import { setupCompression } from './common/compression';

/**
 * Mounts OpenAPI docs at /docs (JSON at /docs-json).
 *
 * Not behind the global prefix: setGlobalPrefix only applies to controller routes,
 * and Swagger serves through middleware. It is also unaffected by JwtAuthGuard for
 * the same reason — hence the production gating in bootstrap().
 */
function setupSwagger(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Sift API')
    .setDescription(
      [
        'Multi-tenant AI knowledge base — organizations own documents, and members search them semantically or ask an AI copilot grounded in that content.',
        '',
        '**Authentication.** Call `POST /auth/signup` or `POST /auth/login`, then send the returned token as `Authorization: Bearer <token>`. Use the **Authorize** button above to apply it to every request here.',
        '',
        '**Organization scoping.** The token carries no organization context by design. Org-scoped routes take `:orgId` in the path, and membership is re-verified against the database on every request, so a role change takes effect immediately. Requesting an org you do not belong to returns `403`.',
        '',
        '**Errors** all share the shape `{ statusCode, message, error }`.',
      ].join('\n'),
    )
    .setVersion('1.0')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'bearer',
    )
    .addTag('auth', 'Signup, login, Google OAuth, and the current user')
    .addTag(
      'organizations',
      'Organizations, membership, invitations, and roles',
    )
    .addTag(
      'documents',
      'Markdown documents, scoped to an organization — the corpus search and chat read from',
    )
    .addTag(
      'search',
      'Semantic search over an organization’s document chunks, ranked by meaning rather than keyword',
    )
    .addTag('health', 'Service health')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: { persistAuthorization: true },
    customSiteTitle: 'Sift API',
  });
}

/**
 * Browser clients live on a different origin (the frontend is on :3001), so
 * every fetch from them is cross-origin and dies at the preflight without this.
 *
 * The allowlist is explicit rather than `origin: true`: the access token is
 * returned in the response body and stored in localStorage, so a permissive
 * origin would let any site read authenticated responses. `credentials` stays
 * off for the same reason — nothing here rides on cookies.
 */
function setupCors(app: INestApplication, config: ConfigService): void {
  const origins = (config.get<string>('CORS_ORIGINS') ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: origins.length > 0 ? origins : ['http://localhost:3001'],
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false,
    maxAge: 86_400,
  });
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const config = app.get(ConfigService);

  // Must precede anything that reads req.ip — the throttler and session recording.
  setupTrustProxy(app, config);

  // Replaces Express's unchosen 100kb default, which silently capped document size.
  setupBodyLimits(app);

  // Before helmet and the routes: compression wraps res.write, so it has to be
  // installed ahead of whatever produces the body.
  setupCompression(app);

  // Security headers, and drop the X-Powered-By framework fingerprint.
  app.use(helmet());

  setupCors(app, config);

  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      // Reject unknown properties instead of silently stripping them, so a client
      // sending e.g. { role: 'OWNER' } to a route that ignores it gets a 400 rather
      // than a misleading success.
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  // API docs enumerate the attack surface, so they are off in production unless
  // deliberately switched on — which is reasonable for a public portfolio deploy,
  // but should be a decision rather than a default.
  const isProduction = config.get<string>('NODE_ENV') === 'production';
  if (!isProduction || config.get<string>('SWAGGER_ENABLED') === 'true') {
    setupSwagger(app);
  }

  // Let PrismaService.onModuleDestroy actually run on SIGTERM.
  app.enableShutdownHooks();

  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();
