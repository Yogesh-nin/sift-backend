import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * Regression coverage for the pre-M2 security audit findings.
 *
 * This suite lives in its own file deliberately: the throttler keeps its counters
 * in memory per app instance, so sharing a file with the main auth flow would let
 * one suite exhaust the other's budget.
 *
 * Request budget for this file — global 100/min, signup 10/min, login 5/min:
 *   signup  : 1 rejected + 6 racing              = 7  (under 10)
 *   login   : 8, deliberately exceeding 5        -> expects 429
 */
describe('Security hardening (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('security headers (finding 05)', () => {
    it('does not advertise the framework and sets protective headers', async () => {
      const res = await request(server).get('/api/v1/health').expect(200);

      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toBeDefined();
    });
  });

  describe('request validation (finding 12)', () => {
    it('rejects unknown properties instead of silently stripping them', async () => {
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `stray-${suffix}@example.com`,
          password: 'password123',
          name: `Stray ${suffix}`,
          role: 'OWNER', // not on the DTO — must be refused, not ignored
        })
        .expect(400);

      expect(res.body).toMatchObject({
        statusCode: 400,
        error: expect.any(String),
      });
    });
  });

  describe('centralized error handling (finding 01)', () => {
    it('turns a concurrent-signup unique violation into 409, never 500', async () => {
      const email = `race-${suffix}@example.com`;
      const payload = {
        email,
        password: 'password123',
        name: `Racer ${suffix}`,
      };

      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          request(server).post('/api/v1/auth/signup').send(payload),
        ),
      );
      const codes = results.map((r) => r.status);

      expect(codes.filter((c) => c === 201)).toHaveLength(1);
      expect(codes.filter((c) => c === 409)).toHaveLength(5);
      expect(codes).not.toContain(500);
    });

    it('returns the documented { statusCode, message, error } envelope', async () => {
      const res = await request(server)
        .post('/api/v1/orgs/invitations/accept')
        .set('Authorization', 'Bearer not-a-real-token')
        .send({ token: 'whatever' })
        .expect(401);

      // `toEqual` is exact on purpose: an error nobody was reading closely is how
      // a stack trace or a Prisma `meta` reaches a client. `details` must be
      // absent here, not present-and-null — the filter omits the key entirely
      // unless the thrower opted in.
      expect(res.body).toEqual({
        statusCode: 401,
        message: expect.anything(),
        error: expect.any(String),
      });
    });
  });

  describe('OpenAPI spec', () => {
    it('documents every route, under the global prefix, with bearer auth declared', () => {
      // Built from the same app instance the tests run against, so a new endpoint
      // that forgets its decorators shows up here rather than in production.
      const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder()
          .setTitle('Sift API')
          .setVersion('1.0')
          .addBearerAuth(
            { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            'bearer',
          )
          .build(),
      );

      const paths = Object.keys(document.paths);
      expect(paths).toEqual(
        expect.arrayContaining([
          '/api/v1/health',
          '/api/v1/auth/signup',
          '/api/v1/auth/login',
          '/api/v1/auth/refresh',
          '/api/v1/auth/logout',
          '/api/v1/auth/logout-all',
          '/api/v1/auth/sessions',
          '/api/v1/auth/sessions/{sessionId}',
          '/api/v1/auth/me',
          '/api/v1/auth/verify-email',
          '/api/v1/auth/verify-email/resend',
          '/api/v1/orgs',
          '/api/v1/orgs/invitations/mine',
          '/api/v1/orgs/invitations/accept',
          '/api/v1/orgs/invitations/{invitationId}/accept',
          '/api/v1/orgs/{orgId}/members',
          '/api/v1/orgs/{orgId}/invitations',
          '/api/v1/orgs/{orgId}/members/{membershipId}',
          '/api/v1/orgs/{orgId}/members/{membershipId}/role',
          '/api/v1/orgs/{orgId}',
          '/api/v1/orgs/{orgId}/documents',
          '/api/v1/orgs/{orgId}/documents/{documentId}',
          '/api/v1/orgs/{orgId}/documents/{documentId}/chunks',
          '/api/v1/orgs/{orgId}/documents/{documentId}/reembed',
          '/api/v1/orgs/{orgId}/search',
          '/api/v1/orgs/{orgId}/chat/sessions',
          '/api/v1/orgs/{orgId}/chat/sessions/{sessionId}',
          '/api/v1/orgs/{orgId}/chat/sessions/{sessionId}/messages',
        ]),
      );

      expect(document.components?.securitySchemes).toHaveProperty('bearer');

      // Every path must be prefixed — a route escaping /api/v1 is a routing bug.
      expect(paths.every((p) => p.startsWith('/api/v1/'))).toBe(true);

      // The documented error envelope must match what AllExceptionsFilter returns.
      // `details` is optional and opt-in — a thrower has to supply it explicitly,
      // and the filter allowlists that one key rather than spreading the payload.
      const errorSchema = document.components?.schemas?.ErrorResponseDto as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(errorSchema?.properties ?? {}).sort()).toEqual([
        'details',
        'error',
        'message',
        'statusCode',
      ]);
      expect(errorSchema?.required ?? []).not.toContain('details');
    });

    it('declares the org-scoped 403 that proves tenant isolation is part of the contract', () => {
      const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().setTitle('Sift API').setVersion('1.0').build(),
      );

      const members = document.paths['/api/v1/orgs/{orgId}/members']?.get;
      expect(members?.responses).toHaveProperty('403');
    });
  });

  describe('rate limiting (finding 02)', () => {
    it('starts returning 429 once the login budget is spent', async () => {
      const codes: number[] = [];
      for (let i = 0; i < 8; i++) {
        const res = await request(server)
          .post('/api/v1/auth/login')
          .send({
            email: `nobody-${suffix}@example.com`,
            password: 'wrong-password',
          });
        codes.push(res.status);
      }

      // First five are genuine auth failures; the rest are throttled.
      expect(codes.slice(0, 5).every((c) => c === 401)).toBe(true);
      expect(codes).toContain(429);
    });
  });
});
