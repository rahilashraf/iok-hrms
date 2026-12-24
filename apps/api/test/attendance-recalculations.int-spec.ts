import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  type AttendanceRecalculationPreview,
  attendanceRecalculationListSchema,
  attendanceRecalculationPreviewSchema,
  attendanceRecalculationSchema,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { ManualClock } from '../src/common/clock.js';
import { localDate } from '../src/common/local-date.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { ackAttendance } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connect } from './support/schedule-sql.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays } from './support/work.js';

/**
 * A copy of a recalculation preview token (`rc1.<expiresAt>.<base64url HMAC-SHA256>`) whose MAC
 * is certainly different: the MAC is decoded, every bit of its first byte is inverted, and it is
 * re-encoded, so the decoded MAC bytes change and the token keeps its version, expiry, encoding
 * and length. (A textual edit such as replacing the last two characters with `AA` leaves the
 * token unchanged whenever the genuine MAC already ends in `AA`, about once in 1,024 previews.)
 */
function tamperedMac(token: string): string {
  const parts = token.split('.');
  expect(parts).toHaveLength(3);
  const [version, expiresAt, mac] = parts as [string, string, string];
  const genuine = Buffer.from(mac, 'base64url');
  expect(genuine).toHaveLength(32);
  expect(genuine.toString('base64url')).toBe(mac);
  const changed = Buffer.from(genuine);
  changed[0] = changed[0]! ^ 0xff;
  const tampered = `${version}.${expiresAt}.${changed.toString('base64url')}`;
  expect(tampered).not.toBe(token);
  expect(tampered).toHaveLength(token.length);
  expect(Buffer.from(tampered.split('.')[2]!, 'base64url').equals(genuine)).toBe(false);
  return tampered;
}

/**
 * Batch 4.6B PR-2: policy recalculation (API-CONTRACTS §10; ATTENDANCE-POLICY-ENGINE §6;
 * OPEN-DECISIONS §0z D-1; BATCH-4.6B-PR2-NOTES.md). Real API, real Phase 3 publication, the real
 * recompute consumer, a scratch PostgreSQL database and synthetic data only.
 *
 * Policies are prospective, so the setup runs 70 days back (policies, people, duties and
 * publication for dates 44–14 days before today); the application clock then moves to the real
 * time and the evidence is recorded in the real past. Each scenario has its own policy and
 * program, so their revision chains are independent.
 */
describe('attendance recalculation (PostgreSQL)', () => {
  const SETUP_LEAD_MS = 70 * 24 * 3_600_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const TZ = 'America/Toronto';
  const TODAY = localDate(new Date(), TZ);
  const d = (n: number) => addDays(TODAY, n);

  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let t: ReturnType<typeof timetableClient>;
  let position: string;
  const programs = { main: '', stale: '', conc: '', lim: '', moved: '', other: '' };
  const policies = { main: '', stale: '', conc: '', lim: '', db: '', archived: '' };

  let owner: Actor;
  let clerk: Actor;
  let approver: Actor;
  let manager: Actor;
  let reader: Actor;
  let programReader: Actor;
  let nobody: Actor;

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
  };
  const timedRules = (graceLateMinutes: number | null, maxSessionMinutes = 960) =>
    ({
      ...base,
      recordingMethods: ['KIOSK', 'MANUAL'],
      kioskActions: ['CLOCK', 'BREAK'],
      timed: {
        graceLateMinutes,
        graceEarlyDepartureMinutes: null,
        earlyArrival: 'UNSCHEDULED',
        unscheduledTimed: 'FLAG',
      },
      breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
      session: { maxSessionMinutes, longSessionMinutes: null, requiredBreaks: [] },
    }) satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => t.call.bind(null, actor);
  const ok = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status)
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 900)}`);
    return parse(res.body);
  };
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };

  async function at(date: string, hhmm: string): Promise<Date> {
    const rows = await prisma.$queryRaw<{ at: Date }[]>`
      SELECT ((${date}::date + ${hhmm}::time) AT TIME ZONE 'America/Toronto') AS at`;
    return rows[0]!.at;
  }

  async function policy(name: string, mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    return ok(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Recalc ${name} ${t.letters()}`,
          reason: 'Synthetic test policy',
          revision: { mode, rules, effectiveFrom: d(-60) },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
  }
  async function bind(policyId: string, level: string, targetId?: string, from = d(-60)) {
    return ok(
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId,
          level,
          ...(targetId ? { targetId } : {}),
          effectiveFrom: from,
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    );
  }

  interface World {
    readonly id: string;
    readonly date: string;
    readonly assignment: string;
  }
  const worlds = new Map<string, World>();
  const w = (name: string): World => {
    const found = worlds.get(name);
    if (!found) throw new Error(`no world ${name}`);
    return found;
  };

  /** A Person with one assignment in `program` and a published 09:00–12:00 duty on `date`. */
  async function world(
    name: string,
    program: keyof typeof programs,
    offset: number,
    age: 'KNOWN_ADULT' | 'UNKNOWN' = 'KNOWN_ADULT',
  ): Promise<World> {
    const id = await t.person(owner, age);
    const eng = await t.engagement(owner, id, { kind: 'EMPLOYMENT', startDate: d(-60) });
    const date = d(offset);
    const assignment = (
      await t.assignment(owner, eng.id, {
        positionId: position,
        programId: programs[program],
        startDate: d(-60),
      })
    ).id;
    await t.duty(owner, {
      assignmentId: assignment,
      localDate: date,
      localStartTime: '09:00',
      localEndTime: '12:00',
      label: 'Synthetic duty',
    });
    const made = { id, date, assignment };
    worlds.set(name, made);
    return made;
  }

  async function manual(personId: string, type: string, when: Date) {
    return ok(
      await call(clerk)(
        'post',
        '/attendance/events',
        { personId, type, occurredAt: when.toISOString(), reason: 'Synthetic manual evidence' },
        randomUUID(),
      ),
      201,
      (v) => manualAttendanceEventResponseSchema.parse(v),
    );
  }
  async function session(x: World, from: string, to: string) {
    await manual(x.id, 'CLOCK_IN', await at(x.date, from));
    await manual(x.id, 'CLOCK_OUT', await at(x.date, to));
  }
  async function drain(): Promise<void> {
    for (let i = 0; i < 80; i++) {
      const r = await jobs.recompute.run();
      if ((r.details?.claimed ?? 0) === 0) return;
    }
    throw new Error('the recompute queue did not drain');
  }

  async function policyRow(id: string) {
    const rows = await prisma.$queryRaw<{ version: number; revisions: number }[]>`
      SELECT p.version,
             (SELECT count(*)::int FROM attendance_policy_revisions v WHERE v.policy_id = p.id)
               AS revisions
      FROM attendance_policies p WHERE p.id = ${id}::uuid`;
    return rows[0]!;
  }
  async function assignmentDay(x: World) {
    const rows = await prisma.$queryRaw<{ state: string; hash: string | null }[]>`
      SELECT derivation_state::text AS state, encode(derivation_hash, 'hex') AS hash
      FROM attendance_day_assignments
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date
        AND assignment_id = ${x.assignment}::uuid`;
    return rows[0] ?? null;
  }
  async function openExceptions(x: World, type: string) {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_exceptions
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date
        AND type::text = ${type} AND status = 'OPEN'`;
    return rows[0]!.n;
  }
  async function pendingRequests(x: World) {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM attendance_recompute_requests
      WHERE person_id = ${x.id}::uuid AND local_date = ${x.date}::date AND processed_at IS NULL`;
    return rows[0]!.n;
  }
  /** Every evidence row of the database (events and sessions), as JSON, for an unchanged check. */
  async function evidence() {
    const rows = await prisma.$queryRaw<{ e: string; s: string }[]>`
      SELECT (SELECT coalesce(string_agg(to_jsonb(e)::text, '|' ORDER BY e.id), '')
              FROM attendance_events e) AS e,
             (SELECT coalesce(string_agg(to_jsonb(s)::text, '|' ORDER BY s.id), '')
              FROM timed_sessions s) AS s`;
    return rows[0]!;
  }
  /** Candidate Person-days of a policy's PROGRAM binding, as the producer computes them. */
  async function candidateCount(program: string | string[], from: string) {
    const list = Array.isArray(program) ? program : [program];
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT person_id, local_date FROM attendance_days WHERE local_date >= ${from}::date - 2
        UNION
        SELECT person_id, local_date FROM timed_sessions
        WHERE local_date >= ${from}::date - 1 AND status <> 'VOID'
        UNION
        SELECT person_id, local_date FROM attendance_recompute_requests
        WHERE processed_at IS NULL AND local_date >= ${from}::date - 2
      ) c
      WHERE EXISTS (SELECT 1 FROM assignments a WHERE a.person_id = c.person_id
                    AND (a.program_id = ANY(${list}::uuid[]) OR EXISTS (
                      SELECT 1 FROM assignment_context_history h
                      WHERE h.assignment_id = a.id AND h.program_id = ANY(${list}::uuid[]))))`;
    return rows[0]!.n;
  }

  const proposal = (
    policyId: string,
    version: number,
    effectiveFrom: string,
    rules: AttendancePolicyRules,
  ) => ({
    policyId,
    version,
    mode: 'TIMED' as 'TIMED' | 'NONE',
    rules,
    effectiveFrom,
    reason: 'The grace period applied from the start of the term (synthetic)',
  });
  type Proposal = ReturnType<typeof proposal>;
  const preview = (actor: Actor, body: Proposal) =>
    call(actor)('post', '/attendance/recalculations/preview', body);
  const previewOk = async (actor: Actor, body: Proposal) =>
    ok(await preview(actor, body), 200, (v) => attendanceRecalculationPreviewSchema.parse(v));
  const commit = (
    actor: Actor,
    body: Proposal,
    p: AttendanceRecalculationPreview,
    opts: { key?: string | null; counts?: unknown; token?: string } = {},
  ) =>
    call(actor)(
      'post',
      '/attendance/recalculations',
      { ...body, previewToken: opts.token ?? p.previewToken, counts: opts.counts ?? p.counts },
      opts.key === null ? undefined : (opts.key ?? randomUUID()),
    );
  async function noRecalculation(policyId: string) {
    expect(await prisma.attendanceRecalculation.count({ where: { policyId } })).toBe(0);
  }

  /** Waits until `n` other sessions wait on a lock. */
  async function waitForLockWaiters(n = 1): Promise<void> {
    const probe = await connect(scratch.url);
    try {
      for (let i = 0; i < 1000; i++) {
        const r = await probe.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        );
        if (Number(r.rows[0]?.n ?? 0) >= n) return;
        await new Promise((r2) => setTimeout(r2, 10));
      }
      throw new Error(`fewer than ${n} lock waiters appeared`);
    } finally {
      await probe.end();
    }
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('attrecalc');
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
    jobs = app.get(AttendanceJobsService);
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    position = await t.position(owner, `Synthetic Teacher ${t.letters()}`);
    for (const k of Object.keys(programs) as (keyof typeof programs)[]) {
      programs[k] = await t.program(owner, `Synthetic ${k} ${t.letters()}`);
    }
    await bind(await policy('org', 'NONE', orgRules), 'ORGANIZATION');
    for (const k of ['main', 'stale', 'conc', 'lim'] as const) {
      policies[k] = await policy(k, 'TIMED', timedRules(null));
      await bind(policies[k], 'PROGRAM', programs[k]);
    }
    // `moved` and `other` share the main policy (historical program scope).
    await bind(policies.main, 'PROGRAM', programs.moved);
    policies.db = await policy('db', 'TIMED', timedRules(null));
    policies.archived = await policy('archived', 'TIMED', timedRules(null));

    // Main: one Person-day before the window (-44, outside E-2 for E = -40) and the rest inside.
    await world('mOld', 'main', -44);
    await world('mEdge', 'main', -41);
    await world('mApproved', 'main', -34);
    await world('mRejected', 'main', -39);
    await world('mLate', 'main', -38);
    await world('mPlain', 'main', -37);
    await world('mMinor', 'main', -36, 'UNKNOWN');
    await world('mMoved', 'moved', -35);
    // Stale previews.
    for (const [i, name] of ['sEvent', 'sCounts', 'sApproval', 'sOther'].entries()) {
      await world(name, 'stale', -29 + i);
    }
    // Concurrency.
    await world('cSame', 'conc', -24);
    await world('cNew', 'conc', -23);
    await world('lim', 'lim', -22);

    for (const p of [programs.main, programs.moved, programs.stale, programs.conc, programs.lim]) {
      const body = await withPreviewToken(
        t,
        owner,
        ackAttendance({ programId: p, from: d(-44), to: d(-14) }),
      );
      ok(await call(owner)('post', '/schedules/publications', body, randomUUID()), 201, (v) => v);
    }

    clerk = await actorWithPermissions(
      app,
      ['attendance.manage', 'attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Clerk',
    );
    approver = await actorWithPermissions(
      app,
      ['attendance.approve', 'attendance.read', 'workforce.read', 'workforce.read_minors'],
      'Synthetic Approver',
    );
    manager = await actorWithPermissions(
      app,
      ['attendance.policies.manage', 'attendance.read'],
      'Synthetic Policy Manager',
    );
    reader = await actorWithPermissions(
      app,
      ['attendance.read', 'workforce.read'],
      'Synthetic Reader',
    );
    nobody = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Outsider');
    const programRole = await customRole(
      app,
      'Program attendance reader',
      ['attendance.read', 'attendance.policies.manage'],
      ['PROGRAM'],
    );
    programReader = await scopedActor(
      app,
      'Synthetic Program Reader',
      programRole,
      'PROGRAM',
      programs.main,
    );

    clock.advance(Date.now() + 60_000 - clock.now().getTime());
    const refresh = async (a: Actor): Promise<Actor> => ({
      user: a.user,
      session: await signIn(app, a.user),
    });
    owner = await refresh(owner);
    clerk = await refresh(clerk);
    approver = await refresh(approver);
    manager = await refresh(manager);
    reader = await refresh(reader);
    nobody = await refresh(nobody);
    programReader = await refresh(programReader);

    for (const [name, x] of worlds) {
      if (name === 'mLate') await session(x, '09:10', '12:00');
      else if (name === 'cSame') await manual(x.id, 'CLOCK_IN', await at(x.date, '09:10'));
      else if (name === 'cNew' || name === 'lim') continue;
      else await session(x, '09:00', '12:00');
    }
    await drain();
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // ---------------------------------------------------------------------------------------------
  describe('preview and commit', () => {
    it('previews with counts only, writes nothing, then commits atomically; days re-derive and decisions return to PENDING', async () => {
      const mA = w('mApproved');
      const mR = w('mRejected');
      const mL = w('mLate');
      // Decisions recorded on the current derivation.
      for (const [x, kind] of [
        [mA, 'approve'],
        [mR, 'reject'],
      ] as const) {
        const res = await call(approver)(
          'post',
          kind === 'approve' ? '/attendance/approvals' : '/attendance/approvals/reject',
          {
            items: [
              {
                personId: x.id,
                date: x.date,
                assignmentId: x.assignment,
                derivationHash: (await assignmentDay(x))!.hash,
              },
            ],
            ...(kind === 'reject' ? { reason: 'Does not match the sheet (synthetic)' } : {}),
          },
          randomUUID(),
        );
        expect(res.status, res.text.slice(0, 400)).toBe(200);
      }
      expect(await openExceptions(mL, 'LATE_START')).toBe(0);
      const beforeEvidence = await evidence();
      const beforeOld = await assignmentDay(w('mOld'));
      const beforeEdge = await assignmentDay(w('mEdge'));
      const beforeHashes = new Map<string, string | null>();
      for (const [name, x] of worlds)
        beforeHashes.set(name, (await assignmentDay(x))?.hash ?? null);
      const before = await policyRow(policies.main);

      const body = proposal(policies.main, before.version, d(-40), timedRules(5));
      const p = await previewOk(owner, body);
      const expected = await candidateCount([programs.main, programs.moved], d(-40));
      expect(expected).toBe(7);
      expect(p).toMatchObject({ policyId: policies.main, effectiveFrom: d(-40), today: TODAY });
      expect(p.counts).toEqual({
        affectedPersonDays: expected,
        // The revision id is part of every derivation hash: each assignment-day on or after the
        // effective date changes. The neighbouring day before it (mEdge) is requested, unchanged.
        changedPersonDays: expected - 1,
        changedAssignmentDays: expected - 1,
        approvalsInvalidated: { approved: 1, rejected: 1 },
        exceptionsRaised: 1,
        exceptionsSuperseded: 0,
      });
      // Privacy: counts only; no Person identifier anywhere in the response.
      for (const x of worlds.values()) expect(JSON.stringify(p)).not.toContain(x.id);
      // Nothing written by the preview (except its audit row).
      expect(await policyRow(policies.main)).toEqual(before);
      expect(await pendingRequests(mA)).toBe(0);
      await noRecalculation(policies.main);
      const previewed = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.recalculation.previewed', subjectId: policies.main },
      });
      for (const x of worlds.values())
        expect(JSON.stringify(previewed.details)).not.toContain(x.id);

      const key = randomUUID();
      const res = await commit(owner, body, p, { key });
      const rec = ok(res, 201, (v) => attendanceRecalculationSchema.parse(v));
      expect(rec).toMatchObject({
        policyId: policies.main,
        revision: 2,
        effectiveFrom: d(-40),
        committedOn: TODAY,
        createdById: owner.user.id,
        previewed: p.counts,
        requestedPersonDays: expected,
        pendingPersonDays: expected,
      });
      for (const x of worlds.values()) expect(res.text).not.toContain(x.id);
      expect(await policyRow(policies.main)).toEqual({
        version: before.version + 1,
        revisions: before.revisions + 1,
      });
      const requests = await prisma.attendanceRecomputeRequest.findMany({
        where: { sourceRef: rec.id, processedAt: null },
      });
      expect(requests).toHaveLength(expected);
      expect(new Set(requests.map((r) => r.reason))).toEqual(new Set(['POLICY_CHANGED']));
      expect(
        await prisma.attendanceRecalculationDay.count({ where: { recalculationId: rec.id } }),
      ).toBe(expected);

      // Before the consumer runs: stored decisions unchanged, but the day is pending, not settled.
      expect(
        await prisma.attendanceApproval.findFirst({ where: { personId: mA.id } }),
      ).toMatchObject({ status: 'APPROVED' });
      const listed = ok(
        await call(approver)(
          'get',
          `/attendance/approvals?from=${mA.date}&to=${mA.date}&limit=100`,
        ),
        200,
        (v) => v as { items: { personId: string; recomputePending: boolean; settled: boolean }[] },
      ).items.find((i) => i.personId === mA.id)!;
      expect(listed).toMatchObject({ recomputePending: true, settled: false });

      // Idempotent replay: the stored result; no second revision.
      const replay = await commit(owner, body, p, { key });
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(attendanceRecalculationSchema.parse(replay.body).id).toBe(rec.id);
      // A second commit of the same preview under another key: the policy moved on; refused.
      problem(await commit(owner, body, p), 409, 'CONFLICT');
      expect((await policyRow(policies.main)).revisions).toBe(before.revisions + 1);

      await drain();
      // Evidence never changes.
      expect(await evidence()).toEqual(beforeEvidence);
      // Decisions invalidated by the derivation itself; the new rule raised LATE_START.
      for (const x of [mA, mR]) {
        expect(
          await prisma.attendanceApproval.findFirst({ where: { personId: x.id } }),
        ).toMatchObject({ status: 'PENDING', lastAction: 'INVALIDATED' });
      }
      expect(await openExceptions(mL, 'LATE_START')).toBe(1);
      // Every requested assignment-day changed; the day before the window did not.
      for (const [name, x] of worlds) {
        if (!name.startsWith('m') || name === 'mOld' || name === 'mEdge') continue;
        expect((await assignmentDay(x))!.hash, name).not.toBe(beforeHashes.get(name));
      }
      expect(await assignmentDay(w('mOld'))).toEqual(beforeOld);
      expect(await assignmentDay(w('mEdge'))).toEqual(beforeEdge);

      const after = ok(
        await call(reader)('get', `/attendance/recalculations/${rec.id}`),
        200,
        (v) => attendanceRecalculationSchema.parse(v),
      );
      expect(after).toMatchObject({ requestedPersonDays: expected, pendingPersonDays: 0 });

      const revised = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.policy.revised', subjectId: policies.main },
        orderBy: { occurredAt: 'desc' },
      });
      expect(revised.details).toMatchObject({ retroactive: true, recalculationId: rec.id });
      const committed = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'attendance.recalculation.committed', subjectId: rec.id },
      });
      expect(committed.details).toMatchObject({ requestedPersonDays: expected });
    });

    it('historical program scope: a Person-day of an assignment since moved to another program is still requested; a protected Person is counted, never named', async () => {
      const moved = w('mMoved');
      const res = await call(owner)('patch', `/assignments/${moved.assignment}`, {
        version: (await prisma.assignment.findUniqueOrThrow({ where: { id: moved.assignment } }))
          .version,
        reason: 'Synthetic transfer',
        programId: programs.other,
      });
      expect(res.status, res.text.slice(0, 400)).toBe(200);
      const before = await assignmentDay(moved);
      const current = await policyRow(policies.main);
      const body = proposal(policies.main, current.version, d(-38), timedRules(15));
      const p = await previewOk(manager, body);
      expect(p.counts.affectedPersonDays).toBe(
        await candidateCount([programs.main, programs.moved], d(-38)),
      );
      const rec = ok(await commit(manager, body, p), 201, (v) =>
        attendanceRecalculationSchema.parse(v),
      );
      const days = await prisma.attendanceRecalculationDay.findMany({
        where: { recalculationId: rec.id },
      });
      expect(days.map((x) => x.personId)).toEqual(
        expect.arrayContaining([moved.id, w('mMinor').id]),
      );
      await drain();
      expect((await assignmentDay(moved))!.hash).not.toBe(before!.hash);
      // The grace of 15 minutes supersedes the LATE_START of a 09:10 start.
      expect(await openExceptions(w('mLate'), 'LATE_START')).toBe(0);
      // The list shows the record to an organization reader, with counts only.
      const list = ok(
        await call(reader)('get', `/attendance/recalculations?policyId=${policies.main}`),
        200,
        (v) => attendanceRecalculationListSchema.parse(v),
      );
      expect(list.items.map((i) => i.revision)).toEqual([3, 2]);
      for (const x of worlds.values()) expect(JSON.stringify(list)).not.toContain(x.id);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('limits and refusals (D-1)', () => {
    const ver = async (id: string) => (await policyRow(id)).version;

    it('refuses a date after today or more than 62 days back (400), and a date not after the latest revision (409)', async () => {
      const v = await ver(policies.stale);
      for (const e of [d(1), d(-63)]) {
        problem(
          await preview(owner, proposal(policies.stale, v, e, timedRules(5))),
          400,
          'RECALCULATION_OUT_OF_RANGE',
        );
      }
      problem(
        await preview(owner, proposal(policies.stale, v, d(-60), timedRules(5))),
        409,
        'RECALCULATION_NOT_ELIGIBLE',
      );
      // Today is allowed.
      expect((await preview(owner, proposal(policies.stale, v, TODAY, timedRules(5)))).status).toBe(
        200,
      );
    });

    it('refuses a change of session rules, a stale version, an archived or unknown policy', async () => {
      const v = await ver(policies.stale);
      problem(
        await preview(owner, proposal(policies.stale, v, d(-35), timedRules(5, 900))),
        409,
        'RECALCULATION_SESSION_RULES_CHANGED',
      );
      // Review I1: the attendance mode is kept (fail-closed pending an Owner decision).
      problem(
        await preview(owner, { ...proposal(policies.stale, v, d(-35), orgRules), mode: 'NONE' }),
        409,
        'RECALCULATION_NOT_ELIGIBLE',
      );
      problem(
        await preview(owner, proposal(policies.stale, v + 7, d(-35), timedRules(5))),
        409,
        'CONFLICT',
      );
      await prisma.$executeRaw`
        UPDATE attendance_policies SET status = 'ARCHIVED', version = version + 1 WHERE id = ${policies.archived}::uuid`;
      problem(
        await preview(
          owner,
          proposal(policies.archived, await ver(policies.archived), d(-35), timedRules(5)),
        ),
        409,
        'RECALCULATION_NOT_ELIGIBLE',
      );
      problem(
        await preview(owner, proposal(randomUUID(), 1, d(-35), timedRules(5))),
        404,
        'NOT_FOUND',
      );
    });

    it('a prospective-revision route still refuses today or earlier; a commit without Idempotency-Key is refused', async () => {
      problem(
        await call(owner)(
          'post',
          `/attendance/policies/${policies.stale}/revisions`,
          {
            version: await ver(policies.stale),
            mode: 'TIMED',
            rules: timedRules(5),
            effectiveFrom: TODAY,
            reason: 'Synthetic',
          },
          randomUUID(),
        ),
        400,
        'RETROACTIVE_CHANGE_REQUIRES_RECALCULATION',
      );
      const body = proposal(policies.stale, await ver(policies.stale), d(-35), timedRules(5));
      const p = await previewOk(owner, body);
      problem(await commit(owner, body, p, { key: null }), 400, 'VALIDATION_FAILED');
      await noRecalculation(policies.stale);
    });

    it('review M2: a preview waits for the policy row (the policy service order) and gives up retryably; nothing written', async () => {
      const holder = await connect(scratch.url);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM attendance_policies WHERE id = $1 FOR UPDATE', [
          policies.stale,
        ]);
        problem(
          await preview(
            owner,
            proposal(policies.stale, await ver(policies.stale), d(-35), timedRules(5)),
          ),
          409,
          'CONFLICT',
        );
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
      expect((await policyRow(policies.stale)).revisions).toBe(1);
    });

    it('one recalculation at a time: a held recalculation lock refuses a preview (RECALCULATION_BUSY)', async () => {
      const holder = await connect(scratch.url);
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(7431, 1)');
        problem(
          await preview(
            owner,
            proposal(policies.stale, await ver(policies.stale), d(-35), timedRules(5)),
          ),
          409,
          'RECALCULATION_BUSY',
        );
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('stale previews: refused as a whole, nothing written', () => {
    const fresh = async () => {
      const body = proposal(
        policies.stale,
        (await policyRow(policies.stale)).version,
        d(-35),
        timedRules(5),
      );
      return { body, p: await previewOk(owner, body) };
    };
    const refusedStale = async (res: request.Response) => {
      problem(res, 409, 'RECALCULATION_PREVIEW_STALE');
      await noRecalculation(policies.stale);
      expect((await policyRow(policies.stale)).revisions).toBe(1);
    };

    it('new evidence on an affected day after the preview', async () => {
      const { body, p } = await fresh();
      await manual(w('sEvent').id, 'CLOCK_IN', await at(w('sEvent').date, '13:00'));
      await refusedStale(await commit(owner, body, p));
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.recalculation.preview_stale', subjectId: policies.stale },
        }),
      ).toBeGreaterThanOrEqual(1);
      await drain();
    });

    it('a decision recorded after the preview', async () => {
      const { body, p } = await fresh();
      const x = w('sApproval');
      const res = await call(approver)(
        'post',
        '/attendance/approvals',
        {
          items: [
            {
              personId: x.id,
              date: x.date,
              assignmentId: x.assignment,
              derivationHash: (await assignmentDay(x))!.hash,
            },
          ],
        },
        randomUUID(),
      );
      expect(res.status).toBe(200);
      await refusedStale(await commit(owner, body, p));
    });

    it('a new binding of the policy after the preview', async () => {
      const { body, p } = await fresh();
      await bind(policies.stale, 'PROGRAM', programs.other, d(5));
      await refusedStale(await commit(owner, body, p));
    });

    it('tampered counts, a tampered token, another actor, a changed proposal', async () => {
      const { body, p } = await fresh();
      await refusedStale(
        await commit(owner, body, p, {
          counts: { ...p.counts, changedPersonDays: p.counts.changedPersonDays + 1 },
        }),
      );
      // A tampered MAC: refused by the MAC comparison itself (cause "changed"), with no write.
      const tampered = tamperedMac(p.previewToken);
      expect(tampered).not.toBe(p.previewToken);
      const key = randomUUID();
      const staleAudits = () =>
        prisma.auditEvent.findMany({
          where: { action: 'attendance.recalculation.preview_stale', subjectId: policies.stale },
          select: { id: true, details: true },
        });
      const before = {
        policy: await policyRow(policies.stale),
        recompute: await prisma.attendanceRecomputeRequest.count(),
        revised: await prisma.auditEvent.count({
          where: { action: 'attendance.policy.revised', subjectId: policies.stale },
        }),
        stale: (await staleAudits()).map((a) => a.id),
      };
      await refusedStale(await commit(owner, body, p, { token: tampered, key }));
      expect(await policyRow(policies.stale)).toEqual(before.policy);
      expect(await prisma.attendanceRecomputeRequest.count()).toBe(before.recompute);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.policy.revised', subjectId: policies.stale },
        }),
      ).toBe(before.revised);
      expect(
        await prisma.idempotencyKey.count({ where: { actorUserId: owner.user.id, key } }),
      ).toBe(0);
      const added = (await staleAudits()).filter((a) => !before.stale.includes(a.id));
      expect(added.map((a) => (a.details as { cause?: string } | null)?.cause)).toEqual([
        'changed',
      ]);
      await refusedStale(await commit(owner, body, p, { token: 'rc1.1.x' }));
      await refusedStale(await commit(manager, body, p));
      await refusedStale(await commit(owner, { ...body, reason: 'Another reason (synthetic)' }, p));
      await refusedStale(await commit(owner, { ...body, rules: timedRules(6) }, p));
    });

    it('the tampered token always differs, including for a genuine MAC that ends in AA', () => {
      // The original defect: replacing the last two characters with "AA" left such a token
      // unchanged, so the genuine token was committed (201) instead of being refused.
      const endsInAa = Buffer.alloc(32, 0x5a);
      endsInAa[30] = 0;
      endsInAa[31] = 0;
      const collision = `rc1.1767225600.${endsInAa.toString('base64url')}`;
      expect(collision.endsWith('AA')).toBe(true);
      expect(`${collision.slice(0, -2)}AA`).toBe(collision);
      // The helper changes the decoded MAC for every first-byte value, so for any genuine MAC.
      for (let first = 0; first < 256; first++) {
        const mac = Buffer.from(endsInAa);
        mac[0] = first;
        const token = `rc1.1767225600.${mac.toString('base64url')}`;
        const tampered = tamperedMac(token);
        expect(tampered).not.toBe(token);
        expect(Buffer.from(tampered.split('.')[2]!, 'base64url')[0]).toBe(first ^ 0xff);
      }
      for (const fill of [0x00, 0xff]) {
        const token = `rc1.1767225600.${Buffer.alloc(32, fill).toString('base64url')}`;
        expect(tamperedMac(token)).not.toBe(token);
      }
    });

    it('an expired preview; a fresh preview then commits', async () => {
      const { body, p } = await fresh();
      clock.advance(901_000);
      owner = { user: owner.user, session: await signIn(app, owner.user) };
      await refusedStale(await commit(owner, body, p));
      const again = await fresh();
      const rec = ok(await commit(owner, again.body, again.p), 201, (v) =>
        attendanceRecalculationSchema.parse(v),
      );
      expect(rec.requestedPersonDays).toBe(again.p.counts.affectedPersonDays);
      await drain();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('concurrency with event writes (both orders)', () => {
    /**
     * The commit is held after its preview check: a holder locks the policy's latest revision
     * row, so the commit (which holds the recalculation lock, the policy row and the exclusive
     * policy fence) waits at the revision update.
     */
    async function heldCommit(body: Proposal, p: AttendanceRecalculationPreview) {
      const holder = await connect(scratch.url);
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM attendance_policy_revisions WHERE policy_id = $1 AND effective_to IS NULL FOR UPDATE`,
        [policies.conc],
      );
      const pending = Promise.resolve(commit(owner, body, p));
      try {
        await waitForLockWaiters(1);
      } catch (error) {
        await holder.query('ROLLBACK');
        await holder.end();
        const res = await pending;
        throw new Error(
          `${String(error)}; the commit answered ${res.status} ${res.text.slice(0, 300)}`,
          { cause: error },
        );
      }
      return {
        pending,
        release: async () => {
          await holder.query('COMMIT');
          await holder.end();
        },
      };
    }

    it('event committed before the commit reads: the commit is stale; nothing written', async () => {
      const x = w('cSame');
      const body = proposal(
        policies.conc,
        (await policyRow(policies.conc)).version,
        d(-35),
        timedRules(5),
      );
      const p = await previewOk(owner, body);
      const holder = await connect(scratch.url);
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM attendance_policies WHERE id = $1 FOR UPDATE', [
        policies.conc,
      ]);
      let pending: Promise<request.Response>;
      try {
        pending = Promise.resolve(commit(owner, body, p));
        await waitForLockWaiters(1);
        // The event commits while the commit waits for the policy row (before it reads anything).
        await manual(x.id, 'CLOCK_OUT', await at(x.date, '12:00'));
      } finally {
        await holder.query('COMMIT');
        await holder.end();
      }
      problem(await pending, 409, 'RECALCULATION_PREVIEW_STALE');
      await noRecalculation(policies.conc);
      await drain();
      // Derived with the old rules (grace null): no LATE_START for the 09:10 start.
      expect(await openExceptions(x, 'LATE_START')).toBe(0);
    });

    it('event on an affected day committed during the commit: included; the consumer waits for the fence and derives it with the new revision', async () => {
      const x = w('cSame');
      const body = proposal(
        policies.conc,
        (await policyRow(policies.conc)).version,
        d(-35),
        timedRules(5),
      );
      const p = await previewOk(owner, body);
      const held = await heldCommit(body, p);
      // New evidence on an affected day commits while the commit is past its checks.
      await manual(x.id, 'CLOCK_IN', await at(x.date, '13:00'));
      // The consumer waits for the commit's exclusive fence.
      const draining = drain();
      await waitForLockWaiters(2);
      await held.release();
      const rec = ok(await held.pending, 201, (v) => attendanceRecalculationSchema.parse(v));
      await draining;
      await drain();
      expect(rec.pendingPersonDays).toBeGreaterThanOrEqual(1);
      // Derived with the new revision (grace 5: the 09:10 start is late) and the new event.
      expect(await openExceptions(x, 'LATE_START')).toBe(1);
      expect(await pendingRequests(x)).toBe(0);
    });

    it('first evidence on a new day committed during the commit: the commit is stale (the requested set differs); nothing written', async () => {
      const x = w('cNew');
      const before = await policyRow(policies.conc);
      const body = proposal(policies.conc, before.version, d(-34), timedRules(10));
      const p = await previewOk(owner, body);
      const held = await heldCommit(body, p);
      await manual(x.id, 'CLOCK_IN', await at(x.date, '09:00'));
      await held.release();
      problem(await held.pending, 409, 'RECALCULATION_PREVIEW_STALE');
      expect(await policyRow(policies.conc)).toEqual(before);
      expect(
        await prisma.attendanceRecalculation.count({ where: { policyId: policies.conc } }),
      ).toBe(1);
      await drain();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('database protections (direct SQL)', () => {
    let c: pg.Client;
    beforeAll(async () => {
      c = await connect(scratch.url);
    });
    afterAll(async () => {
      await c.end();
    });
    const refused = async (sqls: string[], message: RegExp) => {
      await c.query('BEGIN');
      try {
        for (const s of sqls) await c.query(s);
        await c.query('COMMIT');
        throw new Error('expected a refusal');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        expect(String((error as Error).message)).toMatch(message);
      }
    };
    const closeAndInsert = (rules: AttendancePolicyRules, from: string, id = randomUUID()) => [
      `UPDATE attendance_policy_revisions SET effective_to = '${addDays(from, -1)}'
       WHERE policy_id = '${policies.db}' AND revision = 1`,
      `INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode, rules,
         reason, created_by_id, created_at)
       VALUES ('${id}', '${policies.db}', 2, '${from}', 'TIMED', '${JSON.stringify(rules)}'::jsonb,
         'Synthetic', '${owner.user.id}', now())`,
    ];
    const recalcRow = (revisionId: string, from: string, affected = 0, id = randomUUID()) =>
      `INSERT INTO attendance_recalculations (id, policy_id, revision_id, effective_from,
         committed_on, affected_person_days, previewed, preview_fingerprint, reason, created_by_id,
         created_at)
       VALUES ('${id}', '${policies.db}', '${revisionId}', '${from}', '${TODAY}', ${affected},
         '{}'::jsonb, decode(repeat('00', 32), 'hex'), 'Synthetic', '${owner.user.id}', now())`;

    it('a revision effective on or before recorded attendance needs a recalculation in its transaction', async () => {
      await refused(closeAndInsert(timedRules(5), d(-30)), /needs a recalculation/);
    });

    it('a recalculation row for a revision of another transaction is refused', async () => {
      const id = randomUUID();
      // A prospective revision (after every recorded event) commits on its own.
      await c.query('BEGIN');
      for (const s of closeAndInsert(timedRules(5), d(30), id)) await c.query(s);
      await c.query('COMMIT');
      await refused([recalcRow(id, d(30))], /dates_check|transaction that creates its revision/);
      await refused(
        [
          `INSERT INTO attendance_recalculations (id, policy_id, revision_id, effective_from,
             committed_on, affected_person_days, previewed, preview_fingerprint, reason,
             created_by_id, created_at)
           VALUES ('${randomUUID()}', '${policies.db}', '${id}', '${d(30)}', '${d(30)}', 0,
             '{}'::jsonb, decode(repeat('00', 32), 'hex'), 'Synthetic', '${owner.user.id}', now())`,
        ],
        /transaction that creates its revision/,
      );
    });

    it('session rules never change; the day count must match; records are immutable', async () => {
      const latest = await c.query<{ revision: number; effective_from: string }>(
        `SELECT revision, effective_from::text FROM attendance_policy_revisions
         WHERE policy_id = $1 ORDER BY revision DESC LIMIT 1`,
        [policies.db],
      );
      const n = latest.rows[0]!.revision;
      const insertNext = (
        rules: AttendancePolicyRules,
        from: string,
        id: string,
        mode = 'TIMED',
      ) => [
        `UPDATE attendance_policy_revisions SET effective_to = '${addDays(from, -1)}'
         WHERE policy_id = '${policies.db}' AND revision = ${n}`,
        `INSERT INTO attendance_policy_revisions (id, policy_id, revision, effective_from, mode,
           rules, reason, created_by_id, created_at)
         VALUES ('${id}', '${policies.db}', ${n + 1}, '${from}', '${mode}',
           '${JSON.stringify(rules)}'::jsonb, 'Synthetic', '${owner.user.id}', now())`,
      ];
      const a = randomUUID();
      await refused(
        [
          ...insertNext(timedRules(5, 900), d(40), a),
          recalcRow(a, d(40)).replace(`'${TODAY}'`, `'${d(40)}'`),
        ],
        /never changes session rules/,
      );
      const b = randomUUID();
      await refused(
        [
          ...insertNext(timedRules(5), d(40), b),
          recalcRow(b, d(40), 2).replace(`'${TODAY}'`, `'${d(40)}'`),
        ],
        /exactly the Person-days/,
      );
      const m = randomUUID();
      await refused(
        [
          ...insertNext(orgRules, d(40), m, 'NONE'),
          recalcRow(m, d(40)).replace(`'${TODAY}'`, `'${d(40)}'`),
        ],
        /never changes the attendance mode/,
      );
      // Review L1: a listed Person-day must have a pending recompute request.
      const q = randomUUID();
      const qr = randomUUID();
      await refused(
        [
          ...insertNext(timedRules(5), d(40), q),
          recalcRow(q, d(40), 1, qr).replace(`'${TODAY}'`, `'${d(40)}'`),
          `INSERT INTO attendance_recalculation_days VALUES ('${qr}', '${w('mOld').id}', '${d(40)}')`,
        ],
        /pending recompute request/,
      );
      const r = await prisma.attendanceRecalculation.findFirstOrThrow({
        where: { policyId: policies.main },
      });
      for (const sql of [
        `UPDATE attendance_recalculations SET reason = 'x' WHERE id = '${r.id}'`,
        `DELETE FROM attendance_recalculations WHERE id = '${r.id}'`,
        `TRUNCATE attendance_recalculations CASCADE`,
        `UPDATE attendance_recalculation_days SET local_date = local_date WHERE recalculation_id = '${r.id}'`,
        `DELETE FROM attendance_recalculation_days WHERE recalculation_id = '${r.id}'`,
        `INSERT INTO attendance_recalculation_days VALUES ('${r.id}', '${w('mOld').id}', '${d(-44)}')`,
      ]) {
        await refused([sql], /immutable|only with their recalculation|truncate/i);
      }
      expect(
        await prisma.attendanceRecalculationDay.count({ where: { recalculationId: r.id } }),
      ).toBe(r.affectedPersonDays);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('authorization', () => {
    it('writes need ORGANIZATION attendance.policies.manage; reads organization-wide attendance.read', async () => {
      const body = proposal(
        policies.stale,
        (await policyRow(policies.stale)).version,
        d(-30),
        timedRules(5),
      );
      problem(await preview(reader, body), 403, 'FORBIDDEN');
      problem(await preview(programReader, body), 403, 'FORBIDDEN');
      problem(await preview(nobody, body), 403, 'FORBIDDEN');
      const p = await previewOk(owner, body);
      problem(await commit(programReader, body, p), 403, 'FORBIDDEN');
      problem(await call(programReader)('get', '/attendance/recalculations'), 403, 'FORBIDDEN');
      problem(await call(nobody)('get', '/attendance/recalculations'), 403, 'FORBIDDEN');
      expect((await call(reader)('get', '/attendance/recalculations')).status).toBe(200);
      problem(
        await call(reader)('get', `/attendance/recalculations/${randomUUID()}`),
        404,
        'NOT_FOUND',
      );
    });

    it('an unverified session of an MFA-requiring account is refused (MFA_REQUIRED)', async () => {
      const user = await createTestUser(app, { displayName: 'Synthetic late admin' });
      await grantRole(app, user.id, 'EMPLOYEE');
      const session = await signIn(app, user);
      await grantRole(app, user.id, 'ADMIN');
      const late = { user, session };
      const body = proposal(
        policies.stale,
        (await policyRow(policies.stale)).version,
        d(-30),
        timedRules(5),
      );
      problem(await preview(late, body), 403, 'MFA_REQUIRED');
    });
  });
  // ---------------------------------------------------------------------------------------------
  // Last: the synthetic queue rows of this scenario are left pending (nothing drains after it).
  describe('the Person-day limit (D-1, provisional 500)', () => {
    const ver = async (id: string) => (await policyRow(id)).version;

    it('refuses more than 500 affected Person-days with the count; nothing written', async () => {
      const x = w('lim');
      // 501 pending requests (dates from E-2 on) for a Person of the program.
      await prisma.$executeRaw`
        INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, created_at)
        SELECT gen_random_uuid(), ${x.id}::uuid, ${d(-32)}::date + g, 'POLICY_CHANGED', now()
        FROM generate_series(0, 500) g`;
      const body = proposal(policies.lim, await ver(policies.lim), d(-30), timedRules(5));
      const res = await preview(owner, body);
      const p = problem(res, 409, 'RECALCULATION_LIMIT_EXCEEDED');
      expect(p.detail).toContain('501');
      await noRecalculation(policies.lim);
      expect((await policyRow(policies.lim)).revisions).toBe(1);
    });
  });
});
