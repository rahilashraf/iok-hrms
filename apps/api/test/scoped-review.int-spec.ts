import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type Assignment,
  assignmentSchema,
  type PersonHistoryResponse,
  personHistoryResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Batch 2.8 review amendments (decisions Q1–Q4, F4 Option 1; IOK, 2026-11-06, PR #21):
 * - Q1: unit-scope readers see assignment and assignment-supervision revisions only in the
 *   assignment's CURRENT program context (no previous-program history after a transfer);
 * - Q2: a transfer's free-text reason is withheld from unit-scope readers;
 * - Q3: a Person anchoring unrevoked ASSIGNED_PEOPLE grants cannot be deactivated (`409`;
 *   nothing revoked automatically; database trigger as well), so reactivation restores nothing;
 * - Q4 / F4: assignment creation or transfer that widens the actor's own unit-scope coverage of
 *   the Person is marked `coverageExtended` in the audit event; P22 timing of that coverage.
 * Organization-wide readers keep complete history. Synthetic data only.
 */
describe('Batch 2.8 review amendments (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let hr: Actor;
  let programA: string;
  let programB: string;
  let position: string;
  let managerRole: string;
  let readerRole: string;
  let supervisorRole: string;
  const today = torontoToday();

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Review Owner');
    hr = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.manage',
        'workforce.read_minors',
        'workforce.read_protected',
        'assignments.manage',
      ],
      'Synthetic Review HR Officer',
    );
    programA = await w.program(owner, `Synthetic Program A ${w.letters()}`);
    programB = await w.program(owner, `Synthetic Program B ${w.letters()}`);
    position = await w.position(owner);
    managerRole = await customRole(
      app,
      'Review program manager',
      ['workforce.read', 'assignments.manage', 'workforce.read_protected'],
      ['PROGRAM'],
    );
    readerRole = await customRole(app, 'Review program reader', ['workforce.read'], ['PROGRAM']);
    supervisorRole = await customRole(
      app,
      'Review supervisor',
      ['workforce.read'],
      ['ASSIGNED_PEOPLE'],
    );
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const codeOf = (res: request.Response) =>
    res.status >= 400 ? problemDetailsSchema.parse(JSON.parse(res.text)).code : String(res.status);

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
  }

  async function programActor(
    role: string,
    programs: readonly string[],
    name: string,
  ): Promise<Actor> {
    const user = await createTestUser(app, { displayName: `Synthetic ${name}` });
    for (const p of programs)
      await grantRole(app, user.id, { id: role }, 'PROGRAM', { scopeId: p });
    return { user, session: await signIn(app, user) };
  }

  async function history(actor: Actor, personId: string): Promise<PersonHistoryResponse> {
    return personHistoryResponseSchema.parse(
      w.ok(await w.call(actor, 'get', `/people/${personId}/history?limit=100`), 200).body,
    );
  }

  const revisionsOf = (h: PersonHistoryResponse, entityId: string) =>
    h.items.filter((i) => i.entityId === entityId);

  async function transfer(a: Assignment, programId: string, reason: string): Promise<Assignment> {
    const current = await prisma.assignment.findUniqueOrThrow({ where: { id: a.id } });
    return assignmentSchema.parse(
      w.ok(
        await w.call(hr, 'patch', `/assignments/${a.id}`, {
          version: current.version,
          programId,
          reason,
        }),
        200,
      ).body,
    );
  }

  async function correct(a: Assignment, endDate: string, reason: string): Promise<void> {
    const current = await prisma.assignment.findUniqueOrThrow({ where: { id: a.id } });
    w.ok(
      await w.call(hr, 'patch', `/assignments/${a.id}`, {
        version: current.version,
        endDate,
        reason,
      }),
      200,
    );
  }

  /** A Person with one current assignment in `programId`. */
  async function worker(programId: string, start = addDays(today, -30)) {
    const person = await w.person(owner);
    const e = await w.engagement(hr, person, {
      kind: 'VOLUNTEER',
      startDate: addDays(today, -400),
    });
    const a = await w.assignment(hr, e.id, { positionId: position, programId, startDate: start });
    return { person, engagement: e.id, assignment: a };
  }

  // -------------------------------------------------------------------------
  describe('Q1 and Q2: history after a transfer', () => {
    it('the destination program sees only its own context; the transfer reason is withheld; organization-wide readers see everything', async () => {
      const { person, assignment } = await worker(programA);
      // History written in Program A: a correction and assignment supervision.
      await correct(assignment, addDays(today, 300), 'Synthetic Program A correction');
      const sup = await worker(programA);
      w.ok(
        await w.call(
          hr,
          'post',
          `/assignments/${assignment.id}/supervision`,
          {
            supervisorPersonId: sup.person,
            kind: 'SECONDARY',
            startDate: addDays(today, -5),
            endDate: addDays(today, 100), // within the corrected assignment
            reason: 'Synthetic Program A supervision',
          },
          randomUUID(),
        ),
        201,
      );
      const reasonText = 'Moved from Synthetic Program A for synthetic reasons';
      await transfer(assignment, programB, reasonText);
      await correct(assignment, addDays(today, 200), 'Synthetic Program B correction');

      // Organization-wide: complete history, with every reason.
      const full = await history(hr, person);
      const fullAssignment = revisionsOf(full, assignment.id);
      expect(fullAssignment.map((r) => r.changeKind).sort()).toEqual(
        ['corrected', 'corrected', 'created', 'transferred'].sort(),
      );
      expect(fullAssignment.find((r) => r.changeKind === 'transferred')?.reason).toBe(reasonText);
      expect(full.items.some((r) => r.entityType === 'supervision_relationship')).toBe(true);

      // Program B reader: the transfer and what followed, nothing from Program A.
      const readerB = await programActor(readerRole, [programB], 'Review Reader B');
      const scoped = await history(readerB, person);
      const scopedAssignment = revisionsOf(scoped, assignment.id);
      expect(scopedAssignment.map((r) => r.changeKind).sort()).toEqual(
        ['corrected', 'transferred'].sort(),
      );
      for (const r of scopedAssignment) expect(r.snapshot).toMatchObject({ programId: programB });
      expect(scopedAssignment.find((r) => r.changeKind === 'transferred')?.reason).toBeNull();
      expect(scopedAssignment.find((r) => r.changeKind === 'corrected')?.reason).toBe(
        'Synthetic Program B correction',
      );
      // The supervision created in Program A is still current, but its Program A history is
      // not shown to Program B.
      expect(scoped.items.some((r) => r.entityType === 'supervision_relationship')).toBe(false);
      const text = JSON.stringify(scoped);
      expect(text).not.toContain(programA);
      expect(text).not.toContain('Synthetic Program A');
      // Filtering by entity type does not bypass it.
      const onlyAssignments = personHistoryResponseSchema.parse(
        w.ok(
          await w.call(readerB, 'get', `/people/${person}/history?limit=100&entityType=assignment`),
          200,
        ).body,
      );
      expect(onlyAssignments.items.map((r) => r.changeKind).sort()).toEqual(
        ['corrected', 'transferred'].sort(),
      );
    });

    it('applies to ASSIGNED_PEOPLE supervisors too (Q1), and a return to the first program shows that program its own context again', async () => {
      const { person, assignment } = await worker(programA);
      const sup = await worker(programA);
      const supUser = await createTestUser(app, { displayName: 'Synthetic Review Supervisor' });
      await prisma.user.update({ where: { id: supUser.id }, data: { personId: sup.person } });
      await grantRole(app, supUser.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', {
        scopeId: sup.person,
      });
      const supervisor = { user: supUser, session: await signIn(app, supUser) };
      w.ok(
        await w.call(
          hr,
          'post',
          `/assignments/${assignment.id}/supervision`,
          {
            supervisorPersonId: sup.person,
            kind: 'SECONDARY',
            startDate: addDays(today, -5),
            reason: 'Synthetic supervision',
          },
          randomUUID(),
        ),
        201,
      );
      const before = revisionsOf(await history(supervisor, person), assignment.id);
      expect(before.map((r) => r.changeKind)).toEqual(['created']);

      await transfer(assignment, programB, 'Synthetic transfer to B');
      const afterTransfer = await history(supervisor, person);
      expect(revisionsOf(afterTransfer, assignment.id).map((r) => r.changeKind)).toEqual([
        'transferred',
      ]);
      expect(afterTransfer.items.some((r) => r.entityType === 'supervision_relationship')).toBe(
        false,
      );

      await transfer(assignment, programA, 'Synthetic transfer back to A');
      const readerA = await programActor(readerRole, [programA], 'Review Reader A');
      const back = revisionsOf(await history(readerA, person), assignment.id);
      // Program A context: the original creation and the return; never the Program B stint.
      expect(back.map((r) => r.changeKind).sort()).toEqual(['created', 'transferred'].sort());
      for (const r of back) expect(r.snapshot).toMatchObject({ programId: programA });
      expect(back.every((r) => r.changeKind !== 'transferred' || r.reason === null)).toBe(true);
      const readerB = await programActor(readerRole, [programB], 'Review Reader B2');
      w.problem(await w.call(readerB, 'get', `/people/${person}/history`), 404, 'NOT_FOUND');
    });

    it('concurrent transfer and history reads: every response is entirely in one program context', async () => {
      const { person, assignment } = await worker(programA);
      await correct(assignment, addDays(today, 250), 'Synthetic Program A context');
      const readerB = await programActor(readerRole, [programB], 'Review Race Reader');
      // Hold the assignment row so the transfer is in flight (its transaction open, its
      // earlier locks held) while the reads arrive (re-review finding 5: deterministic).
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const holding = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM assignments WHERE id = ${assignment.id}::uuid FOR UPDATE`;
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await started;
      const moving = transfer(assignment, programB, 'Synthetic concurrent transfer');
      expect(await settlesWithin(moving, 500)).toBe(false);
      // Started now (supertest requests run only once awaited or then-ed).
      const during = Array.from({ length: 6 }, () =>
        w.call(readerB, 'get', `/people/${person}/history?limit=100`).then((r) => r),
      );
      expect(await settlesWithin(Promise.all(during), 300)).toBe(false);
      release();
      await holding;
      await moving;
      const after = Array.from({ length: 6 }, () =>
        w.call(readerB, 'get', `/people/${person}/history?limit=100`),
      );
      let checked = 0;
      for (const res of await Promise.all([...during, ...after])) {
        if (res.status === 404) continue; // answered before the transfer committed: not covered
        const h = personHistoryResponseSchema.parse(w.ok(res, 200).body);
        const revisions = revisionsOf(h, assignment.id);
        expect(revisions.map((r) => r.changeKind)).toEqual(['transferred']);
        for (const r of revisions) expect(r.snapshot).toMatchObject({ programId: programB });
        expect(JSON.stringify(h)).not.toContain('Synthetic Program A context');
        checked += 1;
      }
      expect(checked).toBeGreaterThanOrEqual(6);
    });
  });

  // -------------------------------------------------------------------------
  describe('Q3: deactivation of a Person anchoring supervisor-scope grants', () => {
    async function anchored() {
      const person = await w.person(owner);
      const user = await createTestUser(app, { displayName: 'Synthetic Anchored Account' });
      await prisma.user.update({ where: { id: user.id }, data: { personId: person } });
      const grantId = await grantRole(app, user.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', {
        scopeId: person,
      });
      return { person, user, grantId };
    }

    const deactivate = async (actor: Actor, person: string) => {
      const p = await prisma.person.findUniqueOrThrow({ where: { id: person } });
      return w.call(actor, 'post', `/people/${person}/deactivate`, {
        version: p.version,
        reason: 'Synthetic deactivation',
      });
    };

    it('is refused with 409 and changes nothing; no grant is revoked automatically', async () => {
      const { person, grantId } = await anchored();
      for (const actor of [hr, owner]) {
        const res = await deactivate(actor, person);
        const body = w.problem(res, 409, 'CONFLICT');
        expect(body.detail).toMatch(/anchors 1 unrevoked supervisor-scope/);
      }
      const p = await prisma.person.findUniqueOrThrow({ where: { id: person } });
      expect(p.status).toBe('ACTIVE');
      expect(p.version).toBe(1);
      const grant = await prisma.userRoleGrant.findUniqueOrThrow({ where: { id: grantId } });
      expect(grant.revokedAt).toBeNull();
      expect(
        await prisma.auditEvent.count({
          where: { action: 'workforce.person.deactivated', subjectId: person },
        }),
      ).toBe(0);
      expect(
        await prisma.workforceRevision.count({
          where: { entityId: person, changeKind: 'deactivated' },
        }),
      ).toBe(0);
    });

    it('after an account administrator revokes the grant: deactivation succeeds, reactivation restores nothing', async () => {
      const { person, user, grantId } = await anchored();
      w.ok(
        await w.call(owner, 'post', `/access/grants/${grantId}/revoke`, {
          reason: 'Synthetic: supervisor leaving',
        }),
        200,
      );
      const res = w.ok(await deactivate(hr, person), 200);
      expect(res.body).toMatchObject({ warnings: ['linked_account_active'] });
      const p = await prisma.person.findUniqueOrThrow({ where: { id: person } });
      w.ok(
        await w.call(hr, 'post', `/people/${person}/reactivate`, {
          version: p.version,
          reason: 'Synthetic return',
        }),
        200,
      );
      const grant = await prisma.userRoleGrant.findUniqueOrThrow({ where: { id: grantId } });
      expect(grant.revokedAt).not.toBeNull();
      expect(grant.revocationReason).toBe('REVOKED');
      const revoked = await prisma.auditEvent.findFirst({
        where: { action: 'access.grant.revoked', subjectId: user.id },
      });
      expect(revoked).not.toBeNull();
      // A revoked grant is never reinstated (Batch 2.8 trigger): access needs a new grant.
      await expect(
        prisma.$executeRaw`UPDATE user_role_grants SET revoked_at = NULL, revocation_reason = NULL WHERE id = ${grantId}::uuid`,
      ).rejects.toThrow(/cannot be reinstated/);
      expect(
        await prisma.userRoleGrant.count({
          where: { userId: user.id, revokedAt: null, scopeType: 'ASSIGNED_PEOPLE' },
        }),
      ).toBe(0);
    });

    it('the database refuses deactivation or merge directly; expired grants do not block', async () => {
      const { person } = await anchored();
      await expect(
        prisma.$executeRaw`UPDATE persons SET status = 'INACTIVE' WHERE id = ${person}::uuid`,
      ).rejects.toThrow(/person anchors unrevoked ASSIGNED_PEOPLE grants/);
      await expect(
        prisma.$executeRaw`UPDATE persons SET status = 'MERGED' WHERE id = ${person}::uuid`,
      ).rejects.toThrow(/person anchors unrevoked ASSIGNED_PEOPLE grants/);
      // Other updates of an anchored Person are unaffected.
      await prisma.$executeRaw`UPDATE persons SET preferred_name = 'Synthetic' WHERE id = ${person}::uuid`;

      const other = await w.person(owner);
      const user = await createTestUser(app, { displayName: 'Synthetic Expired Anchor' });
      await prisma.user.update({ where: { id: user.id }, data: { personId: other } });
      await grantRole(app, user.id, { id: supervisorRole }, 'ASSIGNED_PEOPLE', {
        scopeId: other,
        validUntil: new Date(Date.now() - 60_000),
      });
      w.ok(await deactivate(hr, other), 200);
      // Re-review finding 4: the expired grant cannot be revived by direct SQL while the anchor
      // is inactive, so reactivation cannot restore it.
      await expect(
        prisma.$executeRaw`UPDATE user_role_grants SET valid_until = NULL WHERE user_id = ${user.id}::uuid`,
      ).rejects.toThrow(/cannot change while its anchor person is not active/);
    });

    it('race: a grant insert committed first makes a waiting deactivation refuse', async () => {
      const person = await w.person(owner);
      const user = await createTestUser(app, { displayName: 'Synthetic Race Anchor' });
      await prisma.user.update({ where: { id: user.id }, data: { personId: person } });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const granting = prisma.$transaction(
        async (tx) => {
          // The scope trigger reads the anchor Person FOR SHARE.
          await tx.userRoleGrant.create({
            data: {
              userId: user.id,
              roleId: supervisorRole,
              scopeType: 'ASSIGNED_PEOPLE',
              scopeId: person,
              validFrom: new Date(Date.UTC(2026, 0, 1)),
              grantedAt: new Date(Date.UTC(2026, 0, 1)),
            },
          });
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await started;
      const deactivating = deactivate(hr, person);
      expect(await settlesWithin(deactivating, 1_000)).toBe(false);
      release();
      await granting;
      expect(codeOf(await deactivating)).toBe('CONFLICT');
      expect((await prisma.person.findUniqueOrThrow({ where: { id: person } })).status).toBe(
        'ACTIVE',
      );
    });

    it('race: a deactivation committed first makes a waiting supervisor grant refuse', async () => {
      const person = await w.person(owner);
      const user = await createTestUser(app, { displayName: 'Synthetic Race Grantee' });
      await prisma.user.update({ where: { id: user.id }, data: { personId: person } });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const deactivating = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`UPDATE persons SET status = 'INACTIVE', version = version + 1 WHERE id = ${person}::uuid`;
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await started;
      const granting = w.call(owner, 'post', '/access/grants', {
        userId: user.id,
        roleId: supervisorRole,
        scopeType: 'ASSIGNED_PEOPLE',
      });
      expect(await settlesWithin(granting, 1_000)).toBe(false);
      release();
      await deactivating;
      expect(codeOf(await granting)).toBe('CONFLICT');
      expect(await prisma.userRoleGrant.count({ where: { userId: user.id } })).toBe(0);
    });

    it('race: a revocation committed first lets a waiting deactivation proceed', async () => {
      const { person, grantId } = await anchored();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let ready!: () => void;
      const started = new Promise<void>((resolve) => (ready = resolve));
      const revoking = prisma.$transaction(
        async (tx) => {
          // As the access API does it: the access-control lock exclusively, then the revocation.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCESS_CONTROL_LOCK_KEY}::bigint)`;
          await tx.userRoleGrant.update({
            where: { id: grantId },
            data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
          });
          ready();
          await gate;
        },
        { timeout: 20_000 },
      );
      await started;
      const deactivating = deactivate(hr, person);
      expect(await settlesWithin(deactivating, 1_000)).toBe(false);
      release();
      await revoking;
      w.ok(await deactivating, 200);
    });
  });

  // -------------------------------------------------------------------------
  describe('F4 (Option 1) and Q4: coverage widened by assignment creation, audited', () => {
    /** Organization-wide read, and read_protected + assignments.manage at Program B only. */
    async function widener(): Promise<Actor> {
      const actor = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Widener');
      await grantRole(app, actor.user.id, { id: managerRole }, 'PROGRAM', { scopeId: programB });
      return actor;
    }

    const protectedStatus = async (actor: Actor, person: string) =>
      (await w.call(actor, 'get', `/people/${person}/protected-details`)).status;

    const createdEvent = (assignmentId: string) =>
      prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.assignment.created', subjectId: assignmentId },
      });

    it('an upcoming assignment (P22) covers at once, however far its start; the creation is marked and each read audited', async () => {
      const m = await widener();
      const { person, engagement } = await worker(programA);
      const before = await protectedStatus(m, person);
      expect(before).not.toBe(200);
      const a = await w.assignment(m, engagement, {
        positionId: position,
        programId: programB,
        startDate: addDays(today, 365),
      });
      expect((await createdEvent(a.id)).details).toMatchObject({
        coverageExtended: true,
        extendedPermissions: ['workforce.read_protected'],
      });
      expect(await protectedStatus(m, person)).toBe(200);
      expect(
        await prisma.auditEvent.count({
          where: {
            action: 'workforce.person.protected_viewed',
            subjectId: person,
            actorUserId: m.user.id,
          },
        }),
      ).toBe(1);
      // Cancelling it removes the coverage on the next request.
      w.ok(
        await w.call(m, 'post', `/assignments/${a.id}/cancel`, {
          version: 1,
          reason: 'Synthetic cancel',
        }),
        200,
      );
      expect(await protectedStatus(m, person)).toBe(before);
    });

    it('a back-dated assignment that has already ended widens nothing and is not marked', async () => {
      const m = await widener();
      const { person, engagement } = await worker(programA);
      const before = await protectedStatus(m, person);
      const a = await w.assignment(m, engagement, {
        positionId: position,
        programId: programB,
        startDate: addDays(today, -100),
        endDate: addDays(today, -10),
      });
      expect((await createdEvent(a.id)).details).not.toHaveProperty('coverageExtended');
      expect(await protectedStatus(m, person)).toBe(before);
      expect(before).not.toBe(200);
    });

    it('organization-wide creators and already-covered Persons are not marked', async () => {
      const { engagement } = await worker(programA);
      const byHr = await w.assignment(hr, engagement, {
        positionId: position,
        programId: programB,
        startDate: today,
      });
      expect((await createdEvent(byHr.id)).details).not.toHaveProperty('coverageExtended');
      const m = await widener();
      const second = await w.assignment(m, engagement, {
        positionId: position,
        programId: programB,
        startDate: addDays(today, 1),
        duplicateJustification: 'Synthetic second shift',
      });
      expect((await createdEvent(second.id)).details).not.toHaveProperty('coverageExtended');
    });

    it('nobody reaches a Person they cannot already see: an age-protected Person stays 404', async () => {
      const m = await widener();
      const minor = await w.person(owner, 'KNOWN_MINOR');
      const e = await w.engagement(hr, minor, {
        kind: 'VOLUNTEER',
        startDate: addDays(today, -10),
      });
      const res = await w.call(m, 'post', `/engagements/${e.id}/assignments`, {
        positionId: position,
        programId: programB,
        startDate: today,
      });
      w.problem(res, 404, 'NOT_FOUND');
      expect(await prisma.assignment.count({ where: { personId: minor } })).toBe(0);
    });

    it('reinstating an ended assignment that widens coverage is marked (re-review finding 2)', async () => {
      const actor = await actorWithPermissions(
        app,
        ['workforce.read', 'assignments.manage'],
        'Synthetic Reinstating Manager',
      );
      await grantRole(app, actor.user.id, { id: managerRole }, 'PROGRAM', { scopeId: programB });
      const { person, engagement } = await worker(programA);
      const ended = await w.assignment(hr, engagement, {
        positionId: position,
        programId: programB,
        startDate: addDays(today, -100),
        endDate: addDays(today, -10),
      });
      expect(await protectedStatus(actor, person)).not.toBe(200);
      w.ok(
        await w.call(actor, 'patch', `/assignments/${ended.id}`, {
          version: 1,
          endDate: null,
          reason: 'Synthetic reinstatement',
        }),
        200,
      );
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.assignment.corrected', subjectId: ended.id },
      });
      expect(event.details).toMatchObject({
        coverageExtended: true,
        extendedPermissions: ['workforce.read_protected'],
      });
      expect(await protectedStatus(actor, person)).toBe(200);
    });

    it('a transfer into a program with wider authority is marked too', async () => {
      const both = await createTestUser(app, { displayName: 'Synthetic Two-Program Widener' });
      await grantRole(app, both.id, { id: readerRole }, 'PROGRAM', { scopeId: programA });
      const moveRole = await customRole(
        app,
        'Review mover',
        ['workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      await grantRole(app, both.id, { id: moveRole }, 'PROGRAM', { scopeId: programA });
      await grantRole(app, both.id, { id: managerRole }, 'PROGRAM', { scopeId: programB });
      const actor = { user: both, session: await signIn(app, both) };
      const { person, assignment } = await worker(programA);
      expect(await protectedStatus(actor, person)).not.toBe(200);
      w.ok(
        await w.call(actor, 'patch', `/assignments/${assignment.id}`, {
          version: 1,
          programId: programB,
          reason: 'Synthetic widening transfer',
        }),
        200,
      );
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.assignment.transferred', subjectId: assignment.id },
      });
      expect(event.details).toMatchObject({
        fromProgramId: programA,
        toProgramId: programB,
        coverageExtended: true,
        extendedPermissions: ['workforce.read_protected'],
      });
      expect(await protectedStatus(actor, person)).toBe(200);
    });
  });
});
