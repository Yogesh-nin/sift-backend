import { INestApplication } from '@nestjs/common';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, uniqueSuffix } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';

const PASSWORD = 'password123';

/**
 * The refresh-token lifecycle, end to end against the real database.
 *
 * Its own spec file, like hardening: throttler counters are per app instance, so a
 * suite that spends another suite's budget fails with 429s that look like real bugs.
 *
 * Request budget for this file — global 100/min, signup 10/min, login 5/min,
 * refresh 20/min:
 *   signup  : 2  (the main user, plus one to prove sessions are per-account)
 *   login   : 4  (logout, two "devices" for the session list, one to log back in)
 *   refresh : 9
 *
 * The tests run in order and share state deliberately: rotation, reuse detection and
 * revocation are a *sequence*, and testing them independently would miss the thing
 * that matters — that a spent token stays spent.
 */
describe('Refresh tokens (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();
  const email = `refresh-${suffix}@example.com`;

  let signupBody: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
  };
  /** The token issued at signup, rotated away in the first refresh. */
  let firstToken: string;
  /** Its replacement — killed as collateral when the first one is replayed. */
  let secondToken: string;
  /** Two "devices", used by the session-list tests and then by logout-all. */
  let phone: { accessToken: string; refreshToken: string };
  let laptop: { accessToken: string; refreshToken: string };

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    const res = await request(server)
      .post('/api/v1/auth/signup')
      .send({
        email,
        password: PASSWORD,
        name: 'Refresh Tester',
        orgName: `Refresh Org ${suffix}`,
      })
      .expect(201);

    signupBody = res.body;
    firstToken = res.body.refreshToken;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    // Refresh token rows cascade with the user.
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('issuing', () => {
    it('returns a refresh token and the access token lifetime alongside the JWT', () => {
      expect(signupBody.refreshToken).toEqual(expect.any(String));
      expect(signupBody.expiresIn).toBeGreaterThan(0);
    });

    it('issues an access token that expires in minutes, not days', () => {
      const [, payload] = signupBody.accessToken.split('.');
      const { iat, exp } = JSON.parse(
        Buffer.from(payload, 'base64url').toString(),
      );

      // The reported expiresIn must be the truth about the JWT, not a separate claim
      // a client could be misled by.
      expect(exp - iat).toBe(signupBody.expiresIn);
      expect(exp - iat).toBeLessThanOrEqual(3600);
    });

    it('stores only a hash — the plaintext token is nowhere in the database', async () => {
      const rows = await prisma.refreshToken.findMany({
        where: { user: { email } },
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].tokenHash).not.toBe(firstToken);
      expect(rows[0].tokenHash).toBe(
        createHash('sha256').update(firstToken).digest('hex'),
      );
    });
  });

  describe('rotation', () => {
    it('exchanges a refresh token for a working new pair', async () => {
      const res = await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstToken })
        .expect(200);

      expect(res.body.refreshToken).not.toBe(firstToken);
      expect(res.body.user.email).toBe(email);
      expect(res.body.user).not.toHaveProperty('passwordHash');
      secondToken = res.body.refreshToken;

      // The point of the exchange: the new access token has to actually work.
      const me = await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .expect(200);
      expect(me.body.email).toBe(email);
    });

    it('refuses the token it just rotated away', async () => {
      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: firstToken })
        .expect(401);
    });

    // The replay above is indistinguishable from a stolen token being used, so the
    // whole session dies — including the replacement the legitimate client holds.
    it('revokes the entire session once a spent token is replayed', async () => {
      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: secondToken })
        .expect(401);
    });

    it('rejects a token it never issued', async () => {
      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: 'not-a-real-token' })
        .expect(401);
    });

    it('rejects a malformed body before it reaches the database', async () => {
      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: '' })
        .expect(400);
    });
  });

  describe('logout', () => {
    it('ends the session the refresh token belongs to', async () => {
      const login = await request(server)
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);

      await request(server)
        .post('/api/v1/auth/logout')
        .send({ refreshToken: login.body.refreshToken })
        .expect(204);

      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: login.body.refreshToken })
        .expect(401);
    });

    // Public endpoint: answering differently for a real token would make it an oracle.
    it('answers 204 for a token that never existed', async () => {
      await request(server)
        .post('/api/v1/auth/logout')
        .send({ refreshToken: 'never-issued' })
        .expect(204);
    });
  });

  describe('session list', () => {
    const PHONE = 'SiftTest-Phone/1.0';
    const LAPTOP = 'SiftTest-Laptop/1.0';

    beforeAll(async () => {
      const phoneLogin = await request(server)
        .post('/api/v1/auth/login')
        .set('User-Agent', PHONE)
        .send({ email, password: PASSWORD })
        .expect(200);
      phone = phoneLogin.body;

      const laptopLogin = await request(server)
        .post('/api/v1/auth/login')
        .set('User-Agent', LAPTOP)
        .send({ email, password: PASSWORD })
        .expect(200);
      laptop = laptopLogin.body;
    });

    it('lists one entry per logged-in device, marking the caller', async () => {
      const res = await request(server)
        .get('/api/v1/auth/sessions')
        .set('User-Agent', PHONE)
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(200);

      const agents = res.body.map((s: { userAgent: string }) => s.userAgent);
      expect(agents).toEqual(expect.arrayContaining([PHONE, LAPTOP]));

      // Exactly one session is the one making the request, and it's the phone's.
      const current = res.body.filter(
        (s: { current: boolean }) => s.current,
      ) as { userAgent: string; startedAt: string; lastActiveAt: string }[];
      expect(current).toHaveLength(1);
      expect(current[0].userAgent).toBe(PHONE);
      expect(new Date(current[0].startedAt).getTime()).toBeLessThanOrEqual(
        new Date(current[0].lastActiveAt).getTime(),
      );
    });

    it('ends one device without touching the others', async () => {
      const before = await request(server)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(200);
      const laptopSession = before.body.find(
        (s: { userAgent: string }) => s.userAgent === LAPTOP,
      );

      await request(server)
        .delete(`/api/v1/auth/sessions/${laptopSession.id}`)
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(204);

      // The laptop can no longer refresh...
      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: laptop.refreshToken })
        .expect(401);

      // ...but the phone is untouched, which is the whole point of per-session ids.
      const after = await request(server)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(200);
      expect(
        after.body.map((s: { userAgent: string }) => s.userAgent),
      ).not.toContain(LAPTOP);
    });

    it('404s on a session id that does not exist', async () => {
      await request(server)
        .delete('/api/v1/auth/sessions/00000000-0000-4000-8000-000000000000')
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(404);
    });

    // Someone else's session id must be indistinguishable from a made-up one.
    it("refuses to end another account's session, and says only 404", async () => {
      const stranger = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `stranger-${suffix}@example.com`,
          password: PASSWORD,
          name: 'Stranger',
          orgName: `Stranger Org ${suffix}`,
        })
        .expect(201);

      const theirs = await request(server)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${stranger.body.accessToken}`)
        .expect(200);

      await request(server)
        .delete(`/api/v1/auth/sessions/${theirs.body[0].id}`)
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(404);

      // Still live — the 404 was a refusal, not a silent success.
      await request(server)
        .get('/api/v1/auth/sessions')
        .set('Authorization', `Bearer ${stranger.body.accessToken}`)
        .expect(200);
    });
  });

  describe('logout-all', () => {
    it('requires authentication', async () => {
      await request(server).post('/api/v1/auth/logout-all').expect(401);
    });

    // Reuses the phone session rather than logging in again — the login throttle is
    // 5/min for this whole file, and a spent budget shows up as a confusing 429.
    it('ends every live session, including the access token that asked', async () => {
      // `iat` has one-second resolution, so the revocation epoch is compared in whole
      // seconds — a token minted in the *same* second as the revocation is allowed to
      // survive, deliberately, because the alternative is a fresh login being rejected
      // when it rounds down past the epoch. Cross the boundary so this tests the real
      // behaviour rather than that grace window.
      await new Promise((resolve) => setTimeout(resolve, 1_100));

      const res = await request(server)
        .post('/api/v1/auth/logout-all')
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(200);

      expect(res.body.revokedSessions).toBeGreaterThanOrEqual(1);

      // The distinguishing feature of logout-all: the access token dies *now*, rather
      // than staying valid for the rest of its lifetime.
      await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${phone.accessToken}`)
        .expect(401);

      await request(server)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: phone.refreshToken })
        .expect(401);

      const live = await prisma.refreshToken.count({
        where: { user: { email }, revokedAt: null },
      });
      expect(live).toBe(0);
    });

    it('lets the user log back in straight afterwards', async () => {
      // Guards the epoch comparison from the opposite failure: if it were done in
      // milliseconds, a login within the same second as the revocation would hand back
      // an access token that its own `iat` immediately invalidates.
      const again = await request(server)
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);

      await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${again.body.accessToken}`)
        .expect(200);
    });
  });
});
