import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp, uniqueSuffix, verifyEmailOf } from './utils/test-app';
import { PrismaService } from '../../src/prisma/prisma.service';

const PASSWORD = 'password123';

/**
 * Request budget for this file — signup is throttled to 10/min, login to 5/min,
 * and the throttler's counters are per app instance (so per spec file).
 *
 *   signup       : 8  (alice, alice-duplicate, bob, dave, carol-via-invite,
 *                      impostor, unknown-token, erin)   -> 2 spare
 *   login        : 2                                    -> 3 spare
 *   verify-email : 4  (alice, bob, dave, erin)          -> 6 spare
 *
 * Only accounts that need the tokenless invitation routes have to be verified;
 * a signup redeeming an invitation token is already verified by having held it.
 *
 * Adding cases here means re-checking those counts, or a test fails with 429 and
 * looks like a real bug.
 */
describe('Auth & multi-tenancy (e2e)', () => {
  let app: INestApplication<App>;
  let server: App;
  let prisma: PrismaService;
  const suffix = uniqueSuffix();

  const emails = {
    alice: `alice-${suffix}@example.com`,
    bob: `bob-${suffix}@example.com`,
    carol: `carol-${suffix}@example.com`,
    dave: `dave-${suffix}@example.com`,
  };

  let aliceToken: string;
  let aliceOrgId: string;
  let bobToken: string;
  let daveToken: string;

  beforeAll(async () => {
    app = await createTestApp();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    // Deleting orgs cascades memberships/invitations; then clean up the users.
    await prisma.organization.deleteMany({
      where: { name: { contains: suffix } },
    });
    await prisma.user.deleteMany({ where: { email: { contains: suffix } } });
    await app.close();
  });

  describe('signup / login', () => {
    it('signs up a new user with a new org and never leaks passwordHash', async () => {
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.alice,
          password: PASSWORD,
          name: `Alice ${suffix}`,
        })
        .expect(201);

      expect(res.body.accessToken).toEqual(expect.any(String));
      expect(res.body.user.email).toBe(emails.alice);
      expect(res.body.user).not.toHaveProperty('passwordHash');

      aliceToken = res.body.accessToken;
    });

    it('rejects signing up with an email already in use', async () => {
      await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.alice,
          password: PASSWORD,
          name: `Alice ${suffix}`,
        })
        .expect(409);
    });

    it('rejects login with the wrong password', async () => {
      await request(server)
        .post('/api/v1/auth/login')
        .send({ email: emails.alice, password: 'wrong-password' })
        .expect(401);
    });

    it('logs in with the correct credentials', async () => {
      const res = await request(server)
        .post('/api/v1/auth/login')
        .send({ email: emails.alice, password: PASSWORD })
        .expect(200);

      expect(res.body.accessToken).toEqual(expect.any(String));
    });

    it('rejects unauthenticated access to a protected route', async () => {
      await request(server).get('/api/v1/auth/me').expect(401);
    });

    it('returns the current user with their org memberships', async () => {
      const res = await request(server)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);

      expect(res.body.email).toBe(emails.alice);
      expect(res.body.memberships).toHaveLength(1);
      expect(res.body.memberships[0].role).toBe('OWNER');
      // Signup accepts no org name, so the org is provisioned with a name derived
      // from the user — identical to what the Google path would produce.
      expect(res.body.memberships[0].org.name).toBe(
        `Alice ${suffix}'s Organization`,
      );
      aliceOrgId = res.body.memberships[0].org.id;
    });
  });

  describe('cross-org isolation', () => {
    beforeAll(async () => {
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.bob,
          password: PASSWORD,
          name: `Bob ${suffix}`,
        });
      bobToken = res.body.accessToken;
    });

    it('does not list another org in "my orgs"', async () => {
      const res = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${bobToken}`)
        .expect(200);

      expect(
        res.body.every((org: { id: string }) => org.id !== aliceOrgId),
      ).toBe(true);
    });

    it("forbids a non-member from reading another org's members", async () => {
      await request(server)
        .get(`/api/v1/orgs/${aliceOrgId}/members`)
        .set('Authorization', `Bearer ${bobToken}`)
        .expect(403);
    });

    it('forbids a non-member from deleting another org', async () => {
      await request(server)
        .delete(`/api/v1/orgs/${aliceOrgId}`)
        .set('Authorization', `Bearer ${bobToken}`)
        .expect(403);
    });

    it('lets an actual member read their own org members', async () => {
      const res = await request(server)
        .get(`/api/v1/orgs/${aliceOrgId}/members`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);

      expect(
        res.body.some(
          (m: { user: { email: string } }) => m.user.email === emails.alice,
        ),
      ).toBe(true);
    });
  });

  describe('invitations', () => {
    let inviteToken: string;
    let carolToken: string;
    let carolMembershipId: string;
    let daveInviteToken: string;

    beforeAll(async () => {
      const res = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.dave,
          password: PASSWORD,
          name: `Dave ${suffix}`,
        });
      daveToken = res.body.accessToken;
    });

    it('forbids a non-member from inviting into an org', async () => {
      await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${daveToken}`)
        .send({ email: emails.carol, role: 'MEMBER' })
        .expect(403);
    });

    it('lets an OWNER invite a new member by email', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ email: emails.carol, role: 'MEMBER' })
        .expect(201);

      expect(res.body.email).toBe(emails.carol);
      expect(res.body.role).toBe('MEMBER');
      inviteToken = res.body.token;
    });

    it('rejects accepting the invite from a different email than it was issued to', async () => {
      await request(server)
        .post('/api/v1/orgs/invitations/accept')
        .set('Authorization', `Bearer ${daveToken}`)
        .send({ token: inviteToken })
        .expect(403);
    });

    it('signs the invited user straight into the inviting org, creating no org of their own', async () => {
      const signup = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: emails.carol,
          password: PASSWORD,
          name: `Carol ${suffix}`,
          invitationToken: inviteToken,
        })
        .expect(201);
      carolToken = signup.body.accessToken;

      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${carolToken}`)
        .expect(200);

      // The whole point of the invite flow: exactly one org, the inviter's, and
      // no throwaway organization created as a side effect of signing up.
      expect(orgs.body).toHaveLength(1);
      expect(orgs.body[0].id).toBe(aliceOrgId);
      expect(orgs.body[0].role).toBe('MEMBER');
    });

    it('consumes the invitation, so the same token cannot be reused', async () => {
      await request(server)
        .post('/api/v1/orgs/invitations/accept')
        .set('Authorization', `Bearer ${carolToken}`)
        .send({ token: inviteToken })
        .expect(409);
    });

    it('rejects signing up with a token issued to a different email', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ email: `intended-${suffix}@example.com`, role: 'MEMBER' })
        .expect(201);

      await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `impostor-${suffix}@example.com`,
          password: PASSWORD,
          name: `Impostor ${suffix}`,
          invitationToken: res.body.token,
        })
        .expect(403);
    });

    it('rejects signing up with an unknown invitation token', async () => {
      await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: `nosuch-${suffix}@example.com`,
          password: PASSWORD,
          name: `No Such ${suffix}`,
          invitationToken: 'definitely-not-a-real-token',
        })
        .expect(404);
    });

    it('forbids a MEMBER from inviting others', async () => {
      await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${carolToken}`)
        .send({ email: emails.dave, role: 'MEMBER' })
        .expect(403);
    });

    it('lets the OWNER promote the MEMBER to ADMIN', async () => {
      const members = await request(server)
        .get(`/api/v1/orgs/${aliceOrgId}/members`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);
      const carolMembership = members.body.find(
        (m: { user: { email: string } }) => m.user.email === emails.carol,
      );
      carolMembershipId = carolMembership.id;

      await request(server)
        .patch(`/api/v1/orgs/${aliceOrgId}/members/${carolMembershipId}/role`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ role: 'ADMIN' })
        .expect(200);
    });

    it('now lets Carol (ADMIN) invite others', async () => {
      const res = await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${carolToken}`)
        .send({ email: emails.dave, role: 'MEMBER' })
        .expect(201);
      daveInviteToken = res.body.token;
    });

    // Dave already owns his own org. Accepting adds a SECOND membership rather than
    // replacing or conflicting with the first — one account, many orgs, independent
    // roles in each. This is what makes keeping org context out of the JWT necessary.
    it('lets an already-registered user join a second org, keeping their first', async () => {
      await request(server)
        .post('/api/v1/orgs/invitations/accept')
        .set('Authorization', `Bearer ${daveToken}`)
        .send({ token: daveInviteToken })
        .expect(201);

      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${daveToken}`)
        .expect(200);

      expect(orgs.body).toHaveLength(2);
      const own = orgs.body.find((o: { id: string }) => o.id !== aliceOrgId);
      const invited = orgs.body.find(
        (o: { id: string }) => o.id === aliceOrgId,
      );
      expect(own.role).toBe('OWNER'); // unchanged in his own org
      expect(invited.role).toBe('MEMBER'); // and only a MEMBER in Alice's
    });

    it('refuses to invite someone who is already a member', async () => {
      await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ email: emails.dave, role: 'ADMIN' })
        .expect(409);
    });

    it('still forbids an ADMIN (non-OWNER) from changing roles', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${aliceOrgId}/members/${carolMembershipId}/role`)
        .set('Authorization', `Bearer ${carolToken}`)
        .send({ role: 'MEMBER' })
        .expect(403);
    });
  });

  // Signup derives a placeholder org name, so renaming is how an org gets a real
  // one — the flow that replaces the org-name field the signup form used to have.
  describe('renaming an organization', () => {
    it('forbids a non-member from renaming an org', async () => {
      await request(server)
        .patch(`/api/v1/orgs/${aliceOrgId}`)
        .set('Authorization', `Bearer ${bobToken}`)
        .send({ name: `Hijacked ${suffix}` })
        .expect(403);
    });

    it('lets an OWNER rename their own org', async () => {
      const res = await request(server)
        .patch(`/api/v1/orgs/${aliceOrgId}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ name: `Acme ${suffix}` })
        .expect(200);

      expect(res.body.name).toBe(`Acme ${suffix}`);
    });

    it('reflects the new name for every member, not just the renamer', async () => {
      // Dave joined Alice's org as a MEMBER above and still owns his own.
      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${daveToken}`)
        .expect(200);

      const renamed = orgs.body.find(
        (o: { id: string }) => o.id === aliceOrgId,
      );
      expect(renamed.name).toBe(`Acme ${suffix}`);
    });
  });

  // The recovery path for someone who created an account without redeeming their
  // invite link — which is every user who signs in with Google, since the OAuth
  // redirect cannot carry the token.
  describe('discovering invitations addressed to you', () => {
    const erinEmail = `erin-${suffix}@example.com`;
    let erinToken: string;
    let erinInvitationId: string;

    it('lists a pending invitation for a user who signed up without the token', async () => {
      await request(server)
        .post(`/api/v1/orgs/${aliceOrgId}/invitations`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ email: erinEmail, role: 'MEMBER' })
        .expect(201);

      // Signs up cold, ignoring the invite entirely — so she founds her own org.
      const signup = await request(server)
        .post('/api/v1/auth/signup')
        .send({
          email: erinEmail,
          password: PASSWORD,
          name: `Erin ${suffix}`,
        })
        .expect(201);
      erinToken = signup.body.accessToken;

      // The address is still just a string she typed, so the routes that
      // authorize *on* that address are shut. This is the whole point: without
      // it, anyone could register a colleague's email and take their invitation.
      await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${erinToken}`)
        .expect(403);

      // Confirm it the way a real user does — follow the link that was mailed.
      await verifyEmailOf(app, erinEmail);

      const pending = await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${erinToken}`)
        .expect(200);

      expect(pending.body).toHaveLength(1);
      expect(pending.body[0].org.id).toBe(aliceOrgId);
      expect(pending.body[0].role).toBe('MEMBER');
      // The token is a secret for the email channel; the API must not re-emit it.
      expect(pending.body[0]).not.toHaveProperty('token');
      erinInvitationId = pending.body[0].id;
    });

    it("does not leak another user's invitations", async () => {
      await verifyEmailOf(app, emails.bob);

      const pending = await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${bobToken}`)
        .expect(200);

      expect(
        pending.body.every((i: { id: string }) => i.id !== erinInvitationId),
      ).toBe(true);
    });

    // The id isn't secret the way the token is — the email check is what actually
    // authorizes redemption, and it has to hold here too.
    it("forbids redeeming someone else's invitation by id", async () => {
      await request(server)
        .post(`/api/v1/orgs/invitations/${erinInvitationId}/accept`)
        .set('Authorization', `Bearer ${bobToken}`)
        .expect(403);
    });

    it('redeems it by id, adding the org alongside the one she already owns', async () => {
      await request(server)
        .post(`/api/v1/orgs/invitations/${erinInvitationId}/accept`)
        .set('Authorization', `Bearer ${erinToken}`)
        .expect(201);

      const orgs = await request(server)
        .get('/api/v1/orgs')
        .set('Authorization', `Bearer ${erinToken}`)
        .expect(200);

      expect(orgs.body).toHaveLength(2);
      expect(
        orgs.body.find((o: { id: string }) => o.id === aliceOrgId).role,
      ).toBe('MEMBER');
    });

    it('drops it from the pending list once redeemed', async () => {
      const pending = await request(server)
        .get('/api/v1/orgs/invitations/mine')
        .set('Authorization', `Bearer ${erinToken}`)
        .expect(200);

      expect(pending.body).toHaveLength(0);
    });
  });

  describe('last-owner protection', () => {
    it("refuses to remove the org's only owner", async () => {
      const members = await request(server)
        .get(`/api/v1/orgs/${aliceOrgId}/members`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);
      const aliceMembership = members.body.find(
        (m: { user: { email: string } }) => m.user.email === emails.alice,
      );

      await request(server)
        .delete(`/api/v1/orgs/${aliceOrgId}/members/${aliceMembership.id}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(400);
    });
  });
});
