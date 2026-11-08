import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  accountLinkSuggestionsResponseSchema,
  myAssignmentsResponseSchema,
  personDetailSchema,
  personLifecycleResponseSchema,
  personListResponseSchema,
  protectedDetailsSchema,
  unlinkAccountResponseSchema,
  userDetailSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient, uniqueEmail } from './support/link.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.5: explicit account linking (acceptance A8), suggestions and their privacy,
 * SELF access to one's own Person, and the account-control safeguards. Real API and
 * PostgreSQL; synthetic data only.
 */
describe('account linking (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let l: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let safeguarding: Actor;
  let hr: Actor;
  let reader: Actor;
  let program: string;
  let position: string;
  const today = torontoToday();
  const past = addDays(today, -30);

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    l = linkClient(app, w);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    // Recommended custom roles on top of ADMIN (not seeded): safeguarding sees minors; HR
    // sees protected details (and so personal-email suggestions).
    const sg = await createTestUser(app, { displayName: 'Synthetic Safeguarding Officer' });
    await grantRole(app, sg.id, 'ADMIN');
    await l.addPermissions(sg.id, ['workforce.read_minors', 'workforce.read_protected']);
    safeguarding = { user: sg, session: await signIn(app, sg) };
    const h = await createTestUser(app, { displayName: 'Synthetic HR Officer' });
    await grantRole(app, h.id, 'ADMIN');
    await l.addPermissions(h.id, ['workforce.read_protected']);
    hr = { user: h, session: await signIn(app, h) };
    reader = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Reader');
    program = await w.program(owner);
    position = await w.position(owner);
  });

  afterAll(async () => {
    await app.close();
  });

  const audits = (action: string, subjectId: string) =>
    prisma.auditEvent.findMany({ where: { action, subjectId }, orderBy: { occurredAt: 'asc' } });

  const personIdOf = async (userId: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).personId;

  // -------------------------------------------------------------------------
  describe('A8: explicit linking and unlinking', () => {
    it('links an Employee to a Person via an exact suggestion; SELF works after signing in again (B13-8)', async () => {
      const email = uniqueEmail('teacher');
      const employee = await l.employee(email);
      // The Person's work email differs only in case: an exact normalized match.
      const person = await l.personWithEmail(owner, email.toUpperCase());
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const a = await w.assignment(admin, e.id, {
        positionId: position,
        programId: program,
        startDate: past,
      });
      // Before: nothing linked, nothing visible to the Employee.
      for (const path of ['/me/person', '/me/person/protected-details', '/me/assignments']) {
        w.problem(await w.call(employee, 'get', path), 404, 'NOT_FOUND');
      }
      const suggested = accountLinkSuggestionsResponseSchema.parse(
        w.ok(await w.call(admin, 'get', `/people/${person}/account-link/suggestions`), 200).body,
      );
      expect(suggested.items).toEqual([
        {
          userId: employee.user.id,
          displayName: 'Synthetic Employee',
          email,
          status: 'ACTIVE',
          matchedOn: 'work_email',
        },
      ]);
      // A suggestion links nothing.
      expect(await personIdOf(employee.user.id)).toBeNull();

      const before = await l.versions(employee.user.id, person);
      const grantsBefore = await prisma.userRoleGrant.findMany({
        where: { userId: employee.user.id },
        orderBy: { id: 'asc' },
      });
      const sessionsBefore = await prisma.session.count({
        where: { userId: employee.user.id, revokedAt: null },
      });
      expect(sessionsBefore).toBeGreaterThan(0);
      const linked = await l.link(hr, employee.user.id, person);
      // B13-8: every session ends at the link; a trusted password keeps working.
      expect(linked.security).toEqual({
        signedOut: sessionsBefore,
        credentialResetRequired: false,
      });
      expect(linked.user).toMatchObject({
        id: employee.user.id,
        personId: person,
        version: before.user + 1,
      });
      expect(linked.person).toMatchObject({ id: person, version: before.person + 1 });
      expect(await prisma.user.count({ where: { personId: person } })).toBe(1);
      // Nothing else changed: roles, engagements, assignments. Sessions ended (B13-8).
      expect(
        await prisma.userRoleGrant.findMany({
          where: { userId: employee.user.id },
          orderBy: { id: 'asc' },
        }),
      ).toEqual(grantsBefore);
      expect(
        await prisma.session.count({ where: { userId: employee.user.id, revokedAt: null } }),
      ).toBe(0);
      expect(
        await prisma.session.count({
          where: { userId: employee.user.id, revokedReason: 'ACCOUNT_LINKED' },
        }),
      ).toBe(sessionsBefore);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: employee.user.id } })).credentialState,
      ).toBe('PASSWORD_SET');
      expect((await prisma.engagement.findUniqueOrThrow({ where: { id: e.id } })).version).toBe(1);
      expect((await prisma.assignment.findUniqueOrThrow({ where: { id: a.id } })).version).toBe(1);
      const [event] = await audits('workforce.account.linked', person);
      expect(event).toMatchObject({ actorUserId: hr.user.id, outcome: 'SUCCESS' });
      expect(event?.details).toMatchObject({
        userId: employee.user.id,
        personId: person,
        signedOut: sessionsBefore,
        signInBlocked: false,
      });
      expect(JSON.stringify(event)).not.toContain(email);

      // The old session no longer works; after signing in again, SELF access works.
      w.problem(await w.call(employee, 'get', '/me/person'), 401, 'UNAUTHENTICATED');
      const again = await l.signInAgain(employee);
      const me = personDetailSchema.parse(w.ok(await w.call(again, 'get', '/me/person'), 200).body);
      expect(me.id).toBe(person);
      expect(me.ageCategory).toBeUndefined();
      expect(me.account).toEqual({ hasAccount: true }); // no users.read: no account detail
      expect(me.engagements[0]?.assignments.map((x) => x.id)).toEqual([a.id]);
      const mine = myAssignmentsResponseSchema.parse(
        w.ok(await w.call(again, 'get', '/me/assignments'), 200).body,
      );
      expect(mine.items.map((x) => x.id)).toEqual([a.id]);
      expect(mine.items[0]?.engagement).toMatchObject({ id: e.id, kind: 'EMPLOYMENT' });
      expect(JSON.stringify(mine)).not.toMatch(/rate|pay|compensation|wage/i);
      const own = protectedDetailsSchema.parse(
        w.ok(await w.call(again, 'get', '/me/person/protected-details'), 200).body,
      );
      expect(own.personId).toBe(person);
      // B13-1 (approved 2026-11-08, P31): reading one's own protected details is audited, once
      // per successful read, naming the Person only (no protected value in the event).
      const viewed = await audits('workforce.person.protected_viewed', person);
      expect(viewed).toHaveLength(1);
      expect(viewed[0]).toMatchObject({ actorUserId: employee.user.id, outcome: 'SUCCESS' });
      expect(viewed[0]?.details).toEqual({ view: 'self_protected_details' });

      // The Person profile and the account detail show the link to permitted readers only.
      expect((await l.detail(admin, person)).account).toEqual({
        hasAccount: true,
        user: { id: employee.user.id, displayName: 'Synthetic Employee', status: 'ACTIVE' },
      });
      expect((await l.detail(reader, person)).account).toEqual({ hasAccount: true });
      const userDetail = userDetailSchema.parse(
        w.ok(await w.call(admin, 'get', `/users/${employee.user.id}`), 200).body,
      );
      expect(userDetail.person).toEqual({ id: person, displayName: me.displayName });
      // The directory reports hasAccount and filters on it.
      const withAccount = personListResponseSchema.parse(
        w.ok(await w.call(admin, 'get', '/people?hasAccount=true&pageSize=100'), 200).body,
      );
      expect(withAccount.items.find((p) => p.id === person)?.hasAccount).toBe(true);
      expect(withAccount.items.every((p) => p.hasAccount)).toBe(true);
      const without = personListResponseSchema.parse(
        w.ok(await w.call(admin, 'get', '/people?hasAccount=false&pageSize=100'), 200).body,
      );
      expect(without.items.some((p) => p.id === person)).toBe(false);
      expect(JSON.stringify(withAccount)).not.toContain(employee.user.id);
    });

    it('unlinks: identity grants revoked, everything else kept, SELF access ends', async () => {
      const first = await l.employee();
      const person = await l.personWithEmail(owner, uniqueEmail('unlink'));
      await l.link(hr, first.user.id, person);
      const employee = await l.signInAgain(first); // B13-8: the link ended the session
      w.ok(await w.call(employee, 'get', '/me/person'), 200);
      // An identity-dependent grant (inert until Batch 2.8). Being non-SELF, it makes MFA
      // required for this account while it exists (Phase 1 rule), so it is added afterwards.
      const anchored = await l.assignedPeopleGrant(employee.user.id, person);
      const employeeGrant = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: employee.user.id, revokedAt: null, scopeType: 'SELF' },
      });
      const before = await l.versions(employee.user.id, person);
      const res = unlinkAccountResponseSchema.parse(
        w.ok(await l.unlinkCall(hr, person, employee.user.id, 'Linked in error'), 200).body,
      );
      expect(res.revokedGrantCount).toBe(1);
      expect(res.user).toMatchObject({
        status: 'ACTIVE',
        personId: null,
        version: before.user + 1,
      });
      expect(res.person).toMatchObject({ status: 'ACTIVE', version: before.person + 1 });
      expect(
        await prisma.userRoleGrant.findUniqueOrThrow({ where: { id: anchored } }),
      ).toMatchObject({ revocationReason: 'ACCOUNT_UNLINKED', revokedById: hr.user.id });
      expect(
        (await prisma.userRoleGrant.findUniqueOrThrow({ where: { id: employeeGrant.id } }))
          .revokedAt,
      ).toBeNull();
      expect(await audits('workforce.account.unlinked', person)).toHaveLength(1);
      expect(await audits('access.grant.revoked', employee.user.id)).toHaveLength(1);
      expect(await audits('workforce.account.linked', person)).toHaveLength(1); // kept
      // The account still works (same session); its own Person is gone on the next request.
      w.ok(await w.call(employee, 'get', '/auth/me'), 200);
      for (const path of ['/me/person', '/me/person/protected-details', '/me/assignments']) {
        w.problem(await w.call(employee, 'get', path), 404, 'NOT_FOUND');
      }
      // Unlinking again: nothing is linked.
      w.problem(await l.unlinkCall(hr, person, employee.user.id), 409, 'CONFLICT');
      // History: a tier-1 link-state revision, no account identifiers.
      const history = await w.call(owner, 'get', `/people/${person}/history`);
      expect(history.text).toContain('account_unlinked');
      expect(history.text).not.toContain(employee.user.id);
    });

    it('an unlinked account keeps working as a Phase 1 account', async () => {
      const unlinked = await l.employee();
      w.ok(await w.call(unlinked, 'get', '/auth/me'), 200);
      w.ok(await w.call(unlinked, 'get', '/access/me'), 200);
      w.problem(await w.call(unlinked, 'get', '/me/person'), 404, 'NOT_FOUND');
      expect(await personIdOf(unlinked.user.id)).toBeNull();
      // Admin detail of an unlinked account: person null.
      expect(
        userDetailSchema.parse(
          w.ok(await w.call(admin, 'get', `/users/${unlinked.user.id}`), 200).body,
        ).person,
      ).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  describe('link refusals', () => {
    async function refused(
      actor: Actor,
      personId: string,
      body: Record<string, unknown>,
      status: number,
      code: string,
    ) {
      const userId = typeof body.userId === 'string' ? body.userId : null;
      const before = userId ? await l.versions(userId, personId).catch(() => null) : null;
      const res = await w.call(actor, 'post', `/people/${personId}/account-link`, body);
      w.problem(res, status, code);
      if (userId && before) {
        // No partial change on either side.
        expect(await l.versions(userId, personId)).toEqual(before);
        expect(await personIdOf(userId)).toBe(
          (await prisma.user.findUnique({ where: { id: userId } }))?.personId ?? null,
        );
      }
      return res;
    }
    const bodyFor = async (userId: string, personId: string, reason = 'Synthetic reason') => {
      const v = await l.versions(userId, personId);
      return { userId, personVersion: v.person, userVersion: v.user, reason };
    };

    it('nobody links their own account or their own Person (audited)', async () => {
      const own = await l.personWithEmail(owner, uniqueEmail('self'));
      await refused(hr, own, await bodyFor(hr.user.id, own), 403, 'FORBIDDEN');
      // The actor's own linked Person cannot be linked to anyone else either.
      const adminPerson = await l.personWithEmail(owner, uniqueEmail('adminself'));
      await l.link(owner, hr.user.id, adminPerson);
      hr = await l.signInAgain(hr); // B13-8: linking ended the HR Officer's sessions
      const other = await l.account();
      await refused(hr, adminPerson, await bodyFor(other.id, adminPerson), 403, 'FORBIDDEN');
      const blocked = await prisma.auditEvent.findMany({
        where: { action: 'access.escalation_blocked', actorUserId: hr.user.id },
      });
      expect(
        blocked.filter(
          (b) => (b.details as { reason?: string } | null)?.reason === 'own_account_link',
        ).length,
      ).toBeGreaterThanOrEqual(2);
      // And the Owner cannot link themselves.
      const ownerPerson = await l.personWithEmail(owner, uniqueEmail('ownerself'));
      await refused(
        owner,
        ownerPerson,
        await bodyFor(owner.user.id, ownerPerson),
        403,
        'FORBIDDEN',
      );
      // Clean up the admin's own link (by the Owner) so later tests start unlinked.
      w.ok(await l.unlinkCall(owner, adminPerson, hr.user.id), 200);
    });

    it('account control: an Admin cannot link an Owner or Payroll Staff account', async () => {
      const p1 = await l.personWithEmail(owner, uniqueEmail('owner2'));
      const otherOwner = await createTestUser(app, { displayName: 'Synthetic Owner 2' });
      await grantRole(app, otherOwner.id, 'OWNER');
      await refused(hr, p1, await bodyFor(otherOwner.id, p1), 403, 'FORBIDDEN');
      const p2 = await l.personWithEmail(owner, uniqueEmail('payroll'));
      const payrollAccount = await createTestUser(app, { displayName: 'Synthetic Payroll 2' });
      await grantRole(app, payrollAccount.id, 'PAYROLL_STAFF');
      await refused(hr, p2, await bodyFor(payrollAccount.id, p2), 403, 'FORBIDDEN');
      // The Owner controls both.
      await l.link(owner, otherOwner.id, p1);
      await l.link(owner, payrollAccount.id, p2);
    });

    it('refuses deactivated accounts and inactive or merged Persons; INVITED is eligible', async () => {
      const deactivated = await l.account({ status: 'DEACTIVATED' });
      const p1 = await l.personWithEmail(owner, uniqueEmail('deact'));
      await refused(hr, p1, await bodyFor(deactivated.id, p1), 409, 'CONFLICT');

      const inactive = await l.personWithEmail(owner, uniqueEmail('inactive'));
      w.ok(
        await w.call(admin, 'post', `/people/${inactive}/deactivate`, {
          version: 1,
          reason: 'Left (synthetic)',
        }),
        200,
      );
      const acct = await l.account();
      await refused(hr, inactive, await bodyFor(acct.id, inactive), 409, 'CONFLICT');

      const merged = await l.personWithEmail(owner, uniqueEmail('merged'));
      const target = await l.personWithEmail(owner, uniqueEmail('target'));
      await prisma.$executeRaw`UPDATE persons SET status = 'MERGED', merged_into_person_id = ${target}::uuid,
        merged_at = now(), version = version + 1 WHERE id = ${merged}::uuid`;
      await refused(hr, merged, await bodyFor(acct.id, merged), 409, 'CONFLICT');

      const invited = await l.account({ status: 'INVITED' });
      const p3 = await l.personWithEmail(owner, uniqueEmail('invited'));
      const res = await l.link(hr, invited.id, p3);
      expect(res.user.status).toBe('INVITED'); // never silently activated
    });

    it('hidden minors and unknown-age Persons are 404 to an Admin; safeguarding may link them', async () => {
      const minor = await l.personWithEmail(owner, uniqueEmail('minor'), 'KNOWN_MINOR');
      const unknown = await l.personWithEmail(owner, uniqueEmail('unknown'), 'UNKNOWN');
      const acct = await l.account();
      const missing = randomUUID();
      const bodies: string[] = [];
      for (const id of [minor, unknown, missing]) {
        const res = await w.call(hr, 'post', `/people/${id}/account-link`, {
          userId: acct.id,
          personVersion: 1,
          userVersion: 1,
          reason: 'x',
        });
        const body = w.problem(res, 404, 'NOT_FOUND');
        bodies.push(`${body.title}|${body.detail ?? ''}`);
      }
      expect(new Set(bodies).size).toBe(1);
      expect(await personIdOf(acct.id)).toBeNull();
      await l.link(safeguarding, acct.id, minor);
    });

    it('refuses double links, stale versions, bad input, missing permission, ended sessions and MFA', async () => {
      const a1 = await l.account();
      const a2 = await l.account();
      const p1 = await l.personWithEmail(owner, uniqueEmail('dbl1'));
      const p2 = await l.personWithEmail(owner, uniqueEmail('dbl2'));
      await l.link(hr, a1.id, p1);
      await refused(hr, p1, await bodyFor(a1.id, p1), 409, 'CONFLICT'); // same link
      await refused(hr, p2, await bodyFor(a1.id, p2), 409, 'CONFLICT'); // user linked
      await refused(hr, p1, await bodyFor(a2.id, p1), 409, 'CONFLICT'); // person linked
      const fresh = await bodyFor(a2.id, p2);
      await refused(hr, p2, { ...fresh, userVersion: fresh.userVersion + 1 }, 409, 'CONFLICT');
      await refused(hr, p2, { ...fresh, personVersion: fresh.personVersion + 1 }, 409, 'CONFLICT');
      // B13-1: an ordinary Administrator (no organization-wide workforce.read_protected) is refused.
      await refused(admin, p2, fresh, 403, 'FORBIDDEN');
      const { reason: _r, ...noReason } = fresh;
      await refused(hr, p2, noReason, 400, 'VALIDATION_FAILED');
      await refused(hr, p2, { ...fresh, reason: '  ' }, 400, 'VALIDATION_FAILED');
      await refused(hr, p2, { ...fresh, userId: 'not-a-uuid' }, 400, 'VALIDATION_FAILED');
      w.problem(
        await w.call(hr, 'post', '/people/not-a-uuid/account-link', fresh),
        400,
        'VALIDATION_FAILED',
      );
      await refused(payroll, p2, fresh, 403, 'FORBIDDEN');
      await refused(reader, p2, fresh, 403, 'FORBIDDEN');
      const manageOnly = await actorWithPermissions(app, ['workforce.read', 'workforce.manage']);
      await refused(manageOnly, p2, fresh, 403, 'FORBIDDEN');
      // A revoked session, and a session that has not completed MFA.
      const revokedAdmin = await actorWith(app, ['ADMIN']);
      await prisma.session.updateMany({
        where: { userId: revokedAdmin.user.id },
        data: { revokedAt: new Date(), revokedReason: 'ADMIN_REVOKED' },
      });
      await refused(revokedAdmin, p2, fresh, 401, 'UNAUTHENTICATED');
      const noMfa = await actorWith(app, ['ADMIN']);
      await prisma.session.updateMany({
        where: { userId: noMfa.user.id },
        data: { mfaVerifiedAt: null },
      });
      await refused(noMfa, p2, fresh, 403, 'MFA_REQUIRED');
      expect(await personIdOf(a2.id)).toBeNull();
      await l.link(hr, a2.id, p2);
    });
  });

  // -------------------------------------------------------------------------
  describe('unlink refusals', () => {
    it('no self-unlink, account control applies, stale versions and hidden Persons refused', async () => {
      // Self: the Admin's own link (made by the Owner).
      const adminPerson = await l.personWithEmail(owner, uniqueEmail('selfunlink'));
      await l.link(owner, hr.user.id, adminPerson);
      hr = await l.signInAgain(hr); // B13-8: linking ended the HR Officer's sessions
      w.problem(await l.unlinkCall(hr, adminPerson, hr.user.id), 403, 'FORBIDDEN');
      expect(await personIdOf(hr.user.id)).toBe(adminPerson);
      w.ok(await l.unlinkCall(owner, adminPerson, hr.user.id), 200);
      // Account control: an Admin cannot unlink an Owner's account.
      const otherOwner = await createTestUser(app, { displayName: 'Synthetic Owner 3' });
      await grantRole(app, otherOwner.id, 'OWNER');
      const ownerPerson = await l.personWithEmail(owner, uniqueEmail('ownerlink'));
      await l.link(owner, otherOwner.id, ownerPerson);
      w.problem(await l.unlinkCall(hr, ownerPerson, otherOwner.id), 403, 'FORBIDDEN');
      expect(await personIdOf(otherOwner.id)).toBe(ownerPerson);
      // Stale versions.
      const acct = await l.account();
      const person = await l.personWithEmail(owner, uniqueEmail('stale'));
      await l.link(hr, acct.id, person);
      const v = await l.versions(acct.id, person);
      for (const body of [
        { personVersion: v.person, userVersion: v.user - 1, reason: 'x' },
        { personVersion: v.person - 1, userVersion: v.user, reason: 'x' },
      ]) {
        w.problem(
          await w.call(hr, 'post', `/people/${person}/account-link/remove`, body),
          409,
          'CONFLICT',
        );
      }
      expect(await l.versions(acct.id, person)).toEqual(v);
      // Unlink never names an account.
      w.problem(
        await w.call(hr, 'post', `/people/${person}/account-link/remove`, {
          personVersion: v.person,
          userVersion: v.user,
          reason: 'x',
          userId: acct.id,
        }),
        400,
        'VALIDATION_FAILED',
      );
      // Hidden: a linked minor is 404 to an Admin.
      const minorAcct = await l.account();
      const minor = await l.personWithEmail(owner, uniqueEmail('minorunlink'), 'KNOWN_MINOR');
      await l.link(safeguarding, minorAcct.id, minor);
      w.problem(await l.unlinkCall(hr, minor, minorAcct.id), 404, 'NOT_FOUND');
      expect(await personIdOf(minorAcct.id)).toBe(minor);
    });
  });

  // -------------------------------------------------------------------------
  describe('suggestions and privacy', () => {
    it('exact normalized email only; personal email needs read_protected', async () => {
      const work = uniqueEmail('work');
      const personal = uniqueEmail('personal');
      const person = await l.personWithEmail(owner, work);
      w.ok(
        await w.call(owner, 'post', `/people/${person}/contacts`, {
          kind: 'EMAIL',
          purpose: 'PERSONAL',
          value: personal,
        }),
        201,
      );
      const byWork = await l.account({ email: work.toUpperCase() });
      const byPersonal = await l.account({ email: personal });
      const second = uniqueEmail('second');
      w.ok(
        await w.call(owner, 'post', `/people/${person}/contacts`, {
          kind: 'EMAIL',
          purpose: 'WORK',
          value: second,
        }),
        201,
      );
      const bySecond = await l.account({ email: second });
      // Not matched: partial email, unrelated email, a name-only match, linked or deactivated.
      await l.account({ email: work.replace('@', '.x@') });
      await l.account({ email: uniqueEmail('unrelated') });
      const display = (await l.detail(owner, person)).displayName;
      await createTestUser(app, { displayName: display, email: uniqueEmail('samename') });
      const deactivated = await l.account({ email: `dup.${work}` });
      await prisma.user.update({ where: { id: deactivated.id }, data: { status: 'DEACTIVATED' } });

      const forAdmin = accountLinkSuggestionsResponseSchema.parse(
        w.ok(await w.call(admin, 'get', `/people/${person}/account-link/suggestions`), 200).body,
      );
      expect(forAdmin.items.map((s) => [s.userId, s.matchedOn]).sort()).toEqual(
        [
          [byWork.id, 'work_email'],
          [bySecond.id, 'work_email'],
        ].sort(),
      );
      const raw = JSON.stringify(forAdmin);
      expect(raw).not.toContain(personal);
      expect(raw).not.toMatch(/password|credential|mfa|totp|session|token/i);
      for (const item of forAdmin.items) {
        expect(Object.keys(item).sort()).toEqual(
          ['displayName', 'email', 'matchedOn', 'status', 'userId'].sort(),
        );
      }
      const forHr = accountLinkSuggestionsResponseSchema.parse(
        w.ok(await w.call(hr, 'get', `/people/${person}/account-link/suggestions`), 200).body,
      );
      expect(forHr.items.find((s) => s.userId === byPersonal.id)?.matchedOn).toBe('personal_email');
      // A linked account is no longer suggested.
      await l.link(hr, byWork.id, person);
      const after = accountLinkSuggestionsResponseSchema.parse(
        w.ok(await w.call(admin, 'get', `/people/${person}/account-link/suggestions`), 200).body,
      );
      expect(after.items.map((s) => s.userId)).toEqual([bySecond.id]);
      expect(await personIdOf(bySecond.id)).toBeNull();
    });

    it('hidden and missing Persons are the same 404; permissions are required', async () => {
      const minor = await l.personWithEmail(owner, uniqueEmail('minorsugg'), 'KNOWN_MINOR');
      const bodies = new Set<string>();
      for (const id of [minor, randomUUID()]) {
        const body = w.problem(
          await w.call(admin, 'get', `/people/${id}/account-link/suggestions`),
          404,
          'NOT_FOUND',
        );
        bodies.add(`${body.title}|${body.detail ?? ''}`);
      }
      expect(bodies.size).toBe(1);
      w.ok(await w.call(safeguarding, 'get', `/people/${minor}/account-link/suggestions`), 200);
      const visible = await l.personWithEmail(owner, uniqueEmail('perm'));
      for (const actor of [payroll, reader]) {
        w.problem(
          await w.call(actor, 'get', `/people/${visible}/account-link/suggestions`),
          403,
          'FORBIDDEN',
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('SELF access', () => {
    it('a linked minor sees their own record, protected details and assignments, and nobody else', async () => {
      const minorFirst = await l.employee();
      const minor = await l.personWithEmail(owner, uniqueEmail('ownminor'), 'KNOWN_MINOR');
      const e = await w.engagement(owner, minor, { kind: 'VOLUNTEER', startDate: past });
      await w.assignment(owner, e.id, {
        positionId: position,
        programId: program,
        startDate: past,
      });
      await l.link(safeguarding, minorFirst.user.id, minor);
      const minorEmployee = await l.signInAgain(minorFirst); // B13-8: the link ended the session
      const me = personDetailSchema.parse(
        w.ok(await w.call(minorEmployee, 'get', '/me/person'), 200).body,
      );
      expect(me.id).toBe(minor);
      expect(me.ageCategory).toBeUndefined();
      w.ok(await w.call(minorEmployee, 'get', '/me/person/protected-details'), 200);
      const mine = myAssignmentsResponseSchema.parse(
        w.ok(await w.call(minorEmployee, 'get', '/me/assignments'), 200).body,
      );
      expect(mine.items).toHaveLength(1);
      // Other Persons, protected or not, stay hidden; the directory stays closed.
      const otherMinor = await l.personWithEmail(owner, uniqueEmail('otherminor'), 'KNOWN_MINOR');
      const otherAdult = await l.personWithEmail(owner, uniqueEmail('otheradult'));
      for (const id of [otherMinor, otherAdult, minor]) {
        w.problem(await w.call(minorEmployee, 'get', `/people/${id}`), 404, 'NOT_FOUND');
        w.problem(
          await w.call(minorEmployee, 'get', `/people/${id}/protected-details`),
          404,
          'NOT_FOUND',
        );
      }
      expect(
        personListResponseSchema.parse(
          w.ok(await w.call(minorEmployee, 'get', '/people'), 200).body,
        ).total,
      ).toBe(0);
      // An Admin still cannot see the minor, even through the account detail.
      w.problem(await w.call(admin, 'get', `/people/${minor}`), 404, 'NOT_FOUND');
      expect(
        userDetailSchema.parse(
          w.ok(await w.call(admin, 'get', `/users/${minorEmployee.user.id}`), 200).body,
        ).person,
      ).toBeNull();
      expect(
        userDetailSchema.parse(
          w.ok(await w.call(safeguarding, 'get', `/users/${minorEmployee.user.id}`), 200).body,
        ).person?.id,
      ).toBe(minor);
    });

    it('the link alone grants nothing: without the SELF grant the routes are refused', async () => {
      const first = await l.employee();
      const person = await l.personWithEmail(owner, uniqueEmail('nogrant'));
      await l.link(hr, first.user.id, person);
      const employee = await l.signInAgain(first); // B13-8: the link ended the session
      w.ok(await w.call(employee, 'get', '/me/person'), 200);
      await prisma.userRoleGrant.updateMany({
        where: { userId: employee.user.id, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      for (const path of ['/me/person', '/me/person/protected-details', '/me/assignments']) {
        w.problem(await w.call(employee, 'get', path), 403, 'FORBIDDEN');
      }
      // A linked account holding no SELF grant but workforce.read only (no read_protected).
      const limitedFirst = await actorWithPermissions(app, ['workforce.read']);
      const limitedPerson = await l.personWithEmail(owner, uniqueEmail('limited'));
      await l.link(owner, limitedFirst.user.id, limitedPerson);
      const limited = await l.signInAgain(limitedFirst);
      w.ok(await w.call(limited, 'get', '/me/person'), 200);
      w.problem(await w.call(limited, 'get', '/me/person/protected-details'), 403, 'FORBIDDEN');
    });
  });

  // -------------------------------------------------------------------------
  describe('integration', () => {
    it('deactivating a linked Person warns and leaves the account alone', async () => {
      const acct = await l.account();
      const person = await l.personWithEmail(owner, uniqueEmail('warn'));
      await l.link(hr, acct.id, person);
      const v = await l.versions(acct.id, person);
      const res = personLifecycleResponseSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/people/${person}/deactivate`, {
            version: v.person,
            reason: 'Left (synthetic)',
          }),
          200,
        ).body,
      );
      expect(res.warnings).toEqual(['linked_account_active']);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: acct.id } })).toMatchObject({
        status: 'ACTIVE',
        personId: person,
        version: v.user,
      });
      // An unlinked Person deactivates without a warning.
      const plain = await l.personWithEmail(owner, uniqueEmail('nowarn'));
      const quiet = personLifecycleResponseSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/people/${plain}/deactivate`, { version: 1, reason: 'x' }),
          200,
        ).body,
      );
      expect(quiet.warnings).toEqual([]);
    });

    it('the database refuses duplicate links, dangling ids, re-pointing and invalid targets', async () => {
      const a1 = await l.account();
      const a2 = await l.account();
      const p1 = await l.personWithEmail(owner, uniqueEmail('sql1'));
      const p2 = await l.personWithEmail(owner, uniqueEmail('sql2'));
      await prisma.$executeRaw`UPDATE users SET person_id = ${p1}::uuid WHERE id = ${a1.id}::uuid`;
      await expect(
        prisma.$executeRaw`UPDATE users SET person_id = ${p1}::uuid WHERE id = ${a2.id}::uuid`,
      ).rejects.toThrow(/users_person_id_key/);
      await expect(
        prisma.$executeRaw`UPDATE users SET person_id = ${randomUUID()}::uuid WHERE id = ${a2.id}::uuid`,
      ).rejects.toThrow(/users_person_id_fkey|active person/);
      await expect(
        prisma.$executeRaw`UPDATE users SET person_id = ${p2}::uuid WHERE id = ${a1.id}::uuid`,
      ).rejects.toThrow(/unlinked before/);
      const deact = await l.account({ status: 'DEACTIVATED' });
      await expect(
        prisma.$executeRaw`UPDATE users SET person_id = ${p2}::uuid WHERE id = ${deact.id}::uuid`,
      ).rejects.toThrow(/deactivated account/);
      await expect(
        prisma.$executeRaw`DELETE FROM persons WHERE id = ${p1}::uuid`,
      ).rejects.toThrow();
      // Decision B13-8: a linked account never holds a usable password that is not trusted.
      const untrusted = await createTestUser(app, { credentialTrusted: false });
      await expect(
        prisma.$executeRaw`UPDATE users SET person_id = ${p2}::uuid WHERE id = ${untrusted.id}::uuid`,
      ).rejects.toThrow(/users_linked_credential_trusted/);
      await prisma.$executeRaw`UPDATE users SET person_id = ${p2}::uuid, credential_state = 'RESET_REQUIRED' WHERE id = ${untrusted.id}::uuid`;
      await expect(
        prisma.$executeRaw`UPDATE users SET credential_state = 'PASSWORD_SET' WHERE id = ${untrusted.id}::uuid`,
      ).rejects.toThrow(/users_linked_credential_trusted/);
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${untrusted.id}::uuid`;
      // Unlinking at the database level is always possible; the API decides who may.
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${a1.id}::uuid`;
    });
  });
});
