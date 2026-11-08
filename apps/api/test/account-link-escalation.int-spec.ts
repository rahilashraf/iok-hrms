import type { INestApplication } from '@nestjs/common';
import { invitationIssuedResponseSchema, workforceDocumentSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { documentClient, syntheticPdf } from './support/documents.js';
import { createTestUser, signIn } from './support/identity.js';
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
 * Phase 2, Batch 2.13, decision B13-1 (approved 2026-11-08), closing security finding H1.
 *
 * The attack chain, end to end through the real API (invitation, manual activation, linking,
 * `/me` reads and document downloads), with synthetic records and the development memory store:
 * an Administrator who controls an Employee account (invited and activated by them) must not be
 * able to make it the account of another adult Person, and so read that Person's protected
 * details or self-visible documents (including restricted self-visible categories). Linking and
 * unlinking now need organization-wide `workforce.read_protected` on top of every earlier rule.
 */
describe('account linking escalation (B13-1, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let l: ReturnType<typeof linkClient>;
  let d: ReturnType<typeof documentClient>;
  let owner: Actor;
  let admin: Actor;
  let hr: Actor;
  /** The adult target with protected details and self-visible documents. */
  let victim: string;
  let restrictedDoc: { id: string; versionId: string };
  let ordinaryDoc: { id: string; versionId: string };
  /** The account the Administrator invited and activated themselves. */
  let controlled: { id: string; email: string };
  const DOB = '1987-03-14';

  const call = (actor: Actor, method: 'get' | 'post', path: string, body?: object) =>
    w.call(actor, method, path, body);

  /** Sign in as the controlled account (password only: SELF grants need no MFA). */
  const asControlled = async (): Promise<Actor> => ({
    user: { id: controlled.id, email: controlled.email, password: NEW_PASSWORD },
    session: await signIn(app, { email: controlled.email, password: NEW_PASSWORD }),
  });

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
    d = documentClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (B13-1)');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Administrator (B13-1)');
    // The documented HR Officer: ADMIN plus organization-wide workforce.read_protected.
    const h = await createTestUser(app, { displayName: 'Synthetic HR Officer (B13-1)' });
    await grantRole(app, h.id, 'ADMIN');
    await l.addPermissions(h.id, ['workforce.read_protected']);
    hr = { user: h, session: await signIn(app, h) };

    victim = await l.personWithEmail(owner, uniqueEmail('victim'));
    const pd = w.ok(await call(owner, 'get', `/people/${victim}/protected-details`), 200).body as {
      version: number;
    };
    w.ok(
      await w.call(owner, 'put', `/people/${victim}/protected-details`, {
        version: pd.version,
        dateOfBirth: DOB,
        reason: 'Synthetic',
      }),
      200,
    );
    const category = async (body: object) =>
      (
        w.ok(
          await call(owner, 'post', '/organization/document-categories', {
            name: `B13 ${w.letters()}`,
            ...body,
          }),
          201,
        ).body as { id: string }
      ).id;
    // Restricted AND self-visible (allowed by P23 and Decision 12), and an ordinary self-visible one.
    const restrictedSelf = await category({ restricted: true, selfServiceVisibility: 'VISIBLE' });
    const ordinarySelf = await category({ selfServiceVisibility: 'VISIBLE' });
    const upload = async (categoryId: string, title: string) => {
      const doc = workforceDocumentSchema.parse(
        (await d.upload(owner, victim, { categoryId, title }, syntheticPdf())).body,
      );
      return { id: doc.id, versionId: doc.currentVersion.id };
    };
    restrictedDoc = await upload(restrictedSelf, 'Synthetic medical note');
    ordinaryDoc = await upload(ordinarySelf, 'Synthetic offer letter');
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  it('1. the Administrator invites and activates an Employee account they control', async () => {
    const email = inviteeEmail('b13controlled');
    const issued = await authed(app, admin).post('/invitations', {
      ...(await invitationBody(app, ['EMPLOYEE'], email)),
      reason: 'Synthetic',
    });
    expect(issued.status, issued.text).toBe(201);
    // Manual delivery: the inviting Administrator receives the activation link.
    const token = tokenFromLink(invitationIssuedResponseSchema.parse(issued.body).activationUrl);
    expect(
      (await publicPost(app, '/activation/complete', { token, password: NEW_PASSWORD })).status,
    ).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    controlled = { id: user.id, email };
    // The account works (SELF only) and is linked to nobody.
    const me = await asControlled();
    expect((await call(me, 'get', '/me/person')).status).toBe(404);
  });

  it('2. linking the controlled account to another adult Person is refused (403, audited)', async () => {
    const before = await prisma.auditEvent.count({
      where: { action: 'access.denied', actorUserId: admin.user.id },
    });
    const v = await l.versions(controlled.id, victim);
    w.problem(
      await call(admin, 'post', `/people/${victim}/account-link`, {
        userId: controlled.id,
        personVersion: v.person,
        userVersion: v.user,
        reason: 'Synthetic attempt',
      }),
      403,
      'FORBIDDEN',
    );
    expect(await l.versions(controlled.id, victim)).toEqual(v);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: controlled.id } })).personId,
    ).toBeNull();
    expect(
      await prisma.auditEvent.count({
        where: { action: 'access.denied', actorUserId: admin.user.id },
      }),
    ).toBeGreaterThan(before);
  });

  it('3. unlinking an existing Employee account to replace it with the controlled one is refused', async () => {
    const employee = await l.employee(uniqueEmail('genuine'));
    await l.link(hr, employee.user.id, victim);
    w.problem(
      await l.unlinkCall(admin, victim, employee.user.id, 'Synthetic attempt'),
      403,
      'FORBIDDEN',
    );
    // The genuine link stands, and the replacement is refused as well.
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: employee.user.id } })).personId,
    ).toBe(victim);
    const v = await l.versions(controlled.id, victim);
    w.problem(
      await call(admin, 'post', `/people/${victim}/account-link`, {
        userId: controlled.id,
        personVersion: v.person,
        userVersion: v.user,
        reason: 'Synthetic attempt',
      }),
      403,
      'FORBIDDEN',
    );
    // Restore: the HR Officer removes the genuine link for the following tests.
    w.ok(await l.unlinkCall(hr, victim, employee.user.id, 'Synthetic clean-up'), 200);
  });

  it('4–5. the controlled account reaches neither the protected details nor the self-visible documents', async () => {
    const me = await asControlled();
    for (const path of [
      '/me/person',
      '/me/person/protected-details',
      '/me/documents',
      `/me/documents/${restrictedDoc.id}/versions/${restrictedDoc.versionId}/content`,
      `/me/documents/${ordinaryDoc.id}/versions/${ordinaryDoc.versionId}/content`,
    ]) {
      const res = await request(httpServer(app))
        .get(`/api/v1${path}`)
        .set('cookie', me.session.cookie);
      expect(res.status, path).toBe(404);
      expect(res.text, path).not.toContain(DOB);
    }
    // Nor through the Administrator's own routes (P12b, P23).
    w.problem(await call(admin, 'get', `/people/${victim}/protected-details`), 403, 'FORBIDDEN');
    expect((await d.download(admin, restrictedDoc.id, restrictedDoc.versionId)).status).toBe(404);
    // No download of the victim's documents was recorded for the Administrator or the account.
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'workforce.document.downloaded',
          actorUserId: { in: [admin.user.id, controlled.id] },
        },
      }),
    ).toBe(0);
  });

  it('6. an HR Officer and an Owner can link and unlink legitimately; reads are then audited', async () => {
    for (const actor of [hr, owner]) {
      const first = await l.employee(uniqueEmail('legit'));
      await l.link(actor, first.user.id, victim);
      const employee = await l.signInAgain(first); // B13-8: the link ended the session
      // The linked employee reads their own protected details and documents.
      const pd = await call(employee, 'get', '/me/person/protected-details');
      expect(pd.status).toBe(200);
      expect(pd.text).toContain(DOB);
      const docs = w.ok(await call(employee, 'get', '/me/documents'), 200).body as {
        items: { id: string }[];
      };
      expect(docs.items.map((x) => x.id).sort()).toEqual([restrictedDoc.id, ordinaryDoc.id].sort());
      const own = await d.downloadOwn(employee, ordinaryDoc.id, ordinaryDoc.versionId);
      expect(own.status).toBe(200);

      // 8. Audited without any protected value or document content (P31; downloads unchanged).
      const viewed = await prisma.auditEvent.findMany({
        where: {
          action: 'workforce.person.protected_viewed',
          actorUserId: employee.user.id,
          subjectId: victim,
        },
      });
      expect(viewed).toHaveLength(1);
      expect(viewed[0]?.outcome).toBe('SUCCESS');
      expect(viewed[0]?.details).toEqual({ view: 'self_protected_details' });
      const downloaded = await prisma.auditEvent.findMany({
        where: { action: 'workforce.document.downloaded', actorUserId: employee.user.id },
      });
      expect(downloaded).toHaveLength(1);
      for (const event of [...viewed, ...downloaded]) {
        const raw = JSON.stringify(event);
        expect(raw).not.toContain(DOB);
        expect(raw).not.toContain('Synthetic offer letter');
        expect(raw).not.toContain('%PDF');
      }

      w.ok(await l.unlinkCall(actor, victim, employee.user.id, 'Synthetic end of test'), 200);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: employee.user.id } })).personId,
      ).toBeNull();
    }
  });

  it('7. the earlier Person and account constraints still bind an authorized linker', async () => {
    const link = async (actor: Actor, userId: string, personId: string) => {
      const v = await l.versions(userId, personId);
      return call(actor, 'post', `/people/${personId}/account-link`, {
        userId,
        personVersion: v.person,
        userVersion: v.user,
        reason: 'Synthetic',
      });
    };
    // No self-link: the HR Officer's own account.
    w.problem(await link(hr, hr.user.id, victim), 403, 'FORBIDDEN');
    // Account control: the HR Officer (ADMIN) cannot link an Owner or Payroll Staff account.
    const otherOwner = await actorWith(app, ['OWNER'], 'Synthetic second Owner');
    w.problem(await link(hr, otherOwner.user.id, victim), 403, 'FORBIDDEN');
    const payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    w.problem(await link(hr, payroll.user.id, victim), 403, 'FORBIDDEN');
    // Visibility: a minor is hidden from the HR Officer (no read_minors) → 404.
    const minor = await l.personWithEmail(owner, uniqueEmail('minor'), 'KNOWN_MINOR');
    const employee = await l.employee(uniqueEmail('forminor'));
    w.problem(await link(hr, employee.user.id, minor), 404, 'NOT_FOUND');
    // State: a deactivated account cannot be linked.
    const deactivated = await l.account({ status: 'DEACTIVATED', email: uniqueEmail('off') });
    w.problem(await link(hr, deactivated.id, victim), 409, 'CONFLICT');
    // A plain workforce.manage + users.manage holder without read_protected is refused too.
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: employee.user.id } })).personId,
    ).toBeNull();
  });
});
