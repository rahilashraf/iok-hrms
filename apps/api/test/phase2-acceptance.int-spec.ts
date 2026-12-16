import type { INestApplication } from '@nestjs/common';
import {
  documentVersionListResponseSchema,
  mfaChallengeResponseSchema,
  workforceDocumentSchema,
  personListResponseSchema,
  personQualificationSchema,
  qualificationListResponseSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { documentClient, syntheticPdf } from './support/documents.js';
import { workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.13: acceptance assertions that the earlier batch suites covered only in part
 * (TEST-AND-ACCEPTANCE-PLAN §3), through the real API and PostgreSQL:
 *
 * - A5: no pay, rate or compensation field in any workforce response (not only no column);
 * - A7: a volunteer with no account is fully manageable, including general supervision;
 * - A14: the plan's exact sequence (verify, clock past expiry, correct the expiry, re-verify) and
 *   "the Person cannot verify" for qualifications;
 * - A16: two Admins editing one Person at once;
 * - A17: PROGRAM and ASSIGNED_PEOPLE grants require MFA at sign-in; SELF-only does not;
 * - A18: no payroll, scheduling, attendance, leave or compensation table or column.
 *
 * A controlled clock drives the organization's date (it starts on 2027-01-10 in Toronto).
 */
describe('Phase 2 acceptance gaps (PostgreSQL)', () => {
  const clock = new ManualClock(Date.UTC(2027, 0, 10, 15, 0, 0));
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;
  let program: string;
  let position: string;

  const again = async (actor: Actor): Promise<Actor> => ({
    user: actor.user,
    session: await signIn(app, actor.user),
  });

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock, documentStore: new MemoryDocumentStore() },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (acceptance)');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin (acceptance)');
    program = await w.program(owner);
    position = await w.position(owner);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** Every key in a JSON value, recursively. */
  function keys(value: unknown, out: Set<string> = new Set()): Set<string> {
    if (Array.isArray(value)) for (const v of value) keys(v, out);
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        out.add(k);
        keys(v, out);
      }
    }
    return out;
  }
  const PAY_KEY =
    /(pay|wage|salary|rate|compensation|hourly|earning|stipend|payroll|sin\b|bank|timesheet|attendance|shift)/i;

  it('A5: supply work and employment responses carry no pay, rate or compensation field', async () => {
    const person = await w.person(owner);
    const employment = await w.engagement(admin, person, {
      kind: 'EMPLOYMENT',
      startDate: '2026-09-01',
    });
    const temporary = await w.engagement(admin, person, {
      kind: 'TEMPORARY_PAID',
      startDate: '2026-09-01',
    });
    await w.assignment(admin, employment.id, {
      kind: 'SUPPLY_POOL',
      positionId: position,
      programId: program,
      startDate: '2026-09-01',
    });
    await w.assignment(admin, temporary.id, {
      kind: 'SUPPLY_POOL',
      positionId: position,
      programId: program,
      startDate: '2026-09-01',
    });
    const seen = new Set<string>();
    for (const path of [
      `/people/${person}`,
      `/people/${person}/engagements`,
      `/engagements/${employment.id}`,
      `/engagements/${temporary.id}`,
      `/assignments?programId=${program}&pageSize=100`,
      `/people?pageSize=100`,
      `/people/${person}/history`,
    ]) {
      const res = w.ok(await w.call(owner, 'get', path), 200);
      keys(res.body, seen);
    }
    expect(seen.size).toBeGreaterThan(20);
    expect([...seen].filter((k) => PAY_KEY.test(k))).toEqual([]);
  });

  it('A7: a volunteer without an account is fully manageable, with general supervision', async () => {
    const supervisor = await w.person(owner);
    const supervisorEngagement = await w.engagement(admin, supervisor, {
      kind: 'EMPLOYMENT',
      startDate: '2026-09-01',
    });
    await w.assignment(admin, supervisorEngagement.id, {
      positionId: position,
      programId: program,
      startDate: '2026-09-01',
    });
    const volunteer = await w.person(owner);
    const engagement = await w.engagement(admin, volunteer, {
      kind: 'VOLUNTEER',
      startDate: '2026-09-01',
    });
    expect(engagement.legalEmployer).toBeNull();
    const assignment = await w.assignment(admin, engagement.id, {
      positionId: position,
      programId: program,
      startDate: '2026-09-01',
    });
    expect(assignment.status).toBe('ACTIVE');
    // General (person-level) supervision needs organization scope (P40): the Owner creates it.
    w.ok(
      await w.call(owner, 'post', `/people/${volunteer}/supervision`, {
        supervisorPersonId: supervisor,
        kind: 'PRIMARY',
        startDate: '2026-09-01',
        reason: 'Synthetic volunteer coordinator',
      }),
      201,
    );
    const supervision = w.ok(await w.call(owner, 'get', `/people/${volunteer}/supervision`), 200)
      .body as { asSupervisee: { general: { supervisor: { personId: string } }[] } };
    expect(supervision.asSupervisee.general.map((s) => s.supervisor.personId)).toEqual([
      supervisor,
    ]);
    // No user row exists for the volunteer, and the directory says so.
    expect(await prisma.user.count({ where: { personId: volunteer } })).toBe(0);
    const detail = w.ok(await w.call(owner, 'get', `/people/${volunteer}`), 200).body as {
      legalFamilyName: string;
      account: { hasAccount: boolean; user?: unknown };
    };
    expect(detail.account.hasAccount).toBe(false);
    expect(detail.account.user).toBeUndefined();
    const unlinked = personListResponseSchema.parse(
      w.ok(
        await w.call(
          owner,
          'get',
          `/people?hasAccount=false&q=${detail.legalFamilyName}&pageSize=100`,
        ),
        200,
      ).body,
    );
    expect(unlinked.items.find((p) => p.id === volunteer)?.hasAccount).toBe(false);
  });

  describe('A14: the plan sequence for qualification history', () => {
    let person: string;
    let type: string;
    let verifier: Actor;
    let recorder: Actor;
    let qualificationId: string;

    beforeAll(async () => {
      recorder = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read', 'documents.manage'],
        'Synthetic HR recorder (A14)',
      );
      verifier = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read', 'documents.verify'],
        'Synthetic HR Officer (A14)',
      );
      person = await w.person(owner);
      type = (
        w.ok(
          await w.call(owner, 'post', '/organization/qualification-types', {
            name: `First Aid ${w.letters()}`,
            requiresExpiry: true,
          }),
          201,
        ).body as { id: string }
      ).id;
    });

    const current = async () =>
      qualificationListResponseSchema
        .parse(w.ok(await w.call(owner, 'get', `/people/${person}/qualifications`), 200).body)
        .items.find((q) => q.id === qualificationId);

    it('records First Aid (expires 2027-01-31); the HR Officer verifies version 1', async () => {
      const created = personQualificationSchema.parse(
        w.ok(
          await w.call(recorder, 'post', `/people/${person}/qualifications`, {
            qualificationTypeId: type,
            issuer: 'Synthetic First Aid Council',
            issuedOn: '2024-01-31',
            expiresOn: '2027-01-31',
          }),
          201,
        ).body,
      );
      qualificationId = created.id;
      w.ok(
        await w.call(verifier, 'post', `/qualifications/${qualificationId}/verifications`, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'ORIGINAL_SIGHTED',
        }),
        201,
      );
      expect((await current())?.currentVerification?.decision).toBe('VERIFIED');
    });

    it('the recorder and the Person themself cannot verify it', async () => {
      const path = `/qualifications/${qualificationId}/verifications`;
      const body = { qualificationVersion: 1, decision: 'REJECTED', method: 'OTHER', note: 'x' };
      // This recorder holds no verify permission at all (a permission refusal). The recorder who
      // also holds documents.verify is refused as separation of duties in qualifications.int-spec
      // ("verification needs the current version, separation of duties and same-person evidence").
      w.problem(await w.call(recorder, 'post', path, body), 403, 'FORBIDDEN');
      // The Person, linked to an account that does hold documents.verify, is refused as
      // self-verification (separation of duties).
      const self = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read', 'documents.verify'],
        'Synthetic Person with verify (A14)',
      );
      await prisma.user.update({ where: { id: self.user.id }, data: { personId: person } });
      const refused = w.problem(await w.call(self, 'post', path, body), 403, 'FORBIDDEN');
      // Refused as separation of duties (not for lack of permission: it holds documents.verify).
      expect(refused.detail).toMatch(/your own/);
      expect((await current())?.verifications).toHaveLength(1);
    });

    it('the clock moves past expiry: EXPIRED, and the version 1 decision keeps its expiry', async () => {
      clock.advance(22 * 86_400_000); // 2027-02-01
      owner = await again(owner);
      verifier = await again(verifier);
      recorder = await again(recorder);
      const q = await current();
      expect(q?.expiryState).toBe('EXPIRED');
      expect(q?.verifications.map((v) => [v.qualificationVersion, v.expiresOnAtDecision])).toEqual([
        [1, '2027-01-31'],
      ]);
    });

    it('correcting the expiry creates version 2, UNVERIFIED; re-verification is tied to version 2', async () => {
      const corrected = personQualificationSchema.parse(
        w.ok(
          await w.call(recorder, 'patch', `/qualifications/${qualificationId}`, {
            version: 1,
            reason: 'Expiry date misread from the certificate (synthetic)',
            expiresOn: '2028-01-31',
          }),
          200,
        ).body,
      );
      expect(corrected.version).toBe(2);
      expect(corrected.currentVerification).toBeNull();
      // Verifying against version 1 now is stale.
      w.problem(
        await w.call(verifier, 'post', `/qualifications/${qualificationId}/verifications`, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(verifier, 'post', `/qualifications/${qualificationId}/verifications`, {
          qualificationVersion: 2,
          decision: 'VERIFIED',
          method: 'ISSUER_CONFIRMED',
        }),
        201,
      );
      const q = await current();
      expect(q?.expiryState).not.toBe('EXPIRED');
      expect(q?.currentVerification?.qualificationVersion).toBe(2);
      // The first decision remains, tied to version 1 with its expiry at decision time.
      expect(
        q?.verifications.map((v) => [v.qualificationVersion, v.decision, v.expiresOnAtDecision]),
      ).toEqual([
        [2, 'VERIFIED', '2028-01-31'],
        [1, 'VERIFIED', '2027-01-31'],
      ]);
      const revisions = await prisma.personQualificationRevision.findMany({
        where: { qualificationId },
        orderBy: { version: 'asc' },
      });
      expect(revisions.map((r) => [r.version, r.changeKind])).toEqual([
        [1, 'created'],
        [2, 'corrected'],
      ]);
    });
  });

  it('A16: two Admins editing the same Person version at once: exactly one wins, the other gets 409', async () => {
    const second = await actorWith(app, ['ADMIN'], 'Synthetic second Admin (acceptance)');
    admin = await again(admin);
    const person = await w.person(owner);
    const results = await Promise.all(
      [admin, second].map((actor, i) =>
        w.call(actor, 'patch', `/people/${person}`, {
          version: 1,
          preferredName: `Edit${'ab'[i]}`,
          reason: 'Concurrent synthetic edit',
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('A17: PROGRAM and ASSIGNED_PEOPLE grants require MFA at sign-in; SELF-only does not', async () => {
    const role = await prisma.role.create({
      data: {
        name: `Acceptance scoped reader ${w.letters()}`,
        kind: 'CUSTOM',
        grantableScopes: ['PROGRAM', 'ASSIGNED_PEOPLE'],
        permissions: { create: [{ permissionKey: 'workforce.read' }] },
      },
      select: { id: true },
    });
    const login = (email: string, password: string) =>
      request(httpServer(app)).post('/api/v1/auth/login').send({ email, password });

    const programUser = await createTestUser(app, { displayName: 'Synthetic PROGRAM reader' });
    await grantRole(app, programUser.id, { id: role.id }, 'PROGRAM', { scopeId: program });
    const programLogin = await login(programUser.email, programUser.password);
    expect(programLogin.status).toBe(202);
    expect(mfaChallengeResponseSchema.parse(programLogin.body).mfaChallenge.purpose).toBe('ENROLL');

    const anchor = await w.person(owner);
    const supervisorUser = await createTestUser(app, { displayName: 'Synthetic supervisor' });
    await prisma.user.update({ where: { id: supervisorUser.id }, data: { personId: anchor } });
    await grantRole(app, supervisorUser.id, { id: role.id }, 'ASSIGNED_PEOPLE', {
      scopeId: anchor,
    });
    const supervisorLogin = await login(supervisorUser.email, supervisorUser.password);
    expect(supervisorLogin.status).toBe(202);
    expect(mfaChallengeResponseSchema.parse(supervisorLogin.body).mfaChallenge.purpose).toBe(
      'ENROLL',
    );

    const employee = await createTestUser(app, { displayName: 'Synthetic employee' });
    await grantRole(app, employee.id, 'EMPLOYEE');
    expect((await login(employee.email, employee.password)).status).toBe(200);
  });

  it('A18: no payroll, attendance, leave, compensation or volunteer-hours table or column (core scheduling only from Batch 3.1A)', async () => {
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
    const columns = await prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public'`;
    const forbidden =
      /(payroll|pay_|_pay\b|wage|salary|compensation|hourly|earning|stipend|schedule|shift|attendance|clock_in|clock_out|timesheet|leave_|_leave\b|volunteer_hours|service_hours|ossd)/i;
    // Phase 3, Batch 3.1A (authorized) adds exactly these core scheduling tables; nothing else
    // of a later phase exists, and the scheduling tables hold no pay, attendance or leave data.
    const scheduling = new Set([
      'schedule_templates',
      'schedule_template_revisions',
      'shift_occurrences',
      'shift_occurrence_revisions',
      'schedule_exceptions',
      // Phase 3, Batch 3.2 (authorized): publication history and impact resolutions.
      'schedule_publications',
      'schedule_publication_items',
      'schedule_impact_resolutions',
    ]);
    // Phase 4, Batch 4.1 (authorized): the attendance policy foundation only. No evidence,
    // session, clock or timesheet table exists.
    const attendancePolicy = new Set([
      'attendance_policies',
      'attendance_policy_revisions',
      'attendance_policy_bindings',
      'attendance_invariant_violations',
      // Batch 4.2 (authorized): kiosk identities (attendance numbers and PIN hashes) only; still
      // no attendance evidence, session, clock or timesheet table.
      'attendance_identities',
      'attendance_number_reservations',
      // Batch 4.3A (authorized): raw capture evidence, exceptions, durable recompute requests
      // and stored kiosk responses (with `timed_sessions` and `session_breaks`, whose names the
      // pattern does not match). Still no allocation, attendance-day, timesheet, approval or pay
      // table.
      'attendance_events',
      'attendance_exceptions',
      'attendance_recompute_requests',
      'attendance_request_keys',
      // Batch 4.3B (authorized): PHYSICAL-ONLY attendance days (no allocation, net, paid or
      // approval measure) and aggregate job-run status. Still no allocation, timesheet,
      // approval or pay table.
      'attendance_days',
      'attendance_job_runs',
      // Batch 4.4 (authorized): durable detection progress (aggregate, no Person data).
      // `presence_confirmations` matches no pay or attendance pattern; it carries no duration.
      'attendance_job_watermarks',
      // Batch 4.5A (authorized): derived allocations and assignment-day projections (worked and
      // scheduled durations, no pay, rate, approval or timesheet table).
      'attendance_allocations',
      'attendance_day_assignments',
      // Batch 4.6-min A (authorized): employee correction requests (a proposal and a decision;
      // no duration, pay, approval or timesheet).
      'attendance_correction_requests',
      // Batch 4.6B PR-1 (authorized, OPEN-DECISIONS §0z): assignment-day approval decisions and
      // their append-only revisions (a decision bound to a derivation hash; no pay or duration).
      'attendance_approvals',
      'attendance_approval_revisions',
      // Batch 4.6B PR-2 (authorized): policy recalculation records and the Person-days each one
      // requested (counts and dates; no pay, duration, approval decision or timesheet).
      'attendance_recalculations',
      'attendance_recalculation_days',
      // Phase 4.6C PR-1 (authorized): append-only allocation decisions (an interval and a target
      // assignment; no pay, duration total, approval decision or timesheet).
      'attendance_allocation_decisions',
    ]);
    const laterThanScheduling =
      /(payroll|pay_|_pay\b|wage|salary|compensation|hourly|earning|stipend|attendance|clock_in|clock_out|timesheet|leave_|_leave\b|volunteer_hours|service_hours|ossd)/i;
    const schedulingRelations = new Set([...scheduling, 'schedule_invariant_violations']);
    const inScheduling = (name: string) => schedulingRelations.has(name.split('.')[0] ?? '');
    expect(tables.length).toBeGreaterThan(20);
    expect(
      tables
        .map((t) => t.name)
        .filter((n) => forbidden.test(n) && !scheduling.has(n) && !attendancePolicy.has(n)),
    ).toEqual([]);
    expect(tables.filter((t) => scheduling.has(t.name))).toHaveLength(scheduling.size);
    // Phase 3, Batch 3.4B (S15, authorized): the coverage pay arrangement CATEGORY only, an enum
    // with no amount or rate (asserted below); nothing else pay-related exists.
    const coverageTerms = new Set([
      'coverage_assignments.pay_arrangement',
      'coverage_assignment_revisions.pay_arrangement',
    ]);
    expect(
      columns
        .map((c) => c.name)
        .filter((n) => !coverageTerms.has(n))
        .filter((n) => !attendancePolicy.has(n.split('.')[0] ?? ''))
        .filter((n) => (inScheduling(n) ? laterThanScheduling : forbidden).test(n)),
    ).toEqual([]);
    expect(
      await prisma.$queryRaw`
        SELECT table_name, udt_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'pay_arrangement' ORDER BY 1`,
    ).toEqual([
      { table_name: 'coverage_assignment_revisions', udt_name: 'coverage_pay_arrangement' },
      { table_name: 'coverage_assignments', udt_name: 'coverage_pay_arrangement' },
    ]);
    expect(
      await prisma.$queryRaw`SELECT enum_range(NULL::coverage_pay_arrangement)::text[] AS v`,
    ).toEqual([
      { v: ['INCLUDED_IN_SALARY', 'SEPARATELY_PAID', 'UNPAID_VOLUNTEER', 'TO_BE_DETERMINED'] },
    ]);
    // The later-phase permissions exist only as RESERVED catalogue entries (built-in roles may
    // list them for later phases; no route enforces them: route-protection.int-spec), except the
    // two Batch 3.1A activates and the one Batch 3.2 adds.
    const later = await prisma.$queryRaw<{ key: string; status: string }[]>`
      SELECT key, status::text AS status FROM permissions
      WHERE key ~ '^(schedules|attendance|payroll|compensation|leave|volunteers)[.]'`;
    expect(later.length).toBeGreaterThan(10);
    expect(
      later
        .filter((p) => p.status !== 'RESERVED')
        .map((p) => p.key)
        .sort(),
    ).toEqual([
      // Phase 4, Batch 4.1 (PERMISSIONS-AND-SCOPES §2): activated and new attendance permissions.
      'attendance.approve',
      'attendance.manage',
      'attendance.manage_pins',
      'attendance.policies.manage',
      'attendance.read',
      'attendance.reopen',
      'schedules.approve_overlap',
      'schedules.manage',
      'schedules.publish',
      'schedules.read',
      // Phase 3, Batch 3.4B (S15): the coverage pay category (no rates).
      'schedules.read_coverage_terms',
    ]);
  });
  describe('B13-2 and B13-3 (approved 2026-11-08): verification decision order and separation of duties', () => {
    let person: string;
    let type: string;
    let recorder: Actor;
    let verifier: Actor;

    beforeAll(async () => {
      owner = await again(owner);
      recorder = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read', 'documents.manage', 'documents.verify'],
        'Synthetic recorder who also verifies',
      );
      verifier = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read', 'documents.verify'],
        'Synthetic independent verifier',
      );
      person = await w.person(owner);
      type = (
        w.ok(
          await w.call(owner, 'post', '/organization/qualification-types', {
            name: `Safeguarding course ${w.letters()}`,
          }),
          201,
        ).body as { id: string }
      ).id;
    });

    it('B13-2 (qualification): an identical consecutive decision is a 409; a change is appended; history and evidence kept', async () => {
      const q = personQualificationSchema.parse(
        w.ok(
          await w.call(owner, 'post', `/people/${person}/qualifications`, {
            qualificationTypeId: type,
          }),
          201,
        ).body,
      );
      const doc = workforceDocumentSchema.parse(
        (
          await documentClient(app).upload(
            owner,
            person,
            {
              categoryId: (
                w.ok(
                  await w.call(owner, 'post', '/organization/document-categories', {
                    name: `Evidence ${w.letters()}`,
                  }),
                  201,
                ).body as { id: string }
              ).id,
              title: 'Synthetic certificate',
            },
            syntheticPdf(),
          )
        ).body,
      );
      const path = `/qualifications/${q.id}/verifications`;
      w.ok(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'COPY_REVIEWED',
          evidenceVersionIds: [doc.currentVersion.id],
        }),
        201,
      );
      w.problem(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'COPY_REVIEWED',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 1,
          decision: 'REVOKED',
          method: 'OTHER',
          note: 'Issuer withdrew the certificate (synthetic)',
        }),
        201,
      );
      const listed = qualificationListResponseSchema
        .parse(w.ok(await w.call(owner, 'get', `/people/${person}/qualifications`), 200).body)
        .items.find((x) => x.id === q.id);
      expect(listed?.verifications.map((v) => v.decision)).toEqual(['REVOKED', 'VERIFIED']);
      expect(listed?.verifications[1]?.evidenceVersionIds).toEqual([doc.currentVersion.id]);
      expect(
        await prisma.qualificationVerification.count({ where: { qualificationId: q.id } }),
      ).toBe(2);
    });

    it('B13-2 (document version): the same rule applies to document verification', async () => {
      const doc = workforceDocumentSchema.parse(
        (
          await documentClient(app).upload(
            owner,
            person,
            {
              categoryId: (
                w.ok(
                  await w.call(owner, 'post', '/organization/document-categories', {
                    name: `Contracts ${w.letters()}`,
                  }),
                  201,
                ).body as { id: string }
              ).id,
              title: 'Synthetic agreement',
            },
            syntheticPdf(),
          )
        ).body,
      );
      const path = `/documents/${doc.id}/versions/${doc.currentVersion.id}/verifications`;
      w.ok(
        await w.call(verifier, 'post', path, { decision: 'VERIFIED', method: 'ORIGINAL_SIGHTED' }),
        201,
      );
      w.problem(
        await w.call(verifier, 'post', path, { decision: 'VERIFIED', method: 'ORIGINAL_SIGHTED' }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(verifier, 'post', path, {
          decision: 'REVOKED',
          method: 'OTHER',
          note: 'Superseded (synthetic)',
        }),
        201,
      );
      const versions = documentVersionListResponseSchema.parse(
        w.ok(await w.call(owner, 'get', `/documents/${doc.id}/versions`), 200).body,
      );
      expect(versions.items[0]?.history.map((h) => h.decision)).toEqual(['REVOKED', 'VERIFIED']);
    });

    it('B13-3: the author of a qualification correction cannot verify that version, even holding documents.verify', async () => {
      const q = personQualificationSchema.parse(
        w.ok(
          await w.call(owner, 'post', `/people/${person}/qualifications`, {
            qualificationTypeId: type,
            issuer: 'Synthetic Academy',
          }),
          201,
        ).body,
      );
      const corrected = personQualificationSchema.parse(
        w.ok(
          await w.call(recorder, 'patch', `/qualifications/${q.id}`, {
            version: 1,
            reason: 'Issuer corrected (synthetic)',
            issuer: 'Synthetic Academy of Learning',
          }),
          200,
        ).body,
      );
      expect(corrected.version).toBe(2);
      const refused = w.problem(
        await w.call(recorder, 'post', `/qualifications/${q.id}/verifications`, {
          qualificationVersion: 2,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
        403,
        'FORBIDDEN',
      );
      expect(refused.detail).toMatch(/recorded yourself/);
      // An independent verifier may; the subject and creator rules are unchanged (A14 above).
      w.ok(
        await w.call(verifier, 'post', `/qualifications/${q.id}/verifications`, {
          qualificationVersion: 2,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
        201,
      );
    });
  });
});
