import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../../../src/app.module';
import { AllExceptionsFilter } from '../../../src/common/filters/all-exceptions.filter';
import { setupTrustProxy } from '../../../src/common/trust-proxy';
import { setupBodyLimits } from '../../../src/common/body-limits';
import { setupCompression } from '../../../src/common/compression';
import { MailerService } from '../../../src/common/mailer/mailer.service';
import { InMemoryMailerService } from './in-memory-mailer';
import {
  EmbeddingProvider,
  FakeEmbeddingProvider,
} from '../../../src/embeddings/embedding-provider';
import { EmbeddingsService } from '../../../src/embeddings/embeddings.service';

/**
 * Boots a real Nest app configured exactly as main.ts does, against the real dev DB.
 * Keep this in sync with main.ts — an e2e suite running a different pipe/filter
 * setup than production tests something nobody ships.
 */
export async function createTestApp(): Promise<INestApplication<App>> {
  // Producer only — the worker is switched off in `utils/env-setup.ts`, which
  // runs early enough to beat this file's own hoisted imports. See the comment
  // there; setting it here does not work and the reason is not obvious.
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  })
    // The one deliberate divergence from main.ts: mail goes to an in-memory
    // outbox instead of the console. Everything else about the bootstrap must
    // stay identical. Verification tokens never travel over the API and are
    // stored hashed, so reading the outbox is the only way for a test to follow
    // the link — which is also exactly what a real user does.
    .overrideProvider(MailerService)
    .useClass(InMemoryMailerService)
    // The second deliberate divergence: embeddings are derived from a hash rather
    // than fetched from Gemini. Not for speed alone — a suite that calls a remote
    // model needs an API key to run at all, costs quota per run, and is testing a
    // model that is free to return slightly different numbers tomorrow. The fake
    // is deterministic and offline, so what these tests assert is the *pipeline*:
    // that chunks are written, replaced, scoped to their tenant, and ordered.
    //
    // What it deliberately cannot assert is retrieval quality. Its vectors carry
    // no meaning, so a test claiming a particular document ranks first under this
    // provider would be asserting a property of SHA-256.
    .overrideProvider(EmbeddingProvider)
    .useClass(FakeEmbeddingProvider)
    .compile();

  const app = moduleFixture.createNestApplication();
  // A no-op unless TRUST_PROXY is set, but it stays here so this bootstrap keeps
  // matching main.ts rather than drifting the moment someone configures it.
  setupTrustProxy(app, app.get(ConfigService));
  // Without this the suite would parse bodies at Express's 100kb default while
  // production parses at 4mb, so a document-size test here would prove nothing.
  setupBodyLimits(app);
  setupCompression(app);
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

/** The outbox this app is writing to — the test-side stand-in for an inbox. */
export function outboxOf(app: INestApplication<App>): InMemoryMailerService {
  return app.get(MailerService);
}

/**
 * Signs a user up and confirms their address, the way a real user would: read the
 * link out of the mail, POST the token back. Most suites want a verified account
 * and don't care about the ceremony.
 */
export async function verifyEmailOf(
  app: INestApplication<App>,
  email: string,
): Promise<void> {
  const token = outboxOf(app).verificationTokenFor(email);
  await request(app.getHttpServer())
    .post('/api/v1/auth/verify-email')
    .send({ token })
    .expect(200);
}

/**
 * Run a document's embedding now, synchronously, instead of waiting for the queue.
 *
 * The worker really is running in these tests — `EmbeddingsModule` is part of
 * `AppModule` — so a document created over HTTP does get picked up on its own. But
 * a test that waits for that is asserting on a race: it has to poll, pick a
 * timeout, and will fail intermittently on a loaded machine for reasons that have
 * nothing to do with the code under test.
 *
 * So the queue's *delivery* is verified elsewhere (the enqueue calls are asserted
 * in unit tests, and the end-to-end path including Redis was verified by hand),
 * while these tests drive the same service the worker drives and assert on what it
 * writes. The thing being tested is the outcome, and this makes it deterministic.
 */
export async function embedNow(
  app: INestApplication<App>,
  documentId: string,
  orgId: string,
): Promise<void> {
  await app.get(EmbeddingsService).embedDocument(documentId, orgId);
}

/** A short, unique-per-run suffix so parallel/repeated test runs never collide on unique columns (email). */
export function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
