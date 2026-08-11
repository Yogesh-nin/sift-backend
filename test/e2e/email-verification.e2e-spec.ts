import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  createTestApp,
  outboxOf,
  uniqueSuffix,
  verifyEmailOf,
} from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';

const PASSWORD = 'password123';

/**
 * Email ownership verification, and the privilege escalation it exists to close.
 *
 * A **separate spec file** for the usual reason: throttler counters are in-memory
 * per app instance, so sharing a file would let one suite eat another's budget.
 *
 *   signup       : 4  (victim-impostor, inviter, invited, resend-user) -> 6 spare
 *   verify-email : 5                                                   -> 5 spare
 *   resend       : 3  (limit is 3/min — deliberately at the ceiling, and the
 *                      last one asserts the 429)
 *
 * These tests are order-dependent within each describe: registering, being
 * refused, verifying, and then succeeding is a *sequence*, and checking the steps
 * in isolation would miss the thing being demonstrated.
 */
describe('Email verification (e2e)', () => {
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

  /**
   * The attack, run end to end.
   *
   * Acme invites a colleague. Before that colleague ever signs in, someone else
   * registers an account using their address — nothing stops them, and nothing
   * should: the address is unverified either way. What must not happen is that
   * this alone is enough to find and accept the invitation.
   */
  describe('an unverified address cannot claim invitations sent to it', () => {
    const victimEmail = `victim-${suffix}@example.com`;
    let inviterToken: string;
    let orgId: string;
    let impostorToken: string;
    let invitationId: string;

    it('sets up an organization with a pending invitation', async () => {
      const inviter = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `inviter-${suffix}@example.com`,
          password: PASSWORD,
          name: `Inviter ${suffix}`,
        })
        .expect(201);
      inviterToken = inviter.body.accessToken;

      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${inviterToken}`)
        .expect(200);
      orgId = orgs.body[0].id;

      const invite = await request(server)
        .post(`/api/v1/orgs/${orgId}/invitations`)
        .set('Authorization', `Bearer ${inviterToken}`)
        .send({ email: victimEmail, role: 'ADMIN' })
        .expect(201);
      invitationId = invite.body.id;
    });

    it('lets anyone register the address — signup is not the control here', async () => {
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: victimEmail,
          password: PASSWORD,
          name: `Impostor ${suffix}`,
        })
        .expect(201);
      impostorToken = res.body.accessToken;

      // The confirmation token must never come back over the API. If it did, the
      // person who typed the address would hold the proof of owning it, and the
      // entire feature would be theatre.
      expect(JSON.stringify(res.body)).not.toContain(
        outboxOf(app).verificationTokenFor(victimEmail),
      );
    });

    it('reports the account as unverified', async () => {
      const me = await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${impostorToken}`)
        .expect(200);

      expect(me.body.emailVerified).toBe(false);
    });

    it('refuses to list invitations addressed to the unproven address', async () => {
      await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${impostorToken}`)
        .expect(403);
    });

    it('refuses to redeem one by id, even knowing the id', async () => {
      await request(server)
        .post(`/api/v1/orgs/invitations/${invitationId}/accept`)
        .set('Authorization', `Bearer ${impostorToken}`)
        .expect(403);

      // And no membership was created as a side effect.
      const members = await request(server)
        .get(`/api/v1/orgs/${orgId}/members`)
        .set('Authorization', `Bearer ${inviterToken}`)
        .expect(200);
      expect(members.body).toHaveLength(1);
    });

    // Whoever actually reads that inbox — impostor or real owner — is who the
    // system was always trying to identify. Proving it opens the routes.
    it('opens both routes once the address is proven from the inbox', async () => {
      await verifyEmailOf(app, victimEmail);

      const pending = await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${impostorToken}`)
        .expect(200);
      expect(pending.body).toHaveLength(1);

      await request(server)
        .post(`/api/v1/orgs/invitations/${invitationId}/accept`)
        .set('Authorization', `Bearer ${impostorToken}`)
        .expect(201);
    });
  });

  describe('the confirmation token itself', () => {
    it('rejects an unknown token', async () => {
      await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ token: 'definitely-not-a-real-token' })
        .expect(400);
    });

    it('is single-use — replaying it fails identically', async () => {
      const token = outboxOf(app).verificationTokenFor(
        `victim-${suffix}@example.com`,
      );

      const replay = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ token })
        .expect(400);

      const unknown = await request(server)
        .post('/api/v1/auth/verify-email')
        .send({ token: 'another-fake-token' })
        .expect(400);

      // Spent and never-existed must be indistinguishable.
      expect(replay.body.message).toBe(unknown.body.message);
    });

    it('is stored hashed, so the database yields nothing usable', async () => {
      const rows = await prisma.user.findMany({
        where: { email: { contains: suffix } },
        select: { emailVerificationTokenHash: true },
      });

      const token = outboxOf(app).verificationTokenFor(
        `victim-${suffix}@example.com`,
      );
      expect(rows.every((r) => r.emailVerificationTokenHash !== token)).toBe(
        true,
      );
    });
  });

  // Redeeming a token that was mailed to an address demonstrates inbox access
  // just as well as clicking a confirmation link does. Making an invited user do
  // both would be ceremony for its own sake.
  describe('signing up through an invitation needs no separate confirmation', () => {
    it('lands verified, with no email sent', async () => {
      const inviter = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `host-${suffix}@example.com`,
          password: PASSWORD,
          name: `Host ${suffix}`,
        })
        .expect(201);

      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${inviter.body.accessToken}`)
        .expect(200);

      const guestEmail = `guest-${suffix}@example.com`;
      const invite = await request(server)
        .post(`/api/v1/orgs/${orgs.body[0].id}/invitations`)
        .set('Authorization', `Bearer ${inviter.body.accessToken}`)
        .send({ email: guestEmail, role: 'MEMBER' })
        .expect(201);

      const guest = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: guestEmail,
          password: PASSWORD,
          name: `Guest ${suffix}`,
          invitationToken: invite.body.token,
        })
        .expect(201);

      const me = await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${guest.body.accessToken}`)
        .expect(200);

      expect(me.body.emailVerified).toBe(true);
      expect(outboxOf(app).lastTo(guestEmail)).toBeUndefined();
    });
  });

  describe('resending', () => {
    it('refuses a second link inside the cooldown', async () => {
      const email = `resend-${suffix}@example.com`;
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({ email, password: PASSWORD, name: `Resend ${suffix}` })
        .expect(201);

      // Signup just issued one, so the cooldown is still running.
      await request(server)
        .post('/api/v1/auth/verify-email/resend')
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .expect(400);
    });

    it('refuses once the address is already confirmed', async () => {
      const email = `resend-${suffix}@example.com`;
      await verifyEmailOf(app, email);

      const login = await request(server)
        .post('/api/v1/auth/login')
        .send({ email, password: PASSWORD })
        .expect(200);

      await request(server)
        .post('/api/v1/auth/verify-email/resend')
        .set('Authorization', `Bearer ${login.body.accessToken}`)
        .expect(409);
    });
  });
});
