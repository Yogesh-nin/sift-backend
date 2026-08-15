import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as Joi from 'joi';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { MailerModule } from './common/mailer/mailer.module';
import { AuthModule } from './auth/auth.module';
import { OrgsModule } from './orgs/orgs.module';
import { DocumentsModule } from './documents/documents.module';
import { SearchModule } from './search/search.module';
import { ChatModule } from './chat/chat.module';
import { ChatProviderModule } from './chat/chat-provider.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { OrgMembershipGuard } from './common/guards/org-membership.guard';
import { RolesGuard } from './common/guards/roles.guard';
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_REFRESH_TOKEN_TTL_DAYS,
} from './auth/auth.constants';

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
        // Access tokens are not revocable, so this is the window a stolen one stays
        // useful. Capped at an hour: past that the refresh token stops being the
        // thing that actually controls session length.
        // `.empty('')` so a copied-from-.env.example blank falls back to the default
        // instead of failing "must be a number" at boot.
        ACCESS_TOKEN_TTL_SECONDS: Joi.number()
          .empty('')
          .min(60)
          .max(3600)
          .default(DEFAULT_ACCESS_TOKEN_TTL_SECONDS),
        // How long a session survives without a refresh (sliding — each rotation
        // resets it).
        REFRESH_TOKEN_TTL_DAYS: Joi.number()
          .empty('')
          .min(1)
          .max(365)
          .default(DEFAULT_REFRESH_TOKEN_TTL_DAYS),
        // Force API docs on in production (off there by default — they enumerate
        // the attack surface). Reasonable to enable for a public portfolio deploy.
        SWAGGER_ENABLED: Joi.string().valid('true', 'false').optional(),
        // --- Test-address verification shortcut. Both must be set for it to work. ---
        //
        // Together these let any address ending in TEST_EMAIL_SUFFIX be confirmed with
        // one fixed code, so manual testing doesn't need a real inbox.
        //
        // In production that is a straight authentication bypass — it would let anyone
        // confirm a matching address and walk back into the invitation escalation that
        // email verification exists to close. So it isn't merely discouraged: setting
        // either one with NODE_ENV=production **fails the boot**, the same way the
        // placeholder JWT_SECRET does. A bypass you can forget to turn off is not a
        // bypass you should be able to configure.
        TEST_EMAIL_SUFFIX: Joi.string()
          .allow('')
          .optional()
          .when('NODE_ENV', {
            is: 'production',
            then: Joi.valid('').messages({
              'any.only':
                'TEST_EMAIL_SUFFIX must not be set in production — it enables a verification bypass',
            }),
          }),
        TEST_EMAIL_VERIFICATION_CODE: Joi.string()
          .allow('')
          .optional()
          .when('NODE_ENV', {
            is: 'production',
            then: Joi.valid('').messages({
              'any.only':
                'TEST_EMAIL_VERIFICATION_CODE must not be set in production — it enables a verification bypass',
            }),
          }),
        // Comma-separated browser origins allowed to call this API. Defaults to
        // the local frontend (:3001); a real deployment must set its own.
        CORS_ORIGINS: Joi.string().allow('').optional(),
        // How many reverse proxies sit in front of this app. Unset means none, so
        // X-Forwarded-For is ignored and req.ip is the socket address. See
        // src/common/trust-proxy.ts — this affects rate limiting, not just logging.
        TRUST_PROXY: Joi.string().allow('').optional(),
        // Where the Google OAuth callback sends the browser back to.
        FRONTEND_URL: Joi.string().uri().allow('').optional(),
        // Whether this process consumes embedding jobs. `false` makes it a
        // producer only, which is how the API and the worker get split across
        // separate deployments without a code change. Validated here so a typo
        // fails the boot rather than silently leaving nothing consuming the queue.
        EMBEDDING_WORKER_ENABLED: Joi.boolean().empty('').default(true),
        // Which EmbeddingProvider implementation is wired up. `fake` derives vectors
        // from a hash so the pipeline runs offline and deterministically; it is what
        // the e2e suite selects. Anything other than these two values fails the boot
        // rather than falling through to a default, because "embeddings silently
        // stopped being real" is not a state worth being tolerant about.
        EMBEDDING_PROVIDER: Joi.string()
          .valid('gemini', 'fake')
          .empty('')
          .default('gemini'),
        // Which ChatProvider implementation answers questions. `fake` returns a
        // deterministic, prompt-sensitive answer so the chat path can be tested
        // offline; it is what the e2e suite selects. Explicit for D-62's reason,
        // which is sharper for generation than it is for embeddings: a silently
        // faked *answer* is indistinguishable from a real one to everything
        // downstream, including the person reading it.
        CHAT_PROVIDER: Joi.string()
          .valid('gemini', 'fake')
          .empty('')
          .default('gemini'),
        // Required once either Gemini provider is selected — which is the default
        // for both. This was optional through M2, when nothing called it; leaving
        // it optional now would let the app boot fully configured to embed and
        // answer, then fail on the first job or the first question instead of at
        // startup.
        GEMINI_API_KEY: Joi.when(
          Joi.object({
            EMBEDDING_PROVIDER: Joi.string().valid('fake').required(),
            CHAT_PROVIDER: Joi.string().valid('fake').required(),
          }).unknown(),
          {
            // Both faked: no key needed.
            then: Joi.string().allow('').optional(),
            // Either one is real: the key is what makes it work.
            otherwise: Joi.string().required(),
          },
        ),
        // Optional integrations: absent is fine, the app degrades rather than failing.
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
    MailerModule,
    AuthModule,
    OrgsModule,
    DocumentsModule,
    SearchModule,
    ChatProviderModule,
    ChatModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Order matters: APP_GUARD providers run in registration order, so rate
    // limiting rejects a flood before any token verification work happens.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // Every route requires a valid JWT by default — routes opt out with @Public().
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    // Any route with an `:orgId` param has the caller's membership verified against
    // the database here, before the handler runs. Global rather than per-route
    // `@UseGuards`, so a new org-scoped controller cannot be shipped unprotected by
    // forgetting a decorator — the param *is* the opt-in. No-ops on routes without
    // one. Must follow JwtAuthGuard, which is what sets req.user.
    { provide: APP_GUARD, useClass: OrgMembershipGuard },
    // Reads the role the guard above just verified, against @Roles() metadata.
    // Also global: a route carrying @Roles() but missing @UseGuards(RolesGuard)
    // would otherwise look restricted and enforce nothing.
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule {}
