import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicy,
  type AttendancePolicyBinding,
  attendancePolicyBindingSchema,
  attendancePolicyListResponseSchema,
  attendancePolicyResolutionSchema,
  type AttendancePolicyRules,
  attendancePolicySchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttendancePolicyService } from '../src/attendance/attendance-policy.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.1: attendance policy foundation against the real API and PostgreSQL 17, in
 * a scratch database (organization bindings can never be deleted, so each run starts clean).
 * Synthetic data only. Covers AT32 (precedence), AT33 (resolution reproducibility, the Batch 4.1
 * part), AT40 (audit, policy foundation part), the P4-D34 prospective rule (midnight, DST,
 * concurrency), database invariants AI7, AI8, AI21, authorization and the DEVICE actor stage.
 *
 * The clock starts at 2027-03-10 12:00 Toronto (17:00Z) and only moves when a test moves it.
 */
describe('attendance policies, bindings and resolution (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 2, 10, 17, 0, 0));
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let service: AttendancePolicyService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let schoolReader: Actor;
  let programPolicyManager: Actor;
  let employee: Actor;
  let orgId: string;
  const programs = { school: '', hifdh: '' };
  const positions = { teacher: '', imam: '' };
  let personP: string;
  let personM: string;
  const assignments = { pSchool: '', pHifdh: '', mSchool: '', other: '' };

  const TODAY = '2027-03-10';
  const d = (n: number) => addDays(TODAY, n);
  const todayOf = () =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(clock.now());

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: false },
  };
  const timed = (maxSessionMinutes = 960, classification: 'PAID' | 'UNPAID' = 'UNPAID') =>
    ({
      ...base,
      recordingMethods: ['KIOSK', 'MANUAL'],
      kioskActions: ['CLOCK'],
      timed: {
        graceLateMinutes: null,
        graceEarlyDepartureMinutes: null,
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: { kioskBreaksEnabled: false, classification },
      session: { maxSessionMinutes, longSessionMinutes: null, requiredBreaks: [] },
    }) satisfies AttendancePolicyRules;
  const presence = (before = 30, after = 60) =>
    ({
      ...base,
      recordingMethods: ['KIOSK'],
      kioskActions: ['PRESENCE'],
      presence: {
        windowBeforeMinutes: before,
        windowAfterMinutes: after,
        outsideWindow: 'FLAG',
        unscheduled: 'FLAG',
        notConfirmedException: true,
      },
    }) satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const body = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 600) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };

  async function createPolicy(
    mode: 'TIMED' | 'PRESENCE' | 'NONE',
    rules: AttendancePolicyRules,
    effectiveFrom = d(1),
    actor = owner,
  ): Promise<AttendancePolicy> {
    const res = await call(actor)(
      'post',
      '/attendance/policies',
      {
        name: `Synthetic ${mode} ${w.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom },
      },
      randomUUID(),
    );
    return body(res, 201, (v) => attendancePolicySchema.parse(v));
  }

  async function bind(
    policyId: string,
    level: string,
    targetId: string | undefined,
    effectiveFrom = d(1),
    actor = owner,
  ): Promise<AttendancePolicyBinding> {
    const res = await call(actor)(
      'post',
      '/attendance/policy-bindings',
      { policyId, level, ...(targetId ? { targetId } : {}), effectiveFrom, reason: 'Synthetic' },
      randomUUID(),
    );
    return body(res, 201, (v) => attendancePolicyBindingSchema.parse(v));
  }

  const resolve = (actor: Actor, assignmentId: string, date: string) =>
    call(actor)('get', `/attendance/policy-resolution?assignmentId=${assignmentId}&date=${date}`);

  beforeAll(async () => {
    scratch = await createScratchDatabase('attpolicy');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    service = app.get(AttendancePolicyService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    orgId = (await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM organizations`)[0]!.id;
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.hifdh = await w.program(owner, `Hifdh ${w.letters()}`);
    positions.teacher = await w.position(owner, `Teacher ${w.letters()}`);
    positions.imam = await w.position(owner, `Imam ${w.letters()}`);
    personP = await w.person(owner);
    personM = await w.person(owner, 'KNOWN_MINOR');
    const pEng = await w.engagement(owner, personP, { kind: 'EMPLOYMENT', startDate: d(-60) });
    const mEng = await w.engagement(owner, personM, { kind: 'VOLUNTEER', startDate: d(-60) });
    const assign = async (
      engagementId: string,
      programId: string,
      positionId = positions.teacher,
    ) => (await w.assignment(owner, engagementId, { positionId, programId, startDate: d(-60) })).id;
    assignments.pSchool = await assign(pEng.id, programs.school);
    assignments.pHifdh = await assign(pEng.id, programs.hifdh);
    assignments.mSchool = await assign(mEng.id, programs.school);
    const other = await w.person(owner);
    const oEng = await w.engagement(owner, other, { kind: 'EMPLOYMENT', startDate: d(-60) });
    assignments.other = await assign(oEng.id, programs.hifdh, positions.imam);

    const readerRole = await customRole(
      app,
      'School attendance reader',
      ['attendance.read', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolReader = await scopedActor(app, 'School reader', readerRole, 'PROGRAM', programs.school);
    const policyRole = await customRole(
      app,
      'Program policy manager',
      ['attendance.read', 'workforce.read', 'attendance.policies.manage'],
      ['PROGRAM'],
    );
    programPolicyManager = await scopedActor(
      app,
      'Program policy manager',
      policyRole,
      'PROGRAM',
      programs.school,
    );
    const employeeUser = await createTestUser(app, { displayName: 'Synthetic Employee' });
    await grantRole(app, employeeUser.id, 'EMPLOYEE');
    await linkClient(app, w).link(owner, employeeUser.id, personP);
    employee = { user: employeeUser, session: await signIn(app, employeeUser) };
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // ---------------------------------------------------------------------------------------------
  describe('permissions (PERMISSIONS-AND-SCOPES §2; P4-D2, P4-D18, P4-D21, P4-D31)', () => {
    it('activates the catalogue with the approved scopes, sensitivity and P4-D31 descriptions', async () => {
      const rows = await prisma.$queryRaw<
        {
          key: string;
          status: string;
          scopes: string[];
          sensitivity: string;
          description: string;
        }[]
      >`SELECT key, status::text AS status, allowed_scopes::text[] AS scopes,
               sensitivity::text AS sensitivity, description
        FROM permissions WHERE key LIKE 'attendance.%' OR key = 'kiosks.manage' ORDER BY key`;
      expect(rows.map((r) => [r.key, r.status, r.scopes.join(','), r.sensitivity])).toEqual([
        ['attendance.approve', 'ACTIVE', 'ORGANIZATION,PROGRAM,ASSIGNED_PEOPLE', 'SENSITIVE'],
        ['attendance.manage', 'ACTIVE', 'ORGANIZATION,PROGRAM,ASSIGNED_PEOPLE', 'SENSITIVE'],
        ['attendance.manage_pins', 'ACTIVE', 'ORGANIZATION,PROGRAM', 'SENSITIVE'],
        ['attendance.policies.manage', 'ACTIVE', 'ORGANIZATION', 'RESTRICTED'],
        ['attendance.read', 'ACTIVE', 'ORGANIZATION,PROGRAM,ASSIGNED_PEOPLE,SELF', 'STANDARD'],
        ['attendance.reopen', 'ACTIVE', 'ORGANIZATION', 'RESTRICTED'],
        ['kiosks.manage', 'ACTIVE', 'ORGANIZATION', 'RESTRICTED'],
      ]);
      const describe = Object.fromEntries(rows.map((r) => [r.key, r.description]));
      expect(describe['attendance.manage']).toMatch(/correct attendance records/);
      expect(describe['attendance.approve']).toBe('Approve attendance days (never one’s own)');
    });

    it('role defaults: OWNER all, ADMIN not reopen, EMPLOYEE SELF read, PAYROLL_STAFF none', async () => {
      const held = await prisma.$queryRaw<{ role: string; keys: string[] }[]>`
        SELECT r.key AS role, array_agg(rp.permission_key ORDER BY rp.permission_key) AS keys
        FROM roles r JOIN role_permissions rp ON rp.role_id = r.id
        WHERE r.kind = 'SYSTEM' AND (rp.permission_key LIKE 'attendance.%' OR rp.permission_key = 'kiosks.manage')
        GROUP BY r.key ORDER BY r.key`;
      expect(Object.fromEntries(held.map((h) => [h.role, h.keys]))).toEqual({
        ADMIN: [
          'attendance.approve',
          'attendance.manage',
          'attendance.manage_pins',
          'attendance.policies.manage',
          'attendance.read',
          'kiosks.manage',
        ],
        EMPLOYEE: ['attendance.read'],
        OWNER: [
          'attendance.approve',
          'attendance.manage',
          'attendance.manage_pins',
          'attendance.policies.manage',
          'attendance.read',
          'attendance.reopen',
          'kiosks.manage',
        ],
      });
    });

    // Batch 4.2 opened the kiosk and PIN routes (kiosk-authentication.int-spec.ts), Batch 4.3A
    // the signed kiosk capture route (attendance-capture.int-spec.ts) and Batch 4.3B manual entry
    // (attendance-manual.int-spec.ts); Batch 4.6B PR-1 the approval routes
    // (attendance-approvals.int-spec.ts). Recalculation and generic correction routes still do
    // not exist.
    it('opens no recalculation or generic correction route', async () => {
      for (const path of [
        '/attendance/recalculations/preview',
        '/attendance/recalculations',
        '/attendance/corrections',
      ]) {
        const res = await call(owner)('post', path, {});
        expect(res.status, path).toBe(404);
      }
    });

    it('Payroll Staff and program-scoped readers cannot read or manage policies', async () => {
      problem(await call(payroll)('get', '/attendance/policies'), 403, 'FORBIDDEN');
      problem(await call(schoolReader)('get', '/attendance/policies'), 403, 'FORBIDDEN');
      problem(
        await call(payroll)(
          'get',
          `/attendance/policy-resolution?assignmentId=${assignments.pSchool}&date=${d(2)}`,
        ),
        403,
        'FORBIDDEN',
      );
      // A PROGRAM grant of attendance.policies.manage confers nothing (ORGANIZATION only).
      problem(
        await call(programPolicyManager)(
          'post',
          '/attendance/policies',
          {
            name: `Refused ${w.letters()}`,
            reason: 'Synthetic',
            revision: {
              mode: 'NONE',
              rules: { ...base, recordingMethods: ['MANUAL'], kioskActions: [] },
              effectiveFrom: d(1),
            },
          },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
    });

    it('an organization-wide attendance reader may read policies but never change them', async () => {
      const reader = await actorWithPermissions(
        app,
        ['attendance.read', 'workforce.read'],
        'Synthetic org attendance reader',
      );
      expect((await call(reader)('get', '/attendance/policies')).status).toBe(200);
      problem(
        await call(reader)(
          'post',
          '/attendance/policies',
          {
            name: `Reader refused ${w.letters()}`,
            reason: 'Synthetic',
            revision: {
              mode: 'NONE',
              rules: { ...base, recordingMethods: ['MANUAL'], kioskActions: [] },
              effectiveFrom: d(1),
            },
          },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      problem(
        await call(reader)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: randomUUID(),
            level: 'ORGANIZATION',
            effectiveFrom: d(1),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
    });

    it('an unverified session of an MFA-requiring account is refused (MFA_REQUIRED)', async () => {
      const user = await createTestUser(app, { displayName: 'Synthetic late admin' });
      await grantRole(app, user.id, 'EMPLOYEE');
      const session = await signIn(app, user);
      await grantRole(app, user.id, 'ADMIN');
      const late = { user, session };
      problem(await call(late)('get', '/attendance/policies'), 403, 'MFA_REQUIRED');
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('prospective effective dates (P4-D34)', () => {
    it('refuses today and earlier for the first revision; allows tomorrow and later', async () => {
      const rules = { ...base, recordingMethods: ['MANUAL'] as const, kioskActions: [] as const };
      for (const effectiveFrom of [TODAY, d(-1)]) {
        problem(
          await call(owner)(
            'post',
            '/attendance/policies',
            {
              name: `Retro ${w.letters()}`,
              reason: 'Synthetic',
              revision: { mode: 'NONE', rules, effectiveFrom },
            },
            randomUUID(),
          ),
          400,
          'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
        );
      }
      expect(
        (
          await createPolicy(
            'NONE',
            { ...base, recordingMethods: ['MANUAL'], kioskActions: [] },
            d(1),
          )
        ).latestRevision.effectiveFrom,
      ).toBe(d(1));
      expect(
        (
          await createPolicy(
            'NONE',
            { ...base, recordingMethods: ['MANUAL'], kioskActions: [] },
            d(90),
          )
        ).latestRevision.effectiveFrom,
      ).toBe(d(90));
    });

    it('uses the organization time zone at local midnight and across DST transitions', async () => {
      const original = clock.now().getTime();
      const none = { ...base, recordingMethods: ['MANUAL'] as const, kioskActions: [] as const };
      let actor = owner;
      const attempt = (effectiveFrom: string) =>
        call(actor)(
          'post',
          '/attendance/policies',
          {
            name: `Edge ${w.letters()}`,
            reason: 'Synthetic',
            revision: { mode: 'NONE', rules: none, effectiveFrom },
          },
          randomUUID(),
        );
      try {
        // Spring forward (2027-03-14): 23:59:59 EST on the 13th, then local midnight.
        clock.advance(Date.UTC(2027, 2, 14, 4, 59, 59) - clock.now().getTime());
        actor = await actorWith(app, ['OWNER'], 'Synthetic DST owner');
        expect(todayOf()).toBe('2027-03-13');
        expect((await attempt('2027-03-14')).status).toBe(201);
        clock.advance(1000);
        expect(todayOf()).toBe('2027-03-14');
        problem(await attempt('2027-03-14'), 400, 'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION');
        expect((await attempt('2027-03-15')).status).toBe(201);
        // Fall back (2027-11-07): local midnight is 04:00Z (EDT).
        clock.advance(Date.UTC(2027, 10, 7, 3, 59, 59) - clock.now().getTime());
        actor = await actorWith(app, ['OWNER'], 'Synthetic DST owner');
        expect(todayOf()).toBe('2027-11-06');
        expect((await attempt('2027-11-07')).status).toBe(201);
        clock.advance(1000);
        expect(todayOf()).toBe('2027-11-07');
        problem(await attempt('2027-11-07'), 400, 'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION');
        // At 01:30 EST after the repeated hour it is still the 7th.
        clock.advance(Date.UTC(2027, 10, 7, 6, 30) - clock.now().getTime());
        actor = await actorWith(app, ['OWNER'], 'Synthetic DST owner');
        expect(todayOf()).toBe('2027-11-07');
        problem(await attempt('2027-11-07'), 400, 'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION');
      } finally {
        clock.advance(original - clock.now().getTime());
      }
      expect(todayOf()).toBe(TODAY);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('AT32 precedence and resolution (P4-D1)', () => {
    let orgPolicy: AttendancePolicy;
    let programPolicy: AttendancePolicy;
    let positionPolicy: AttendancePolicy;
    let assignmentPolicy: AttendancePolicy;

    it('missing organization default resolves to POLICY_UNRESOLVED (nothing substituted)', async () => {
      const p = problem(await resolve(owner, assignments.pSchool, d(1)), 409, 'POLICY_UNRESOLVED');
      expect(p.attendancePolicyDiagnostic).toEqual({ cause: 'NO_ORGANIZATION_BINDING' });
      const org = await service.organizationRevision(d(1));
      expect(org.ok).toBe(false);
    });

    it('organization default, then program, position and assignment overrides', async () => {
      orgPolicy = await createPolicy('TIMED', timed(960));
      programPolicy = await createPolicy('TIMED', timed(600, 'PAID'));
      positionPolicy = await createPolicy('PRESENCE', presence(15, 45));
      assignmentPolicy = await createPolicy('TIMED', timed(720));
      const orgBinding = await bind(orgPolicy.id, 'ORGANIZATION', undefined, d(1));
      expect(orgBinding.targetId).toBe(orgId);
      await bind(programPolicy.id, 'PROGRAM', programs.school, d(2));
      await bind(positionPolicy.id, 'POSITION', positions.teacher, d(3));
      await bind(assignmentPolicy.id, 'ASSIGNMENT', assignments.pSchool, d(4));
      const level = async (assignmentId: string, date: string) =>
        body(await resolve(owner, assignmentId, date), 200, (v) =>
          attendancePolicyResolutionSchema.parse(v),
        );
      expect((await level(assignments.pSchool, d(1))).level).toBe('ORGANIZATION');
      expect((await level(assignments.pSchool, d(2))).level).toBe('PROGRAM');
      expect((await level(assignments.pHifdh, d(2))).level).toBe('ORGANIZATION');
      expect((await level(assignments.pSchool, d(3))).level).toBe('POSITION');
      expect((await level(assignments.pHifdh, d(3))).level).toBe('POSITION');
      expect((await level(assignments.other, d(3))).level).toBe('ORGANIZATION');
      const winner = await level(assignments.pSchool, d(4));
      // The public response is exactly the contract fields (API-CONTRACTS §10).
      expect(winner).toEqual({
        assignmentId: assignments.pSchool,
        date: d(4),
        level: 'ASSIGNMENT',
        targetId: assignments.pSchool,
        policyId: assignmentPolicy.id,
        revisionId: assignmentPolicy.latestRevision.id,
      });
      // Whole policy, never a field merge: exactly the assignment policy's own rules.
      const detail = await service.resolvePolicy(assignments.pSchool, d(4));
      expect(detail.rules).toEqual(assignmentPolicy.latestRevision.rules);
      expect(detail.rules).not.toHaveProperty('presence');
    });

    it('refuses the inactive DEPARTMENT level, invalid and wrong-organization targets', async () => {
      const send = (payload: object) =>
        call(owner)(
          'post',
          '/attendance/policy-bindings',
          { reason: 'Synthetic', effectiveFrom: d(5), policyId: orgPolicy.id, ...payload },
          randomUUID(),
        );
      problem(
        await send({ level: 'DEPARTMENT', targetId: programs.school }),
        400,
        'VALIDATION_FAILED',
      );
      problem(await send({ level: 'PROGRAM', targetId: randomUUID() }), 400, 'VALIDATION_FAILED');
      problem(
        await send({ level: 'POSITION', targetId: programs.school }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await send({ level: 'ORGANIZATION', targetId: programs.school }),
        400,
        'VALIDATION_FAILED',
      );
      // The organization target already has its binding: a second one is a conflict.
      problem(await send({ level: 'ORGANIZATION' }), 409, 'POLICY_BINDING_CONFLICT');
    });

    it('P4-D29: the organization revision is chosen independently of the assignment winner', async () => {
      const org = await service.organizationRevision(d(4));
      expect(org.ok).toBe(true);
      expect(org.revision?.policyId).toBe(orgPolicy.id);
      expect(org.revision?.rules.session?.maxSessionMinutes).toBe(960);
      const asg = await service.resolvePolicy(assignments.pSchool, d(4));
      expect(asg.policyId).toBe(assignmentPolicy.id);
      expect(asg.rules.session?.maxSessionMinutes).toBe(720);
    });

    it('AT33 (4.1 part): historical and future revisions resolve by date; history is reproducible', async () => {
      // Revision 2 of the organization policy from d(10).
      const res = await call(owner)(
        'post',
        `/attendance/policies/${orgPolicy.id}/revisions`,
        {
          version: orgPolicy.version,
          mode: 'TIMED',
          rules: timed(900),
          effectiveFrom: d(10),
          reason: 'Synthetic revision',
        },
        randomUUID(),
      );
      const revised = body(res, 201, (v) => attendancePolicySchema.parse(v));
      expect(revised.revisions.map((r) => [r.revision, r.effectiveFrom, r.effectiveTo])).toEqual([
        [1, d(1), d(9)],
        [2, d(10), null],
      ]);
      const before = await service.resolvePolicy(assignments.other, d(9));
      const after = await service.resolvePolicy(assignments.other, d(10));
      expect([before.revision, after.revision]).toEqual([1, 2]);
      // Later (clock moved past both dates), the same dates resolve identically.
      const original = clock.now().getTime();
      clock.advance(20 * 86_400_000);
      try {
        expect(await service.resolvePolicy(assignments.other, d(9))).toEqual(before);
        expect(await service.resolvePolicy(assignments.other, d(10))).toEqual(after);
      } finally {
        clock.advance(original - clock.now().getTime());
      }
    });

    it('revision rules: stale version, start not after the latest, retroactive date', async () => {
      const current = body(
        await call(owner)('get', `/attendance/policies/${orgPolicy.id}`),
        200,
        (v) => attendancePolicySchema.parse(v),
      );
      const revise = (payload: object) =>
        call(owner)(
          'post',
          `/attendance/policies/${orgPolicy.id}/revisions`,
          { mode: 'TIMED', rules: timed(800), reason: 'Synthetic', ...payload },
          randomUUID(),
        );
      problem(
        await revise({ version: current.version - 1, effectiveFrom: d(20) }),
        409,
        'CONFLICT',
      );
      problem(await revise({ version: current.version, effectiveFrom: d(10) }), 409, 'CONFLICT');
      problem(
        await revise({ version: current.version, effectiveFrom: TODAY }),
        400,
        'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
      );
    });

    it('binding replacement is append-only and preserves history', async () => {
      const before = await service.resolvePolicy(assignments.pHifdh, d(5));
      expect(before.policyId).toBe(positionPolicy.id);
      const current = (
        await prisma.$queryRaw<{ id: string; version: number }[]>`
        SELECT id, version FROM attendance_policy_bindings
        WHERE level = 'POSITION' AND target_id = ${positions.teacher}::uuid AND effective_to IS NULL`
      )[0]!;
      const replace = (payload: object) =>
        call(owner)('patch', `/attendance/policy-bindings/${current.id}`, {
          reason: 'Synthetic replacement',
          ...payload,
        });
      problem(
        await replace({ version: 1, policyId: programPolicy.id, effectiveFrom: d(3) }),
        409,
        'POLICY_BINDING_CONFLICT',
      );
      problem(
        await replace({ version: 1, policyId: programPolicy.id, effectiveFrom: TODAY }),
        400,
        'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
      );
      const successor = body(
        await replace({ version: 1, policyId: programPolicy.id, effectiveFrom: d(6) }),
        200,
        (v) => attendancePolicyBindingSchema.parse(v),
      );
      expect(successor).toMatchObject({
        supersedesId: current.id,
        effectiveFrom: d(6),
        effectiveTo: null,
        version: 1,
      });
      problem(
        await replace({ version: 1, policyId: orgPolicy.id, effectiveFrom: d(8) }),
        409,
        'POLICY_BINDING_CONFLICT',
      );
      const chain = await prisma.$queryRaw<
        { policy_id: string; from: string; to: string | null; version: number }[]
      >`
        SELECT policy_id, effective_from::text AS from, effective_to::text AS to, version
        FROM attendance_policy_bindings WHERE level = 'POSITION' AND target_id = ${positions.teacher}::uuid
        ORDER BY effective_from`;
      expect(chain).toEqual([
        { policy_id: positionPolicy.id, from: d(3), to: d(5), version: 2 },
        { policy_id: programPolicy.id, from: d(6), to: null, version: 1 },
      ]);
      expect((await service.resolvePolicy(assignments.pHifdh, d(5))).policyId).toBe(
        positionPolicy.id,
      );
      expect((await service.resolvePolicy(assignments.pHifdh, d(6))).policyId).toBe(
        programPolicy.id,
      );
    });

    it('archived policies keep resolving historically but cannot be revised or bound', async () => {
      await prisma.$executeRaw`UPDATE attendance_policies SET status = 'ARCHIVED', version = version + 1 WHERE id = ${positionPolicy.id}::uuid`;
      expect((await service.resolvePolicy(assignments.pHifdh, d(5))).policyId).toBe(
        positionPolicy.id,
      );
      const fresh = body(
        await call(owner)('get', `/attendance/policies/${positionPolicy.id}`),
        200,
        (v) => attendancePolicySchema.parse(v),
      );
      expect(fresh.status).toBe('ARCHIVED');
      problem(
        await call(owner)(
          'post',
          `/attendance/policies/${positionPolicy.id}/revisions`,
          {
            version: fresh.version,
            mode: 'PRESENCE',
            rules: presence(),
            effectiveFrom: d(30),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        409,
        'POLICY_NOT_ACTIVE',
      );
      problem(
        await call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: positionPolicy.id,
            level: 'POSITION',
            targetId: positions.imam,
            effectiveFrom: d(30),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        409,
        'POLICY_NOT_ACTIVE',
      );
    });

    it('a binding cannot start before its policy takes effect', async () => {
      const later = await createPolicy('TIMED', timed(960), d(40));
      problem(
        await call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: later.id,
            level: 'POSITION',
            targetId: positions.imam,
            effectiveFrom: d(39),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        409,
        'CONFLICT',
      );
    });

    it('batched resolution equals individual resolution for every assignment and date', async () => {
      const batched = await service.resolveForPerson(personP, d(-1), d(25));
      expect(batched.size).toBe(2 * 27);
      for (const [key, outcome] of batched) {
        const [assignmentId, date] = key.split('|') as [string, string];
        let single: unknown;
        try {
          single = { ok: true, resolution: await service.resolvePolicy(assignmentId, date) };
        } catch (error) {
          single = { ok: false, code: (error as { code: string }).code };
        }
        expect(outcome.ok ? outcome : { ok: false, code: outcome.code }, key).toEqual(single);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('historical assignment context (Owner instruction §3; Batch 4.1A H1–H2)', () => {
    it('a transfer applies from its recorded instant: earlier dates keep the old program, the transfer day is ambiguous, later dates use the new program; an ASSIGNMENT binding still resolves', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const a = await w.assignment(owner, e.id, {
        positionId: positions.imam,
        programId: programs.school,
        startDate: d(-30),
      });
      const before = await service.resolvePolicy(a.id, d(12));
      expect(before).toMatchObject({ level: 'PROGRAM', targetId: programs.school });
      const moved = await w.call(owner, 'patch', `/assignments/${a.id}`, {
        version: a.version,
        programId: programs.hifdh,
        reason: 'Synthetic transfer',
      });
      expect(moved.status, moved.text.slice(0, 300)).toBe(200);
      // H2: today contains both contexts.
      const p = problem(await resolve(owner, a.id, TODAY), 409, 'POLICY_CONTEXT_UNRELIABLE');
      expect(p.attendancePolicyDiagnostic?.cause).toBe('ASSIGNMENT_CONTEXT_CHANGED');
      // H1: before the transition instant the old program applies (never the current one);
      // yesterday's context is reliable (no binding was in force yet, so it is unresolved).
      expect(await service.contextAt(a.id, new Date(clock.now().getTime() - 1))).toMatchObject({
        kind: 'KNOWN',
        programId: programs.school,
      });
      await expect(service.resolvePolicy(a.id, d(-1))).rejects.toMatchObject({
        code: 'POLICY_UNRESOLVED',
      });
      // After it, the school binding no longer applies.
      const after = await service.resolvePolicy(a.id, d(12));
      expect(after.targetId).not.toBe(programs.school);
      // An assignment inserted outside the API gets its creation context from the trigger.
      const raw = await prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
        SELECT gen_random_uuid(), engagement_id, person_id, position_id, program_id, start_date, now()
        FROM assignments WHERE id = ${a.id}::uuid RETURNING id`;
      expect((await service.resolvePolicy(raw[0]!.id, d(12))).targetId).toBe(after.targetId);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('resolution authorization (scope, age protection, SELF, historical access)', () => {
    it('a PROGRAM reader resolves only covered assignments; the minor needs read_minors', async () => {
      expect((await resolve(schoolReader, assignments.pSchool, d(2))).status).toBe(200);
      problem(await resolve(schoolReader, assignments.pHifdh, d(2)), 404, 'NOT_FOUND');
      problem(await resolve(schoolReader, assignments.mSchool, d(2)), 404, 'NOT_FOUND');
      const minorsRole = await customRole(
        app,
        'School minors reader',
        ['attendance.read', 'workforce.read', 'workforce.read_minors'],
        ['PROGRAM'],
      );
      const minorsReader = await scopedActor(
        app,
        'School minors reader',
        minorsRole,
        'PROGRAM',
        programs.school,
      );
      expect((await resolve(minorsReader, assignments.mSchool, d(2))).status).toBe(200);
      problem(await resolve(schoolReader, randomUUID(), d(2)), 404, 'NOT_FOUND');
    });

    it('SELF resolves only the employee’s own assignments', async () => {
      expect((await resolve(employee, assignments.pSchool, d(2))).status).toBe(200);
      problem(await resolve(employee, assignments.other, d(2)), 403, 'FORBIDDEN');
    });

    it('historical access survives the end of an assignment but not the loss of the grant', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const a = await w.assignment(owner, e.id, {
        positionId: positions.teacher,
        programId: programs.school,
        startDate: d(-30),
        endDate: d(5),
      });
      const role = await customRole(
        app,
        'Revocable school reader',
        ['attendance.read', 'workforce.read'],
        ['PROGRAM'],
      );
      const original = clock.now().getTime();
      clock.advance(30 * 86_400_000); // the assignment ended 25 days ago
      try {
        const reader = await scopedActor(app, 'Revocable reader', role, 'PROGRAM', programs.school);
        expect((await resolve(reader, a.id, d(4))).status).toBe(200);
        await prisma.$executeRaw`UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = ${reader.user.id}::uuid`;
        problem(await resolve(reader, a.id, d(4)), 403, 'FORBIDDEN');
      } finally {
        clock.advance(original - clock.now().getTime());
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('database invariants (AI7, AI8, AI21) and history protection', () => {
    let db: Awaited<ReturnType<typeof connect>>;
    beforeAll(async () => {
      db = await connect(scratch.url);
    });
    afterAll(async () => {
      await db.end();
    });
    const fails = async (sql: string, params: unknown[], code: string | RegExp) => {
      const error = await db.query(sql, params).then(
        () => null,
        (e: { code?: string; message?: string }) => e,
      );
      expect(error, sql).not.toBeNull();
      if (typeof code === 'string') expect(error?.code, error?.message).toBe(code);
      else expect(error?.message).toMatch(code);
    };

    it('revisions are immutable and never deleted; policies are never deleted', async () => {
      const rev = (
        await prisma.$queryRaw<
          { id: string; policy_id: string }[]
        >`SELECT id, policy_id FROM attendance_policy_revisions LIMIT 1`
      )[0]!;
      await fails(
        `UPDATE attendance_policy_revisions SET rules = '{}'::jsonb WHERE id = $1`,
        [rev.id],
        '42501',
      );
      await fails(
        `UPDATE attendance_policy_revisions SET effective_from = effective_from + 1 WHERE id = $1`,
        [rev.id],
        '42501',
      );
      await fails(`DELETE FROM attendance_policy_revisions WHERE id = $1`, [rev.id], '42501');
      await fails(`DELETE FROM attendance_policies WHERE id = $1`, [rev.policy_id], '42501');
      await fails(`TRUNCATE attendance_policy_bindings`, [], '42501');
      await fails(
        `UPDATE attendance_policies SET name = 'Renamed' || id WHERE id = $1`,
        [rev.policy_id],
        '42501',
      );
    });

    it('historical bindings cannot be mutated; a binding is closed only once', async () => {
      const closed = (
        await prisma.$queryRaw<
          { id: string }[]
        >`SELECT id FROM attendance_policy_bindings WHERE effective_to IS NOT NULL LIMIT 1`
      )[0]!;
      await fails(
        `UPDATE attendance_policy_bindings SET policy_id = policy_id WHERE id = $1`,
        [closed.id],
        '42501',
      );
      await fails(
        `UPDATE attendance_policy_bindings SET target_id = gen_random_uuid() WHERE id = $1`,
        [closed.id],
        '42501',
      );
      await fails(
        `UPDATE attendance_policy_bindings SET effective_to = effective_to + 1, version = 2 WHERE id = $1`,
        [closed.id],
        '42501',
      );
    });

    it('overlapping or gapped revisions and duplicate numbers are refused', async () => {
      const p = await createPolicy('TIMED', timed(960), d(50));
      const insert = (revision: number, from: string) =>
        `INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
         VALUES (gen_random_uuid(), '${p.id}', ${revision}, DATE '${from}', 'TIMED', '{}'::jsonb, 'x', '${owner.user.id}')`;
      await fails(insert(1, d(60)), [], /revision|duplicate key/);
      await fails(insert(2, d(60)), [], /without a gap or overlap/);
      await fails(insert(3, d(60)), [], /without a gap or overlap/);
      // Closing a revision without a successor fails at commit.
      await fails(
        `UPDATE attendance_policy_revisions SET effective_to = DATE '${d(70)}' WHERE policy_id = '${p.id}'`,
        [],
        /contiguous|only the latest open-ended/,
      );
      await fails(
        `UPDATE attendance_policy_revisions SET effective_to = DATE '${d(40)}' WHERE policy_id = '${p.id}'`,
        [],
        '23514',
      );
    });

    it('overlapping bindings, DEPARTMENT, invalid targets and gaps are refused by the database', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1));
      const insert = (level: string, target: string, from: string, extra = '') =>
        `INSERT INTO attendance_policy_bindings (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id${extra ? ', supersedes_id' : ''})
         VALUES (gen_random_uuid(), gen_random_uuid(), '${p.id}', '${level}', '${target}', DATE '${from}', 'x', '${owner.user.id}'${extra})`;
      await fails(insert('DEPARTMENT', programs.hifdh, d(5)), [], /reserved, inactive/);
      await fails(insert('ORGANIZATION', programs.hifdh, d(5)), [], '23503');
      await fails(insert('PROGRAM', randomUUID(), d(5)), [], '23503');
      await fails(insert('ASSIGNMENT', positions.teacher, d(5)), [], '23503');
      // The organization target already has an open binding: overlap or chain break.
      await fails(
        insert('ORGANIZATION', orgId, d(5)),
        [],
        /replace the target|overlap|conflicting key/,
      );
      await fails(
        insert('PROGRAM', programs.school, d(30)),
        [],
        /replace the target|overlap|conflicting key/,
      );
    });

    it('review fixes: invalid stored rules fail closed; uppercase target ids lock and store lowercase; minors’ assignment bindings are hidden', async () => {
      // A revision written outside the API with rules that do not fit its mode is never used.
      const p = await createPolicy('TIMED', timed(960), d(1));
      const target = await w.position(owner, `Invalid rules position ${w.letters()}`);
      const person = await w.person(owner);
      const e = await w.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-10) });
      const a = await w.assignment(owner, e.id, {
        positionId: target,
        programId: programs.hifdh,
        startDate: d(-10),
      });
      await bind(p.id, 'POSITION', target.toUpperCase(), d(2));
      expect(
        await prisma.$queryRaw`SELECT target_id::text AS t FROM attendance_policy_bindings WHERE target_id = ${target}::uuid`,
      ).toEqual([{ t: target }]);
      // One simple-protocol call is one transaction: the commit-time chain check sees both rows.
      await db.query(
        `UPDATE attendance_policy_revisions SET effective_to = DATE '${d(19)}' WHERE policy_id = '${p.id}';
         INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
         VALUES (gen_random_uuid(), '${p.id}', 2, DATE '${d(20)}', 'TIMED', '{"rounding":"NEAREST"}'::jsonb, 'x', '${owner.user.id}')`,
      );
      expect((await service.resolvePolicy(a.id, d(19))).policyId).toBe(p.id);
      const invalid = problem(await resolve(owner, a.id, d(20)), 409, 'POLICY_UNRESOLVED');
      expect(invalid.attendancePolicyDiagnostic?.cause).toBe('INVALID_STORED_RULES');
      const shown = body(await call(owner)('get', `/attendance/policies/${p.id}`), 200, (v) =>
        attendancePolicySchema.parse(v),
      );
      expect(shown.revisions.map((r) => [r.revision, r.rulesValid, r.rules === null])).toEqual([
        [1, true, false],
        [2, false, true],
      ]);
      // Minors' assignment overrides: hidden from organization readers without read_minors.
      const minorPolicy = await createPolicy('TIMED', timed(960), d(1));
      await bind(minorPolicy.id, 'ASSIGNMENT', assignments.mSchool, d(2));
      const plainReader = await actorWithPermissions(
        app,
        ['attendance.read', 'workforce.read'],
        'Synthetic plain reader',
      );
      const seen = body(
        await call(plainReader)('get', `/attendance/policies/${minorPolicy.id}`),
        200,
        (v) => attendancePolicySchema.parse(v),
      );
      expect(seen.bindings).toEqual([]);
      // Every other response that carries bindings hides them too (re-review R1), and binding
      // writes treat a protected Person's assignment like a missing one (re-review R2).
      const minorsHidden = await actorWithPermissions(
        app,
        ['attendance.read', 'workforce.read', 'attendance.policies.manage'],
        'Synthetic policy manager without minors',
      );
      const revised = body(
        await call(minorsHidden)(
          'post',
          `/attendance/policies/${minorPolicy.id}/revisions`,
          {
            version: minorPolicy.version,
            mode: 'TIMED',
            rules: timed(900),
            effectiveFrom: d(30),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        201,
        (v) => attendancePolicySchema.parse(v),
      );
      expect(revised.bindings).toEqual([]);
      const probe = problem(
        await call(minorsHidden)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: minorPolicy.id,
            level: 'ASSIGNMENT',
            targetId: assignments.mSchool,
            effectiveFrom: d(40),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        400,
        'VALIDATION_FAILED',
      );
      expect(probe.detail).toBe('No such assignment.');
      expect(
        problem(
          await call(minorsHidden)(
            'post',
            '/attendance/policy-bindings',
            {
              policyId: minorPolicy.id,
              level: 'ASSIGNMENT',
              targetId: randomUUID(),
              effectiveFrom: d(40),
              reason: 'Synthetic',
            },
            randomUUID(),
          ),
          400,
          'VALIDATION_FAILED',
        ).detail,
      ).toBe(probe.detail);
      const hiddenBinding = (
        await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM attendance_policy_bindings WHERE target_id = ${assignments.mSchool}::uuid AND effective_to IS NULL`
      )[0]!;
      problem(
        await call(minorsHidden)('patch', `/attendance/policy-bindings/${hiddenBinding.id}`, {
          version: 1,
          policyId: minorPolicy.id,
          effectiveFrom: d(40),
          reason: 'Synthetic',
        }),
        404,
        'NOT_FOUND',
      );
      // The list shows an invalid stored revision as invalid.
      const listed = body(await call(owner)('get', '/attendance/policies?limit=200'), 200, (v) =>
        attendancePolicyListResponseSchema.parse(v),
      );
      expect(listed.items.find((x) => x.id === p.id)?.latestRevision).toMatchObject({
        rulesValid: false,
        rules: null,
      });
      // Uppercase ids: the organization id is normalized (a conflict, not a refusal) and an
      // uppercase assignment id is stored lowercase.
      problem(
        await call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: p.id,
            level: 'ORGANIZATION',
            targetId: orgId.toUpperCase(),
            effectiveFrom: d(40),
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        409,
        'POLICY_BINDING_CONFLICT',
      );
      expect((await bind(p.id, 'ASSIGNMENT', a.id.toUpperCase(), d(25))).targetId).toBe(a.id);
      const full = body(
        await call(owner)('get', `/attendance/policies/${minorPolicy.id}`),
        200,
        (v) => attendancePolicySchema.parse(v),
      );
      expect(full.bindings.map((b) => b.targetId)).toEqual([assignments.mSchool]);
    });

    it('the invariant view is empty after all operations', async () => {
      expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('concurrency (CONCURRENCY-AND-INVARIANTS §3; AI7, AI8)', () => {
    it('two revisions against the same version: exactly one succeeds, numbers stay sequential', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1));
      const revise = (from: string) =>
        call(owner)(
          'post',
          `/attendance/policies/${p.id}/revisions`,
          {
            version: p.version,
            mode: 'TIMED',
            rules: timed(900),
            effectiveFrom: from,
            reason: 'Synthetic race',
          },
          randomUUID(),
        );
      const results = await Promise.all([revise(d(20)), revise(d(21))]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const numbers = await prisma.$queryRaw<{ revision: number; to: string | null }[]>`
        SELECT revision, effective_to::text AS to FROM attendance_policy_revisions WHERE policy_id = ${p.id}::uuid ORDER BY revision`;
      expect(numbers.map((n) => n.revision)).toEqual([1, 2]);
      expect(numbers[1]?.to).toBeNull();
    });

    it('barrier: a held policy row lock serializes revision writers deterministically', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1));
      const holder = await connect(scratch.url);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM attendance_policies WHERE id = $1 FOR UPDATE', [p.id]);
        const revise = (from: string) =>
          call(owner)(
            'post',
            `/attendance/policies/${p.id}/revisions`,
            {
              version: p.version,
              mode: 'TIMED',
              rules: timed(900),
              effectiveFrom: from,
              reason: 'Synthetic barrier',
            },
            randomUUID(),
          );
        // Deterministic: the first request is observed waiting on the held lock before the second starts
        // (4.1A: previously both lazy requests started only after the lock was released, so the
        // order was a race).
        const waiting = async (n: number) => {
          for (let i = 0; i < 200; i++) {
            const r = await holder.query<{ n: string }>(
              `SELECT count(*) AS n FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
            );
            if (Number(r.rows[0]?.n) >= n) return;
            await new Promise((r2) => setTimeout(r2, 25));
          }
          throw new Error(`expected ${n} waiting writers`);
        };
        // supertest sends only when awaited: `.then` starts each request now.
        const first = revise(d(30)).then((r) => r);
        await waiting(1);
        // The first writer is queued on the row lock ahead of the second, whatever the second
        // waits on; the short pause only lets the second request start.
        const second = revise(d(31)).then((r) => r);
        await new Promise((r) => setTimeout(r, 150));
        await holder.query('COMMIT');
        const [a, b] = await Promise.all([first, second]);
        expect([a.status, b.status]).toEqual([201, 409]);
      } finally {
        await holder.end();
      }
    });

    it('concurrent first bindings of one target: one binding, one POLICY_BINDING_CONFLICT', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1));
      const target = await w.position(owner, `Race position ${w.letters()}`);
      const create = () =>
        call(owner)(
          'post',
          '/attendance/policy-bindings',
          {
            policyId: p.id,
            level: 'POSITION',
            targetId: target,
            effectiveFrom: d(2),
            reason: 'Synthetic race',
          },
          randomUUID(),
        );
      const results = await Promise.all([create(), create(), create()]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      expect(
        await prisma.$queryRaw`SELECT count(*)::int AS n FROM attendance_policy_bindings WHERE target_id = ${target}::uuid`,
      ).toEqual([{ n: 1 }]);
    });

    it('concurrent replacements of one binding: exactly one successor', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1));
      const target = await w.position(owner, `Race position ${w.letters()}`);
      const b = await bind(p.id, 'POSITION', target, d(2));
      const replace = (from: string) =>
        call(owner)('patch', `/attendance/policy-bindings/${b.id}`, {
          version: 1,
          policyId: p.id,
          effectiveFrom: from,
          reason: 'Synthetic race',
        });
      const results = await Promise.all([replace(d(10)), replace(d(11))]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(
        await prisma.$queryRaw`SELECT count(*)::int AS n FROM attendance_policy_bindings WHERE target_id = ${target}::uuid`,
      ).toEqual([{ n: 2 }]);
      expect(await prisma.$queryRaw`SELECT * FROM attendance_invariant_violations`).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('AT40 (4.1 part): audit integrity and the DEVICE actor stage', () => {
    it('every policy write is audited with the user actor, subject and reason', async () => {
      const p = await createPolicy('TIMED', timed(960), d(1), admin);
      const events = await prisma.auditEvent.findMany({
        where: { subjectType: 'attendance_policy', subjectId: p.id },
        select: {
          action: true,
          actorType: true,
          actorUserId: true,
          reason: true,
          actorDeviceId: true,
        },
      });
      expect(events).toEqual([
        {
          action: 'attendance.policy.created',
          actorType: 'USER',
          actorUserId: admin.user.id,
          reason: 'Synthetic test policy',
          actorDeviceId: null,
        },
      ]);
      const actions = await prisma.$queryRaw<{ action: string }[]>`
        SELECT DISTINCT action FROM audit_events WHERE action LIKE 'attendance.%' ORDER BY 1`;
      expect(actions.map((a) => a.action)).toEqual([
        'attendance.policy.created',
        'attendance.policy.revised',
        'attendance.policy_binding.created',
        'attendance.policy_binding.replaced',
      ]);
    });

    it('audit reasons are redacted like stored reasons', async () => {
      const res = await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Redacted ${w.letters()}`,
          reason: 'Setup by operator password=Op3rator!',
          revision: { mode: 'TIMED', rules: timed(), effectiveFrom: d(1) },
        },
        randomUUID(),
      );
      const created = body(res, 201, (v) => attendancePolicySchema.parse(v));
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { subjectType: 'attendance_policy', subjectId: created.id },
        select: { reason: true },
      });
      expect(event.reason).toBe('Setup by operator password=[REDACTED]');
      expect(created.latestRevision.reason).toBe('Setup by operator password=[REDACTED]');
    });

    it('a failed audit write rolls the policy back', async () => {
      const audit = app.get(AuditService);
      const spy = vi
        .spyOn(audit, 'record')
        .mockRejectedValueOnce(new Error('synthetic audit outage'));
      const name = `Rolled back ${w.letters()}`;
      try {
        const res = await call(owner)(
          'post',
          '/attendance/policies',
          {
            name,
            reason: 'Synthetic',
            revision: { mode: 'TIMED', rules: timed(), effectiveFrom: d(1) },
          },
          randomUUID(),
        );
        expect(res.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
      expect(
        await prisma.$queryRaw`SELECT count(*)::int AS n FROM attendance_policies WHERE name = ${name}::citext`,
      ).toEqual([{ n: 0 }]);
    });

    it('a DEVICE audit actor must be a registered device (staged in 4.1, referenced since 4.2); existing actors still work', async () => {
      await expect(
        prisma.$executeRaw`INSERT INTO audit_events (id, actor_type, actor_device_id, action, outcome, source)
          VALUES (gen_random_uuid(), 'DEVICE', gen_random_uuid(), 'attendance.device.probe', 'SUCCESS', 'SYSTEM')`,
      ).rejects.toThrow(/audit_events_actor_device_id_fkey|foreign key/);
      await expect(
        prisma.$executeRaw`INSERT INTO audit_events (id, actor_type, actor_user_id, actor_device_id, action, outcome, source)
          VALUES (gen_random_uuid(), 'USER', ${owner.user.id}::uuid, gen_random_uuid(), 'attendance.device.probe', 'SUCCESS', 'SYSTEM')`,
      ).rejects.toThrow(/audit_events_actor_check|check constraint/);
      await expect(
        app.get(AuditService).record({
          action: 'attendance.device.probe',
          actor: { type: 'DEVICE', deviceId: randomUUID() } as never,
        }),
      ).rejects.toThrow();
      const ok = await app.get(AuditService).record({
        action: 'attendance.device.probe',
        actor: { type: 'SYSTEM', label: 'synthetic' },
      });
      expect(ok.id).toBeTruthy();
    });

    it('policy lists page by id', async () => {
      const page = body(await call(owner)('get', '/attendance/policies?limit=2'), 200, (v) =>
        attendancePolicyListResponseSchema.parse(v),
      );
      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toBe(page.items[1]?.id);
      const next = body(
        await call(owner)('get', `/attendance/policies?limit=200&cursor=${page.nextCursor}`),
        200,
        (v) => attendancePolicyListResponseSchema.parse(v),
      );
      expect(next.items.every((p) => p.id > page.nextCursor!)).toBe(true);
    });
  });
});
