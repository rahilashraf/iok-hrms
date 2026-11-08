import type { INestApplication } from '@nestjs/common';
import {
  invitationIssuedResponseSchema,
  passwordResetIssuedResponseSchema,
  reactivateUserResponseSchema,
  workforceDocumentSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { documentClient, syntheticPdf } from './support/documents.js';
import { createTestUser, signIn, type TestUser } from './support/identity.js';
import {
  authed,
  invitationBody,
  inviteeEmail,
  NEW_PASSWORD,
  publicPost,
  tokenFromLink,
} from './support/invitations.js';
import { linkClient, uniqueEmail } from './support/link.js';
import { workClient } from './support/work.js';

/**
 * Decision B13-6 (approved 2026-11-08), closing re-review finding A1. For an account linked to a
 * Person, every administrative operation that can make the account usable by its operator
 * (password reset, MFA reset, reactivation, invitation reissue) also needs organization-wide
 * `workforce.read_protected`. A link revokes outstanding reset links and expires a pending
 * invitation link issued before it. The attack chains run end to end through the real API with
 * synthetic data and the development memory store.
 */
describe('linked-account recovery (B13-6, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let l: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let hr: Actor;
  let victim: string;
  let restrictedDoc: { id: string; versionId: string };
  const DOB = '1983-06-21';
  const FIXTURE_PASSWORD_SUFFIX = 'Recovered';
  /** Decision B13-7: Owner and HR recoveries of linked accounts record the identity check. */
  const IV = { identityVerification: { method: 'IN_PERSON' } } as const;

  const tokenCount = (userId: string) => prisma.passwordResetToken.count({ where: { userId } });

  /** Refused with 403 and an audited, secret-free `linked_account_recovery` denial. */
  async function refusedAsLinkedRecovery(res: request.Response, userId: string, operation: string) {
    w.problem(res, 403, 'FORBIDDEN');
    const denial = await prisma.auditEvent.findFirst({
      where: {
        action: 'access.escalation_blocked',
        actorUserId: admin.user.id,
        subjectId: userId,
        outcome: 'DENIED',
      },
      orderBy: { occurredAt: 'desc' },
    });
    expect(denial?.details).toMatchObject({
      reason: 'linked_account_recovery',
      operation,
      required: ['workforce.read_protected'],
    });
    expect(JSON.stringify(denial)).not.toMatch(/#token=|resetUrl|activationUrl|tokenHash/);
  }

  /** An Employee account linked to the victim by the HR Officer. */
  async function linkedEmployee(options: { mfa?: boolean } = {}): Promise<TestUser> {
    const user = await createTestUser(app, {
      displayName: 'Synthetic linked employee (B13-6)',
      email: uniqueEmail('linked'),
    });
    await grantRole(app, user.id, 'EMPLOYEE');
    if (options.mfa) {
      // An organization role makes MFA required, so the first sign-in enrols an authenticator.
      await l.addPermissions(user.id, ['workforce.read']);
      await signIn(app, user);
    }
    const linked = await prisma.user.findFirst({ where: { personId: victim } });
    if (linked) w.ok(await l.unlinkCall(hr, victim, linked.id, 'Synthetic rotation'), 200);
    await l.link(hr, user.id, victim);
    return user;
  }

  /** The victim's protected data is unreachable to the Administrator by any route. */
  async function adminStillBlocked() {
    w.problem(await w.call(admin, 'get', `/people/${victim}/protected-details`), 403, 'FORBIDDEN');
    const dl = await documentClient(app).download(admin, restrictedDoc.id, restrictedDoc.versionId);
    expect(dl.status).toBe(404);
  }

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '10000',
        DOCUMENT_UPLOAD_RATE_LIMIT: '1000',
        APP_PUBLIC_URL: 'http://localhost:3000',
      }),
      { documentStore: new MemoryDocumentStore() },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    l = linkClient(app, w);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (B13-6)');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Administrator (B13-6)');
    const h = await createTestUser(app, { displayName: 'Synthetic HR Officer (B13-6)' });
    await grantRole(app, h.id, 'ADMIN');
    await l.addPermissions(h.id, ['workforce.read_protected']);
    hr = { user: h, session: await signIn(app, h) };

    victim = await l.personWithEmail(owner, uniqueEmail('b136victim'));
    const pd = w.ok(await w.call(owner, 'get', `/people/${victim}/protected-details`), 200)
      .body as { version: number };
    w.ok(
      await w.call(owner, 'put', `/people/${victim}/protected-details`, {
        version: pd.version,
        dateOfBirth: DOB,
        reason: 'Synthetic',
      }),
      200,
    );
    const category = (
      w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `B136 restricted ${w.letters()}`,
          restricted: true,
          selfServiceVisibility: 'VISIBLE',
        }),
        201,
      ).body as { id: string }
    ).id;
    const doc = workforceDocumentSchema.parse(
      (
        await documentClient(app).upload(
          owner,
          victim,
          { categoryId: category, title: 'Synthetic medical note (B13-6)' },
          syntheticPdf(),
        )
      ).body,
    );
    restrictedDoc = { id: doc.id, versionId: doc.currentVersion.id };
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  it('1 + 9. password reset of a linked Employee: refused before any token exists; nothing changes', async () => {
    const employee = await linkedEmployee();
    const session = await signIn(app, employee);
    const before = await tokenCount(employee.id);
    await refusedAsLinkedRecovery(
      await authed(app, admin).post('/password-resets', {
        userId: employee.id,
        reason: 'Synthetic',
      }),
      employee.id,
      'password_reset',
    );
    expect(await tokenCount(employee.id)).toBe(before);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: employee.id } });
    expect(row.credentialState).toBe('PASSWORD_SET');
    expect(row.email).toBe(employee.email);
    // The employee's own session was not revoked by the refused attempt.
    const me = await request(httpServer(app)).get('/api/v1/auth/me').set('cookie', session.cookie);
    expect(me.status).toBe(200);
    await adminStillBlocked();
  });

  it('2. MFA reset of a linked account: refused; the authenticator stays', async () => {
    const employee = await linkedEmployee({ mfa: true });
    const factors = await prisma.totpCredential.count({
      where: { userId: employee.id, status: 'ACTIVE' },
    });
    expect(factors).toBe(1);
    await refusedAsLinkedRecovery(
      await authed(app, admin).post(`/users/${employee.id}/mfa/reset`, { reason: 'Synthetic' }),
      employee.id,
      'mfa_reset',
    );
    expect(
      await prisma.totpCredential.count({ where: { userId: employee.id, status: 'ACTIVE' } }),
    ).toBe(1);
  });

  it('3 + 5. reactivation of a deactivated linked account, and any reset of it: refused, no token', async () => {
    const employee = await linkedEmployee();
    // Deactivating removes access (allowed to an Administrator who controls the account).
    w.ok(
      await w.call(admin, 'post', `/users/${employee.id}/deactivate`, { reason: 'Synthetic' }),
      200,
    );
    const row = await prisma.user.findUniqueOrThrow({ where: { id: employee.id } });
    expect(row.personId).toBe(victim); // the link survives deactivation
    const before = await tokenCount(employee.id);
    await refusedAsLinkedRecovery(
      await authed(app, admin).post(`/users/${employee.id}/reactivate`, { reason: 'Synthetic' }),
      employee.id,
      'reactivate',
    );
    expect((await prisma.user.findUniqueOrThrow({ where: { id: employee.id } })).status).toBe(
      'DEACTIVATED',
    );
    // A password reset of a deactivated account is refused as well (state rule).
    w.problem(
      await authed(app, admin).post('/password-resets', {
        userId: employee.id,
        reason: 'Synthetic',
      }),
      409,
      'CONFLICT',
    );
    expect(await tokenCount(employee.id)).toBe(before);
    await adminStillBlocked();
  });

  it('4. invitation reissue for a linked pending account: refused; the link had expired the old one', async () => {
    const email = inviteeEmail('b136pending');
    const invited = await authed(app, owner).post('/invitations', {
      ...(await invitationBody(app, ['EMPLOYEE'], email)),
      reason: 'Synthetic',
    });
    expect(invited.status, invited.text).toBe(201);
    const first = invitationIssuedResponseSchema.parse(invited.body);
    const pendingUser = first.invitation.userId;
    const linked = await prisma.user.findFirst({ where: { personId: victim } });
    if (linked) w.ok(await l.unlinkCall(hr, victim, linked.id, 'Synthetic rotation'), 200);
    await l.link(hr, pendingUser, victim);
    // The activation link issued before the link no longer works.
    const stale = await publicPost(app, '/activation/complete', {
      token: tokenFromLink(first.activationUrl),
      password: NEW_PASSWORD,
    });
    expect(stale.status).not.toBe(200);
    const invitationsBefore = await prisma.invitation.count({ where: { userId: pendingUser } });
    await refusedAsLinkedRecovery(
      await authed(app, admin).post(`/invitations/${first.invitation.id}/reissue`),
      pendingUser,
      'invitation_reissue',
    );
    expect(await prisma.invitation.count({ where: { userId: pendingUser } })).toBe(
      invitationsBefore,
    );
    // 7. The HR Officer may reissue; the person activates with the new link.
    const reissued = invitationIssuedResponseSchema.parse(
      w.ok(await authed(app, hr).post(`/invitations/${first.invitation.id}/reissue`, IV), 201).body,
    );
    expect(
      (
        await publicPost(app, '/activation/complete', {
          token: tokenFromLink(reissued.activationUrl),
          password: NEW_PASSWORD,
        })
      ).status,
    ).toBe(200);
  });

  it('4b. a new invitation for a linked pending account (expired or revoked one replaced): refused (re-review F1)', async () => {
    for (const path of ['expired', 'revoked'] as const) {
      const email = inviteeEmail(`b136${path}`);
      const first = invitationIssuedResponseSchema.parse(
        w.ok(
          await authed(app, owner).post('/invitations', {
            ...(await invitationBody(app, ['EMPLOYEE'], email)),
            reason: 'Synthetic',
          }),
          201,
        ).body,
      );
      const pendingUser = first.invitation.userId;
      const linked = await prisma.user.findFirst({ where: { personId: victim } });
      if (linked) w.ok(await l.unlinkCall(hr, victim, linked.id, 'Synthetic rotation'), 200);
      await l.link(hr, pendingUser, victim);
      if (path === 'revoked') {
        // Revoking issues no credential and stays an ordinary Administrator operation.
        w.ok(
          await authed(app, admin).post(`/invitations/${first.invitation.id}/revoke`, {
            reason: 'Synthetic',
          }),
          200,
        );
      }
      const before = await prisma.invitation.count({ where: { userId: pendingUser } });
      await refusedAsLinkedRecovery(
        await authed(app, admin).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        pendingUser,
        'invitation_create',
      );
      expect(await prisma.invitation.count({ where: { userId: pendingUser } })).toBe(before);
      expect(
        await prisma.invitation.count({ where: { userId: pendingUser, status: 'PENDING' } }),
      ).toBe(path === 'expired' ? 1 : 0);
      // The HR Officer may issue it; the person activates with the new link.
      const renewed = invitationIssuedResponseSchema.parse(
        w.ok(
          await authed(app, hr).post('/invitations', {
            ...(await invitationBody(app, ['EMPLOYEE'], email)),
            reason: 'Synthetic',
            ...IV,
          }),
          201,
        ).body,
      );
      expect(renewed.invitation.userId).toBe(pendingUser);
      expect(
        (
          await publicPost(app, '/activation/complete', {
            token: tokenFromLink(renewed.activationUrl),
            password: NEW_PASSWORD,
          })
        ).status,
      ).toBe(200);
    }
    await adminStillBlocked();
  });

  it('6. a reset or activation link issued before an authorized link stops working once linked', async () => {
    // An unlinked Employee account: the Administrator may reset it (Phase 1 rule, unchanged)…
    const unlinked = await createTestUser(app, { displayName: 'Synthetic unlinked employee' });
    await grantRole(app, unlinked.id, 'EMPLOYEE');
    const issued = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/password-resets', {
          userId: unlinked.id,
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    // …then an HR Officer links it to the victim. The Administrator's reset link is revoked.
    const linked = await prisma.user.findFirst({ where: { personId: victim } });
    if (linked) w.ok(await l.unlinkCall(hr, victim, linked.id, 'Synthetic rotation'), 200);
    await l.link(hr, unlinked.id, victim);
    const used = await publicPost(app, '/password-reset/complete', {
      token: tokenFromLink(issued.resetUrl),
      password: `${NEW_PASSWORD}-${FIXTURE_PASSWORD_SUFFIX}`,
    });
    expect(used.status).not.toBe(200);
    const linkedEvent = await prisma.auditEvent.findFirst({
      where: { action: 'workforce.account.linked', subjectId: victim },
      orderBy: { occurredAt: 'desc' },
    });
    expect(linkedEvent?.details).toMatchObject({ revokedResets: 1 });
    // The Administrator cannot sign in as the account and reaches nothing.
    const login = await request(httpServer(app))
      .post('/api/v1/auth/login')
      .send({ email: unlinked.email, password: `${NEW_PASSWORD}-${FIXTURE_PASSWORD_SUFFIX}` });
    expect(login.status).toBe(401);
    await adminStillBlocked();
  });

  it('7. Owner and HR Officer may recover a linked account; sessions end, the email is unchanged; audited without secrets', async () => {
    const employee = await linkedEmployee({ mfa: true });
    const session = await signIn(app, employee);
    const res = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, hr).post('/password-resets', {
          userId: employee.id,
          reason: 'Identity verified in person (synthetic)',
          ...IV,
        }),
        201,
      ).body,
    );
    expect(res.resetUrl).toBeDefined();
    const row = await prisma.user.findUniqueOrThrow({ where: { id: employee.id } });
    expect(row.credentialState).toBe('RESET_REQUIRED');
    expect(row.email).toBe(employee.email);
    // The existing session ended with the reset.
    const me = await request(httpServer(app)).get('/api/v1/auth/me').set('cookie', session.cookie);
    expect(me.status).toBe(401);
    // MFA reset by the Owner (the HR Officer who just reset the password may not: the existing
    // separation-of-duties rule still applies).
    w.problem(
      await authed(app, hr).post(`/users/${employee.id}/mfa/reset`, { reason: 'Synthetic', ...IV }),
      403,
      'FORBIDDEN',
    );
    w.ok(
      await authed(app, owner).post(`/users/${employee.id}/mfa/reset`, {
        reason: 'Synthetic',
        ...IV,
      }),
      200,
    );
    // Reactivation by the HR Officer.
    w.ok(
      await w.call(owner, 'post', `/users/${employee.id}/deactivate`, { reason: 'Synthetic' }),
      200,
    );
    const reactivated = reactivateUserResponseSchema.parse(
      w.ok(
        await authed(app, hr).post(`/users/${employee.id}/reactivate`, {
          reason: 'Synthetic',
          ...IV,
        }),
        200,
      ).body,
    );
    expect(reactivated.resetUrl).toBeDefined();
    // 10. Successful sensitive operations are audited without tokens or personal data.
    const events = await prisma.auditEvent.findMany({
      where: {
        subjectId: employee.id,
        action: {
          in: ['identity.password_reset.issued', 'identity.mfa.reset', 'identity.user.reactivated'],
        },
      },
    });
    expect(events.length).toBeGreaterThanOrEqual(3);
    for (const event of events) {
      const raw = JSON.stringify(event);
      expect(raw).not.toContain(tokenFromLink(reactivated.resetUrl));
      expect(raw).not.toContain(DOB);
      expect(raw).not.toMatch(/resetUrl|activationUrl|#token=/);
    }
  });

  it('8. after every attempt, the Administrator still reaches neither protected details nor restricted documents', async () => {
    await adminStillBlocked();
    // And no download of the victim's restricted document was ever recorded for them.
    expect(
      await prisma.auditEvent.count({
        where: { action: 'workforce.document.downloaded', actorUserId: admin.user.id },
      }),
    ).toBe(0);
  });
});
