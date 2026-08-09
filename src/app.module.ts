import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as Joi from 'joi';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { OrgsModule } from './orgs/orgs.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';

/** Placeholder shipped in .env.example — refuse to boot if it reaches a real deployment. */
const PLACEHOLDER_JWT_SECRET = 'dev-secret-change-me';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // Fail at boot on missing or weak configuration rather than at the first
      // request that happens to need it.
      validationSchema: Joi.object({
        NODE_ENV: Joi.string()
          .valid('development', 'test', 'production')
          .default('development'),
        PORT: Joi.number().port().default(3000),
        DATABASE_URL: Joi.string().required(),
        REDIS_URL: Joi.string().required(),
        JWT_SECRET: Joi.string()
          .min(32)
          .required()
          .disallow(PLACEHOLDER_JWT_SECRET)
          .messages({
            'any.invalid':
              'JWT_SECRET is still the placeholder from .env.example — generate one with `openssl rand -base64 48`',
            'string.min': 'JWT_SECRET must be at least 32 characters',
          }),
        // Force API docs on in production (off there by default — they enumerate
        // the attack surface). Reasonable to enable for a public portfolio deploy.
        SWAGGER_ENABLED: Joi.string().valid('true', 'false').optional(),
        // Optional integrations: absent is fine, the app degrades rather than failing.
        GEMINI_API_KEY: Joi.string().allow('').optional(),
        GOOGLE_CLIENT_ID: Joi.string().allow('').optional(),
        GOOGLE_CLIENT_SECRET: Joi.string().allow('').optional(),
        GOOGLE_CALLBACK_URL: Joi.string().uri().allow('').optional(),
      }),
      validationOptions: { abortEarly: false },
    }),
    // Baseline ceiling for every route; credential endpoints tighten this further
    // with @Throttle (see AuthController).
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    PrismaModule,
    AuthModule,
    OrgsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Order matters: APP_GUARD providers run in registration order, so rate
    // limiting rejects a flood before any token verification work happens.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Every route requires a valid JWT by default — routes opt out with @Public().
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
})
export class AppModule {}
