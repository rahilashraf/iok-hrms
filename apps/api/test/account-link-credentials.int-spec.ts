import type { INestApplication } from '@nestjs/common';
import {
  invitationIssuedResponseSchema,
  linkAccountResponseSchema,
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
 * Decision B13-8 (approved 2026-11-08): when an account becomes linked to a Person, credentials
 * and sessions from before the link must not open that Person's protected self-service
 * information.
 *
 * - Every session ends at the link.
 * - Pending reset links are revoked and activation links expired.
 * - A password that was not established through a trusted link (issued by someone holding
 *   organization-wide `workforce.read_protected`) stops working until the holder recovers the
 *   account through an Owner or HR Officer, after an identity check (B13-7).
 * - Unknown provenance is untrusted (fail closed); a database CHECK enforces the invariant.
 *
 * The attack chains run through the real API with synthetic data only.
 */
describe('credentials set before an account is linked (B13-8, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let l: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let hr: Actor;
  let restrictedCategory: string;
  const DOB = '1979-03-14';
  /** The password the Administrator chooses and keeps (assembled for secret scanners). */
  const ADMIN_KEPT = ['Kept', 'By', 'Administrator', '6271'].join('-');
  const IV = { identityVerification: { method: 'IN_PERSON' } } as const;

  const login = (email: string, password: string) =>
    request(httpServer(app)).post('/api/v1/auth/login').send({ email, password });
  const meWith = (cookie: string) =>
    request(httpServer(app)).get('/api/v1/auth/me').set('cookie', cookie);

  /** A Person with a date of birth and a restricted, self-visible document. */
  async function victimPerson(): Promise<{
    id: string;
    doc: { id: string; versionId: string };
  }> {
    const id = await l.personWithEmail(owner, uniqueEmail('b138victim'));
    const pd = w.ok(await w.call(owner, 'get', `/people/${id}/protected-details`), 200).body as {
      version: number;
    };
    w.ok(
      await w.call(owner, 'put', `/people/${id}/protected-details`, {
        version: pd.version,
        dateOfBirth: DOB,
        reason: 'Synthetic',
      }),
      200,
    );
    const doc = workforceDocumentSchema.parse(
      (
        await documentClient(app).upload(
          owner,
          id,
          { categoryId: restrictedCategory, title: 'Synthetic restricted record' },
          syntheticPdf(),
        )
      ).body,
    );
    return { id, doc: { id: doc.id, versionId: doc.currentVersion.id } };
  }

  /** Nothing of the victim is reachable to the Administrator, by any route. */
  async function adminBlocked(victim: { id: string; doc: { id: string; versionId: string } }) {
    w.problem(
      await w.call(admin, 'get', `/people/${victim.id}/protected-details`),
      403,
      'FORBIDDEN',
    );
    const dl = await documentClient(app).download(admin, victim.doc.id, victim.doc.versionId);
    expect(dl.status).toBe(404);
  }

  /** Linked by the HR Officer (after unlinking any earlier account of the Person). */
  async function hrLinks(userId: string, personId: string) {
    const current = await prisma.user.findFirst({ where: { personId } });
    if (current) w.ok(await l.unlinkCall(hr, personId, current.id, 'Synthetic rotation'), 200);
    const v = await l.versions(userId, personId);
    return linkAccountResponseSchema.parse(
      w.ok(
        await w.call(hr, 'post', `/people/${personId}/account-link`, {
          userId,
          personVersion: v.person,
          userVersion: v.user,
          reason: 'Identity confirmed in person (synthetic)',
        }),
        200,
      ).body,
    );
  }

  /** The Administrator invites an Employee and activates the account with their own password. */
  async function adminActivatedAccount(): Promise<TestUser> {
    const email = inviteeEmail('b138admin');
    const issued = invitationIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    w.ok(
      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(issued.activationUrl),
        password: ADMIN_KEPT,
      }),
      200,
    );
    return { id: issued.invitation.userId, email, password: ADMIN_KEPT };
  }

  const userRow = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });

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
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (B13-8)');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Administrator (B13-8)');
    const h = await createTestUser(app, { displayName: 'Synthetic HR Officer (B13-8)' });
    await grantRole(app, h.id, 'ADMIN');
    await l.addPermissions(h.id, ['workforce.read_protected']);
    hr = { user: h, session: await signIn(app, h) };
    restrictedCategory = (
      w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `B138 restricted ${w.letters()}`,
          restricted: true,
          selfServiceVisibility: 'VISIBLE',
        }),
        201,
      ).body as { id: string }
    ).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('1. Admin activates an unlinked account and keeps the password and a session; after an HR link neither works', async () => {
    const victim = await victimPerson();
    const account = await adminActivatedAccount();
    expect((await userRow(account.id)).credentialTrusted).toBe(false);
    // The Administrator signs in as the account before the link and keeps that session.
    const kept = await signIn(app, account);
    expect((await meWith(kept.cookie)).status).toBe(200);

    const linked = await hrLinks(account.id, victim.id);
    expect(linked.security.credentialResetRequired).toBe(true);
    expect(linked.security.signedOut).toBeGreaterThanOrEqual(1);
    // The kept session is gone, and the kept password no longer signs in.
    expect((await meWith(kept.cookie)).status).toBe(401);
    expect((await login(account.email, ADMIN_KEPT)).status).toBe(401);
    const row = await userRow(account.id);
    expect(row).toMatchObject({ personId: victim.id, credentialState: 'RESET_REQUIRED' });
    expect(row.email).toBe(account.email); // never changed
    // The Administrator reaches neither the protected details nor the restricted document.
    await adminBlocked(victim);
    expect(
      await prisma.auditEvent.count({
        where: {
          action: { in: ['workforce.person.protected_viewed', 'workforce.document.downloaded'] },
          actorUserId: { in: [account.id, admin.user.id] },
        },
      }),
    ).toBe(0);
    // Audited without secrets or personal values.
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.account.linked', subjectId: victim.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.details).toMatchObject({
      userId: account.id,
      signInBlocked: true,
      provenance: 'untrusted',
    });
    const raw = JSON.stringify(event);
    for (const secret of [ADMIN_KEPT, DOB, account.email]) expect(raw).not.toContain(secret);
  });

  it('2. Admin resets an unlinked account, completes the reset and keeps the password; after an HR link it does not work', async () => {
    const victim = await victimPerson();
    // An Employee whose password was trusted (for example, invited by the Owner).
    const employee = await createTestUser(app, { displayName: 'Synthetic employee (B13-8)' });
    await grantRole(app, employee.id, 'EMPLOYEE');
    // Unlinked: the Administrator may reset it (Phase 1 rule, unchanged)…
    const issued = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/password-resets', {
          userId: employee.id,
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    w.ok(
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(issued.resetUrl),
        password: ADMIN_KEPT,
      }),
      200,
    );
    // …but the new password came from an untrusted link.
    expect((await userRow(employee.id)).credentialTrusted).toBe(false);
    const kept = await signIn(app, { email: employee.email, password: ADMIN_KEPT });

    const linked = await hrLinks(employee.id, victim.id);
    expect(linked.security).toMatchObject({ credentialResetRequired: true });
    expect((await meWith(kept.cookie)).status).toBe(401);
    expect((await login(employee.email, ADMIN_KEPT)).status).toBe(401);
    await adminBlocked(victim);
    // B13-6: the Administrator cannot issue a fresh link for it either.
    w.problem(
      await authed(app, admin).post('/password-resets', { userId: employee.id, reason: 'R' }),
      403,
      'FORBIDDEN',
    );
  });

  it('3. the legitimate holder: sessions end at the link; a trusted password works after signing in again', async () => {
    const victim = await victimPerson();
    // The Owner invites; the employee activates (a trusted link).
    const email = inviteeEmail('b138legit');
    const issued = invitationIssuedResponseSchema.parse(
      w.ok(
        await authed(app, owner).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    w.ok(
      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(issued.activationUrl),
        password: NEW_PASSWORD,
      }),
      200,
    );
    const holder = { id: issued.invitation.userId, email, password: NEW_PASSWORD };
    expect((await userRow(holder.id)).credentialTrusted).toBe(true);
    const before = await signIn(app, holder);

    const linked = await hrLinks(holder.id, victim.id);
    expect(linked.security).toEqual({ signedOut: 1, credentialResetRequired: false });
    expect((await meWith(before.cookie)).status).toBe(401);
    const again = { user: holder, session: await signIn(app, holder) };
    const pd = await w.call(again, 'get', '/me/person/protected-details');
    expect(pd.status).toBe(200);
    expect(pd.text).toContain(DOB);
    const docs = w.ok(await w.call(again, 'get', '/me/documents'), 200).body as {
      items: { id: string }[];
    };
    expect(docs.items.map((x) => x.id)).toContain(victim.doc.id);

    // Changing one's own password keeps it trusted (only its holder could change it).
    const changed = ['Holder', 'Chosen', 'Lantern', '8840'].join('-');
    w.ok(
      await w.call(again, 'post', '/auth/password/change', {
        currentPassword: NEW_PASSWORD,
        newPassword: changed,
      }),
      200,
    );
    expect(await userRow(holder.id)).toMatchObject({
      credentialTrusted: true,
      credentialState: 'PASSWORD_SET',
    });
    expect((await login(email, changed)).status).toBe(200);
  });

  it('4. recovering a blocked account: Admin refused; HR without an identity check refused (no link); HR with one succeeds; the result is trusted', async () => {
    const victim = await victimPerson();
    const account = await adminActivatedAccount();
    await hrLinks(account.id, victim.id);
    const tokens = () => prisma.passwordResetToken.count({ where: { userId: account.id } });
    const before = await tokens();

    w.problem(
      await authed(app, admin).post('/password-resets', { userId: account.id, reason: 'R' }),
      403,
      'FORBIDDEN',
    );
    // B13-7: an operator-generated link is not proof of identity; the check comes first.
    const missing = await authed(app, hr).post('/password-resets', {
      userId: account.id,
      reason: 'Synthetic',
    });
    w.problem(missing, 400, 'VALIDATION_FAILED');
    expect(missing.text).toContain('identityVerification');
    expect(await tokens()).toBe(before);
    const refusal = await prisma.auditEvent.findFirstOrThrow({
      where: {
        action: 'access.escalation_blocked',
        actorUserId: hr.user.id,
        subjectId: account.id,
      },
      orderBy: { occurredAt: 'desc' },
    });
    expect(refusal.details).toMatchObject({
      reason: 'identity_verification_required',
      operation: 'password_reset',
    });

    const issued = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, hr).post('/password-resets', {
          userId: account.id,
          reason: 'Verified in person against the record (synthetic)',
          ...IV,
        }),
        201,
      ).body,
    );
    const resetEvent = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'identity.password_reset.issued', subjectId: account.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(resetEvent.details).toMatchObject({
      issuerTrusted: true,
      identityVerification: 'IN_PERSON',
    });
    expect(JSON.stringify(resetEvent)).not.toContain(tokenFromLink(issued.resetUrl));
    // The account holder (not the Administrator) chooses the new password.
    const holderPassword = ['Holder', 'Recovered', 'Meadow', '3317'].join('-');
    w.ok(
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(issued.resetUrl),
        password: holderPassword,
      }),
      200,
    );
    expect(await userRow(account.id)).toMatchObject({
      credentialTrusted: true,
      credentialState: 'PASSWORD_SET',
      email: account.email,
    });
    expect((await login(account.email, ADMIN_KEPT)).status).toBe(401);
    const holder = {
      user: account,
      session: await signIn(app, { ...account, password: holderPassword }),
    };
    w.ok(await w.call(holder, 'get', '/me/person/protected-details'), 200);
    await adminBlocked(victim);
  });

  it('5. a linked pending account: the old activation link is dead; HR reissues after an identity check; the activation is trusted', async () => {
    const victim = await victimPerson();
    const email = inviteeEmail('b138pending');
    const first = invitationIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    const linked = await hrLinks(first.invitation.userId, victim.id);
    expect(linked.security).toEqual({ signedOut: 0, credentialResetRequired: false });
    expect(
      (
        await publicPost(app, '/activation/complete', {
          token: tokenFromLink(first.activationUrl),
          password: ADMIN_KEPT,
        })
      ).status,
    ).not.toBe(200);
    w.problem(
      await authed(app, hr).post(`/invitations/${first.invitation.id}/reissue`),
      400,
      'VALIDATION_FAILED',
    );
    const reissued = invitationIssuedResponseSchema.parse(
      w.ok(await authed(app, hr).post(`/invitations/${first.invitation.id}/reissue`, IV), 201).body,
    );
    w.ok(
      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(reissued.activationUrl),
        password: NEW_PASSWORD,
      }),
      200,
    );
    expect(await userRow(first.invitation.userId)).toMatchObject({
      status: 'ACTIVE',
      credentialTrusted: true,
    });
    const holder = {
      user: { id: first.invitation.userId, email, password: NEW_PASSWORD },
      session: await signIn(app, { email, password: NEW_PASSWORD }),
    };
    w.ok(await w.call(holder, 'get', '/me/person'), 200);
  });

  it('6. defence in depth: an untrusted link that survived (data from before the rule) cannot be redeemed for a linked account', async () => {
    const victim = await victimPerson();
    // Reset link: issued by the Administrator while unlinked, then the account is linked at the
    // database level (as a pre-existing link would be), so the link was never revoked.
    const employee = await createTestUser(app, { displayName: 'Synthetic pre-rule link' });
    await grantRole(app, employee.id, 'EMPLOYEE');
    const issued = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/password-resets', {
          userId: employee.id,
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    const current = await prisma.user.findFirst({ where: { personId: victim.id } });
    if (current) w.ok(await l.unlinkCall(hr, victim.id, current.id, 'Synthetic rotation'), 200);
    await prisma.$executeRaw`UPDATE users SET person_id = ${victim.id}::uuid WHERE id = ${employee.id}::uuid`;
    const used = await publicPost(app, '/password-reset/complete', {
      token: tokenFromLink(issued.resetUrl),
      password: ADMIN_KEPT,
    });
    expect(used.status).not.toBe(200);
    expect((await userRow(employee.id)).credentialState).toBe('RESET_REQUIRED');
    expect((await login(employee.email, ADMIN_KEPT)).status).toBe(401);

    // Activation link: the same for an invited account.
    const victim2 = await victimPerson();
    const email = inviteeEmail('b138prerule');
    const inv = invitationIssuedResponseSchema.parse(
      w.ok(
        await authed(app, admin).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    await prisma.$executeRaw`UPDATE users SET person_id = ${victim2.id}::uuid WHERE id = ${inv.invitation.userId}::uuid`;
    const activated = await publicPost(app, '/activation/complete', {
      token: tokenFromLink(inv.activationUrl),
      password: ADMIN_KEPT,
    });
    expect(activated.status).not.toBe(200);
    expect(await userRow(inv.invitation.userId)).toMatchObject({ status: 'INVITED' });
    expect(
      await prisma.invitation.findUniqueOrThrow({ where: { id: inv.invitation.id } }),
    ).toMatchObject({ status: 'REVOKED', revocationReason: 'untrusted_link_for_linked_account' });
  });

  it('7. race: linking while the Administrator completes a reset never leaves the kept password usable', async () => {
    for (let i = 0; i < 4; i += 1) {
      const victim = await victimPerson();
      const employee = await createTestUser(app, { displayName: `Synthetic race ${i}` });
      await grantRole(app, employee.id, 'EMPLOYEE');
      const issued = passwordResetIssuedResponseSchema.parse(
        w.ok(
          await authed(app, admin).post('/password-resets', {
            userId: employee.id,
            reason: 'Synthetic',
          }),
          201,
        ).body,
      );
      const v = await l.versions(employee.id, victim.id);
      const [completed, linked] = await Promise.all([
        publicPost(app, '/password-reset/complete', {
          token: tokenFromLink(issued.resetUrl),
          password: ADMIN_KEPT,
        }),
        w.call(hr, 'post', `/people/${victim.id}/account-link`, {
          userId: employee.id,
          personVersion: v.person,
          userVersion: v.user,
          reason: 'Synthetic race',
        }),
      ]);
      // Either order may win; the link itself may lose the optimistic version race.
      expect([200, 400, 404, 410]).toContain(completed.status);
      const row = await userRow(employee.id);
      if (linked.status === 200) {
        expect(row.personId).toBe(victim.id);
        expect(row.credentialState).toBe('RESET_REQUIRED');
        expect((await login(employee.email, ADMIN_KEPT)).status).toBe(401);
      } else {
        expect(linked.status).toBe(409);
        expect(row.personId).toBeNull();
      }
    }
  });

  it('8. race: linking while the Administrator activates an invitation never leaves the kept password usable', async () => {
    for (let i = 0; i < 4; i += 1) {
      const victim = await victimPerson();
      const email = inviteeEmail(`b138race${i}`);
      const inv = invitationIssuedResponseSchema.parse(
        w.ok(
          await authed(app, admin).post('/invitations', {
            ...(await invitationBody(app, ['EMPLOYEE'], email)),
            reason: 'Synthetic',
          }),
          201,
        ).body,
      );
      const userId = inv.invitation.userId;
      const v = await l.versions(userId, victim.id);
      const [, linked] = await Promise.all([
        publicPost(app, '/activation/complete', {
          token: tokenFromLink(inv.activationUrl),
          password: ADMIN_KEPT,
        }),
        w.call(hr, 'post', `/people/${victim.id}/account-link`, {
          userId,
          personVersion: v.person,
          userVersion: v.user,
          reason: 'Synthetic race',
        }),
      ]);
      const row = await userRow(userId);
      if (linked.status === 200) {
        expect(row.personId).toBe(victim.id);
        expect(row.credentialState).not.toBe('PASSWORD_SET');
        expect((await login(email, ADMIN_KEPT)).status).toBe(401);
      } else {
        expect(linked.status).toBe(409);
      }
    }
  });

  it('9. deactivation and reactivation of a linked account: Admin may deactivate, only HR (with an identity check) reactivates; the result is trusted', async () => {
    const victim = await victimPerson();
    const account = await adminActivatedAccount();
    await hrLinks(account.id, victim.id);
    w.ok(
      await w.call(admin, 'post', `/users/${account.id}/deactivate`, { reason: 'Synthetic' }),
      200,
    );
    w.problem(
      await authed(app, admin).post(`/users/${account.id}/reactivate`, { reason: 'R' }),
      403,
      'FORBIDDEN',
    );
    w.problem(
      await authed(app, hr).post(`/users/${account.id}/reactivate`, { reason: 'R' }),
      400,
      'VALIDATION_FAILED',
    );
    const reactivated = reactivateUserResponseSchema.parse(
      w.ok(
        await authed(app, hr).post(`/users/${account.id}/reactivate`, {
          reason: 'Verified on a video call with photo ID (synthetic)',
          identityVerification: { method: 'VIDEO_WITH_PHOTO_ID' },
        }),
        200,
      ).body,
    );
    const holderPassword = ['Holder', 'Returned', 'Harbour', '2209'].join('-');
    w.ok(
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(reactivated.resetUrl),
        password: holderPassword,
      }),
      200,
    );
    expect(await userRow(account.id)).toMatchObject({
      status: 'ACTIVE',
      credentialTrusted: true,
    });
    expect((await login(account.email, ADMIN_KEPT)).status).toBe(401);
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'identity.user.reactivated', subjectId: account.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.details).toMatchObject({ identityVerification: 'VIDEO_WITH_PHOTO_ID' });
  });

  it('10. an unlinked account is unaffected: an Administrator-set password keeps working until a link', async () => {
    const account = await adminActivatedAccount();
    expect((await login(account.email, ADMIN_KEPT)).status).toBe(200);
    expect((await userRow(account.id)).personId).toBeNull();
  });

  it('11. an authenticator enrolled under an untrusted password is revoked at link; the holder re-enrols after recovery', async () => {
    const victim = await victimPerson();
    const account = await adminActivatedAccount();
    // An organization role makes MFA required: the Administrator's sign-in enrols their own
    // authenticator on the account.
    await l.addPermissions(account.id, ['workforce.read']);
    await signIn(app, account);
    const activeFactors = () =>
      prisma.totpCredential.count({ where: { userId: account.id, status: 'ACTIVE' } });
    expect(await activeFactors()).toBe(1);

    const linked = await hrLinks(account.id, victim.id);
    expect(linked.security.credentialResetRequired).toBe(true);
    expect(await activeFactors()).toBe(0);
    expect(
      await prisma.recoveryCode.count({
        where: { userId: account.id, usedAt: null, revokedAt: null },
      }),
    ).toBe(0);
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.account.linked', subjectId: victim.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.details).toMatchObject({ signInBlocked: true, mfaFactorsRevoked: 1 });

    // Separation of duties: removing the factors by linking counts as an MFA reset, so the HR
    // Officer who linked cannot also issue the password reset; another authorized person does.
    const own = await authed(app, hr).post('/password-resets', {
      userId: account.id,
      reason: 'Verified in person (synthetic)',
      ...IV,
    });
    w.problem(own, 403, 'FORBIDDEN');
    expect(
      (
        await prisma.auditEvent.findFirstOrThrow({
          where: {
            action: 'access.escalation_blocked',
            actorUserId: hr.user.id,
            subjectId: account.id,
          },
          orderBy: { occurredAt: 'desc' },
        })
      ).details,
    ).toMatchObject({ reason: 'separation_of_duties', operation: 'password_reset' });
    const issued = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, owner).post('/password-resets', {
          userId: account.id,
          reason: 'Verified in person (synthetic)',
          ...IV,
        }),
        201,
      ).body,
    );
    const holderPassword = ['Holder', 'Enrols', 'Again', '5512'].join('-');
    w.ok(
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(issued.resetUrl),
        password: holderPassword,
      }),
      200,
    );
    // The holder enrols a new authenticator at sign-in and gets in; the old one is gone.
    const holder = await signIn(app, { email: account.email, password: holderPassword });
    expect(holder.body.mfa).toEqual({ required: true, enrolled: true, verified: true });
    expect(await activeFactors()).toBe(1);
  });

  it('12. trust is re-checked when a link is redeemed: an issuer who lost protected authority yields an untrusted password', async () => {
    const hr2User = await createTestUser(app, { displayName: 'Synthetic HR Officer 2 (B13-8)' });
    await grantRole(app, hr2User.id, 'ADMIN');
    const protectedGrant = await l.addPermissions(hr2User.id, ['workforce.read_protected']);
    const hr2 = { user: hr2User, session: await signIn(app, hr2User) };
    // A reset link and an invitation, both issued while HR 2 holds the authority…
    const employee = await createTestUser(app, { displayName: 'Synthetic employee (recheck)' });
    await grantRole(app, employee.id, 'EMPLOYEE');
    const reset = passwordResetIssuedResponseSchema.parse(
      w.ok(
        await authed(app, hr2).post('/password-resets', { userId: employee.id, reason: 'R' }),
        201,
      ).body,
    );
    const email = inviteeEmail('b138recheck');
    const inv = invitationIssuedResponseSchema.parse(
      w.ok(
        await authed(app, hr2).post('/invitations', {
          ...(await invitationBody(app, ['EMPLOYEE'], email)),
          reason: 'Synthetic',
        }),
        201,
      ).body,
    );
    expect(
      (await prisma.passwordResetToken.findFirstOrThrow({ where: { id: reset.reset.id } }))
        .issuerTrusted,
    ).toBe(true);
    // …then HR 2 loses workforce.read_protected before either is redeemed.
    await prisma.userRoleGrant.update({
      where: { id: protectedGrant },
      data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
    });
    w.ok(
      await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(reset.resetUrl),
        password: NEW_PASSWORD,
      }),
      200,
    );
    w.ok(
      await publicPost(app, '/activation/complete', {
        token: tokenFromLink(inv.activationUrl),
        password: NEW_PASSWORD,
      }),
      200,
    );
    expect((await userRow(employee.id)).credentialTrusted).toBe(false);
    expect((await userRow(inv.invitation.userId)).credentialTrusted).toBe(false);

    // For a linked account the same situation refuses the redemption: an issuer who lost the
    // authority, or was deactivated, cannot hand over a usable password.
    for (const loss of ['authority', 'deactivated'] as const) {
      const issuerUser = await createTestUser(app, { displayName: `Synthetic HR (${loss})` });
      await grantRole(app, issuerUser.id, 'ADMIN');
      const grant = await l.addPermissions(issuerUser.id, ['workforce.read_protected']);
      const issuer = { user: issuerUser, session: await signIn(app, issuerUser) };
      const victim = await victimPerson();
      const holder = await createTestUser(app, { displayName: `Synthetic holder (${loss})` });
      await grantRole(app, holder.id, 'EMPLOYEE');
      await hrLinks(holder.id, victim.id);
      const linkedReset = passwordResetIssuedResponseSchema.parse(
        w.ok(
          await authed(app, issuer).post('/password-resets', {
            userId: holder.id,
            reason: 'Verified in person (synthetic)',
            ...IV,
          }),
          201,
        ).body,
      );
      if (loss === 'authority') {
        await prisma.userRoleGrant.update({
          where: { id: grant },
          data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
        });
      } else {
        await prisma.user.update({ where: { id: issuerUser.id }, data: { status: 'DEACTIVATED' } });
      }
      const redeemed = await publicPost(app, '/password-reset/complete', {
        token: tokenFromLink(linkedReset.resetUrl),
        password: NEW_PASSWORD,
      });
      expect(redeemed.status, loss).not.toBe(200);
      expect(await userRow(holder.id)).toMatchObject({ credentialState: 'RESET_REQUIRED' });
    }
  });

  it('13. an untrusted account awaiting a reset loses its authenticator at link too', async () => {
    const victim = await victimPerson();
    const account = await adminActivatedAccount();
    await l.addPermissions(account.id, ['workforce.read']);
    await signIn(app, account); // enrols the Administrator's authenticator
    // The Administrator also issues a reset (RESET_REQUIRED, an untrusted pending link).
    w.ok(
      await authed(app, admin).post('/password-resets', { userId: account.id, reason: 'R' }),
      201,
    );
    expect((await userRow(account.id)).credentialState).toBe('RESET_REQUIRED');
    const linked = await hrLinks(account.id, victim.id);
    expect(linked.security.credentialResetRequired).toBe(false); // already unusable
    expect(
      await prisma.totpCredential.count({ where: { userId: account.id, status: 'ACTIVE' } }),
    ).toBe(0);
    expect(
      await prisma.passwordResetToken.count({ where: { userId: account.id, status: 'PENDING' } }),
    ).toBe(0);
    const event = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'workforce.account.linked', subjectId: victim.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(event.details).toMatchObject({ mfaFactorsRevoked: 1, revokedResets: 1 });
  });
});
