import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceCorrectionRequest,
  attendanceCorrectionListSchema,
  attendanceCorrectionRequestSchema,
  attendanceExceptionBulkResultSchema,
  attendanceExceptionItemSchema,
  attendanceExceptionListSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { raiseException } from '../src/attendance/attendance-exceptions.js';
import { AuditService } from '../src/audit/audit.service.js';
import { LINK_HISTORY_UNVERIFIED } from '../src/attendance-review/self-links.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  fixtureLink,
  scopedActor,
} from './support/scoped-world.js';
import { linkClient } from './support/link.js';
import { connect } from './support/schedule-sql.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 4, Batch 4.6-min A: attendance exception review and employee correction requests
 * (API-CONTRACTS §7, §8; OPEN-DECISIONS §0o D1–D5). Real API and PostgreSQL; synthetic data only.
 *
 * Evidence and exceptions are inserted directly (the database guards still check that every
 * subject is the Person's own and that dates are organization-local dates), so each scenario
 * controls exactly which assignments are in effect on which dates. The organization is a
 * singleton (one tenant): "cross-organization" isolation is exercised as ids of other Persons
 * and programs, which must be indistinguishable from ids that do not exist.
 */
describe('attendance exception review and correction requests (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ScopedWorld;
  let wc: ReturnType<typeof workClient>;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  const D = d(-3);
  let revisionId: string;
  /** An ISO instant with the Toronto offset in force at that local date and time. */
  const at = (date: string, hhmm: string): string => {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Toronto',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    for (const off of ['-05:00', '-04:00']) {
      const iso = `${date}T${hhmm}:00${off}`;
      if (fmt.format(new Date(iso)) === `${date}, ${hhmm}`) return iso;
    }
    throw new Error(`no Toronto instant for ${date} ${hhmm}`);
  };

  // Reviewers
  let schoolRev: Actor; // PROGRAM School: read + manage
  let weekendRev: Actor; // PROGRAM Weekend: read + manage (no minors)
  let masjidRev: Actor; // PROGRAM Masjid: read + manage
  let masjidReader: Actor; // PROGRAM Masjid: read only
  let weekendMinorsRev: Actor; // PROGRAM Weekend: read + manage + read_minors
  let mixedRev: Actor; // read on School, Weekend, Masjid; manage on School only
  let orgRev: Actor; // ORGANIZATION read + manage, no read_minors
  let supS: Actor; // ASSIGNED_PEOPLE anchored on S: read + manage
  let owner: Actor;
  let minorsReviewerRole: string; // PROGRAM: read + manage + read_minors

  const call = (actor: Actor, method: 'get' | 'post', path: string, body?: object, key?: string) =>
    wc.call(actor, method, path, body, key);

  type Res = request.Response;
  const problem = (res: Res, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status });
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  };
  /** The parts of a refusal a caller can compare (correlation ids differ per request). */
  const shape = (res: Res) => {
    const b = problemDetailsSchema.parse(JSON.parse(res.text));
    return { status: res.status, code: b.code, title: b.title, detail: b.detail };
  };
  const item = (res: Res, status = 200) => {
    expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status });
    return attendanceExceptionItemSchema.parse(res.body);
  };
  const corr = (res: Res, status = 200) => {
    expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status });
    return attendanceCorrectionRequestSchema.parse(res.body);
  };

  // ---------------------------------------------------------------------------------------
  // Synthetic evidence
  // ---------------------------------------------------------------------------------------

  async function event(
    personId: string,
    date: string,
    hhmm = '12:00',
    type: 'CLOCK_IN' | 'CLOCK_OUT' = 'CLOCK_IN',
  ): Promise<string> {
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
        local_date, actor_user_id, reason)
      SELECT ${id}::uuid, ${personId}::uuid, ${type}::attendance_event_type, 'MANUAL', t.at, now(),
        attendance_local_date(t.at), ${owner.user.id}::uuid, 'Synthetic evidence'
      FROM (SELECT ((${date}::date + ${hhmm}::time) AT TIME ZONE 'America/Toronto') AS at) t`;
    return id;
  }

  /** A closed session from `date` 22:00 to the next day 02:00 (two organization dates). */
  async function overnight(personId: string, date: string): Promise<string> {
    const start = await event(personId, date, '22:00', 'CLOCK_IN');
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at,
        session_rules_revision_id, max_session_minutes)
      SELECT ${id}::uuid, e.person_id, e.local_date, e.id, e.occurred_at,
        e.occurred_at + interval '960 minutes', ${revisionId}::uuid, 960
      FROM attendance_events e WHERE e.id = ${start}::uuid`;
    const end = await event(personId, addDays(date, 1), '02:00', 'CLOCK_OUT');
    await prisma.$executeRaw`
      UPDATE timed_sessions s SET status = 'CLOSED', end_event_id = e.id, end_at = e.occurred_at,
        version = s.version + 1
      FROM attendance_events e WHERE s.id = ${id}::uuid AND e.id = ${end}::uuid`;
    return id;
  }

  const fixtureSessions = new Map<string, string>();
  /**
   * The CLOSED fixture session a synthetic MISSING_CLOCK_OUT names: one per Person and date, from
   * 00:00:01 to 00:00:02 local time (a CAPTURE session is OPEN to its horizon until it closes, so
   * one shared session avoids overlapping fixtures).
   */
  async function fixtureSession(personId: string, date: string): Promise<string> {
    const key = `${personId}|${date}`;
    const known = fixtureSessions.get(key);
    if (known) return known;
    const at = (secs: number) =>
      Prisma.sql`((${date}::date + time '00:00') AT TIME ZONE 'America/Toronto') + make_interval(secs => ${secs})`;
    const start = randomUUID();
    const end = randomUUID();
    const id = randomUUID();
    await prisma.$transaction([
      prisma.$executeRaw`
        INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
          local_date, actor_user_id, reason)
        SELECT ${start}::uuid, ${personId}::uuid, 'CLOCK_IN', 'MANUAL', t.at, now(),
          attendance_local_date(t.at), ${owner.user.id}::uuid, 'Synthetic evidence'
        FROM (SELECT ${at(1)} AS at) t`,
      prisma.$executeRaw`
        INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at,
          local_date, actor_user_id, reason)
        SELECT ${end}::uuid, ${personId}::uuid, 'CLOCK_OUT', 'MANUAL', t.at, now(),
          attendance_local_date(t.at), ${owner.user.id}::uuid, 'Synthetic evidence'
        FROM (SELECT ${at(2)} AS at) t`,
      prisma.$executeRaw`
        INSERT INTO timed_sessions (id, person_id, local_date, start_event_id, start_at, horizon_at,
          session_rules_revision_id, max_session_minutes)
        SELECT ${id}::uuid, e.person_id, e.local_date, e.id, e.occurred_at,
          e.occurred_at + interval '960 minutes', ${revisionId}::uuid, 960
        FROM attendance_events e WHERE e.id = ${start}::uuid`,
      prisma.$executeRaw`
        UPDATE timed_sessions s SET status = 'CLOSED', end_event_id = e.id, end_at = e.occurred_at,
          version = s.version + 1
        FROM attendance_events e WHERE s.id = ${id}::uuid AND e.id = ${end}::uuid`,
    ]);
    fixtureSessions.set(key, id);
    return id;
  }

  async function exception(
    personId: string,
    date: string,
    o: { type?: string; owner?: string | null; sessionId?: string; at?: string } = {},
  ): Promise<string> {
    const eventId = o.sessionId ? null : await event(personId, date, o.at);
    const type = o.type ?? 'MISSING_CLOCK_OUT';
    // Batch 4.6-min B fixture correction (BATCH-4.6MIN-B-DESIGN §14.6 item 4): a
    // MISSING_CLOCK_OUT names its session (N1-c), as every application writer does.
    const sessionId =
      o.sessionId ?? (type === 'MISSING_CLOCK_OUT' ? await fixtureSession(personId, date) : null);
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity,
        owner_program_id, event_id, session_id, dedupe_key, details)
      VALUES (${id}::uuid, ${personId}::uuid, ${date}::date,
        ${type}::attendance_exception_type, 'REVIEW',
        ${o.owner ?? null}::uuid, ${eventId}::uuid, ${sessionId}::uuid,
        ${`test:${id}`}, '{"synthetic":true}'::jsonb)`;
    return id;
  }

  const detail = (actor: Actor, id: string) => call(actor, 'get', `/attendance/exceptions/${id}`);
  const resolve = (actor: Actor, id: string, version = 1, extra: object = {}) =>
    call(actor, 'post', `/attendance/exceptions/${id}/resolve`, {
      version,
      resolution: 'RESOLVED',
      reason: 'Checked with the program lead (synthetic)',
      ...extra,
    });
  const dismiss = (actor: Actor, id: string, version = 1) =>
    call(actor, 'post', `/attendance/exceptions/${id}/resolve`, {
      version,
      resolution: 'DISMISSED',
      reason: 'Not an issue (synthetic)',
    });
  const reopen = (actor: Actor, id: string, version: number) =>
    call(actor, 'post', `/attendance/exceptions/${id}/reopen`, {
      version,
      reason: 'Reopened for review (synthetic)',
    });
  const bulk = (actor: Actor, items: { id: string; version: number }[]) =>
    call(actor, 'post', '/attendance/exceptions/bulk-dismiss', {
      items,
      reason: 'Bulk dismissal (synthetic)',
    });
  const list = async (actor: Actor, query: Record<string, string | number>) => {
    const qs = new URLSearchParams(
      Object.entries({ from: D, to: D, ...query }).map(([k, v]): [string, string] => [
        k,
        String(v),
      ]),
    );
    const res = await call(actor, 'get', `/attendance/exceptions?${qs.toString()}`);
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status: 200 });
    return attendanceExceptionListSchema.parse(res.body);
  };
  /** Every id the reader may list, page by page (the shared test database accumulates rows). */
  const listIds = async (actor: Actor, query: Record<string, string | number> = {}) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 500; i++) {
      const page = await list(actor, { limit: 100, ...query, ...(cursor ? { cursor } : {}) });
      ids.push(...page.items.map((x) => x.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return ids;
  };

  /** A fresh adult with one engagement and assignments in the given programs. */
  async function person(
    programs: { programId: string; startDate?: string }[],
    age: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ): Promise<{ id: string; assignments: string[] }> {
    const id = await wc.person(owner, age);
    const eng = await wc.engagement(w.actors.safeguarding, id, {
      kind: age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-120),
    });
    const assignments: string[] = [];
    for (const p of programs) {
      assignments.push(
        (
          await wc.assignment(w.actors.safeguarding, eng.id, {
            positionId: w.positions.teacher,
            programId: p.programId,
            startDate: p.startDate ?? d(-100),
          })
        ).id,
      );
    }
    return { id, assignments };
  }

  async function auditRows(action: string, subjectId: string) {
    return prisma.auditEvent.findMany({
      where: { action, subjectId },
      orderBy: { occurredAt: 'asc' },
    });
  }

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    wc = workClient(app);
    w = await buildScopedWorld(app, today);
    owner = w.actors.owner;

    // A session-rules revision for the synthetic sessions (any revision satisfies the reference).
    const policy = await call(
      owner,
      'post',
      '/attendance/policies',
      {
        name: `Review fixture ${wc.letters()}`,
        reason: 'Synthetic test policy',
        revision: {
          mode: 'NONE',
          effectiveFrom: d(1),
          rules: {
            rounding: 'NONE',
            approval: { required: true, blockingExceptionTypes: [] },
            corrections: { employeeRequestsEnabled: false },
            recordingMethods: ['MANUAL'],
            kioskActions: [],
            session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
          },
        },
      },
      randomUUID(),
    );
    expect({ status: policy.status, body: policy.text.slice(0, 400) }).toMatchObject({
      status: 201,
    });
    revisionId = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM attendance_policy_revisions WHERE policy_id = ${(policy.body as { id: string }).id}::uuid`
    )[0]!.id;

    const reviewer = await customRole(
      app,
      'Attendance Reviewer',
      ['workforce.read', 'attendance.read', 'attendance.manage'],
      ['PROGRAM', 'ASSIGNED_PEOPLE'],
    );
    const reader = await customRole(
      app,
      'Attendance Reader',
      ['workforce.read', 'attendance.read'],
      ['PROGRAM'],
    );
    const minorsReviewer = (minorsReviewerRole = await customRole(
      app,
      'Attendance Minors Reviewer',
      ['workforce.read', 'workforce.read_minors', 'attendance.read', 'attendance.manage'],
      ['PROGRAM'],
    ));
    schoolRev = await scopedActor(app, 'School Reviewer', reviewer, 'PROGRAM', w.programs.school);
    weekendRev = await scopedActor(
      app,
      'Weekend Reviewer',
      reviewer,
      'PROGRAM',
      w.programs.weekend,
    );
    masjidRev = await scopedActor(app, 'Masjid Reviewer', reviewer, 'PROGRAM', w.programs.masjid);
    masjidReader = await scopedActor(app, 'Masjid Reader', reader, 'PROGRAM', w.programs.masjid);
    weekendMinorsRev = await scopedActor(
      app,
      'Weekend Minors Reviewer',
      minorsReviewer,
      'PROGRAM',
      w.programs.weekend,
    );
    mixedRev = await scopedActor(app, 'Mixed Reviewer', reviewer, 'PROGRAM', w.programs.school);
    await grantRole(app, mixedRev.user.id, { id: reader }, 'PROGRAM', {
      scopeId: w.programs.weekend,
    });
    await grantRole(app, mixedRev.user.id, { id: reader }, 'PROGRAM', {
      scopeId: w.programs.masjid,
    });
    orgRev = await actorWithPermissions(
      app,
      ['workforce.read', 'attendance.read', 'attendance.manage'],
      'Organization Attendance Reviewer',
    );
    // S's existing linked account gains attendance review over the people S supervises.
    await grantRole(app, w.actors.supervisorS.user.id, { id: reviewer }, 'ASSIGNED_PEOPLE', {
      scopeId: w.people.S,
    });
    supS = w.actors.supervisorS;
  }, 180_000);

  afterAll(async () => {
    await app?.close();
  });

  // =======================================================================================
  // Exceptions: visibility (D2) and coverage (D1)
  // =======================================================================================

  describe('exception visibility (D2)', () => {
    let tSchool: string;
    let tPerson: string;
    let iPerson: string;
    let iHidden: string;
    let iMasjid: string;

    beforeAll(async () => {
      tSchool = await exception(w.people.T, D, { owner: w.programs.school, type: 'LATE_START' });
      tPerson = await exception(w.people.T, D);
      iPerson = await exception(w.people.I, D);
      iHidden = await exception(w.people.I, D, { type: 'NETWORK_UNEXPECTED' });
      iMasjid = await exception(w.people.I, D, { owner: w.programs.masjid, type: 'LATE_START' });
    });

    it('ORGANIZATION readers see FULL items with subjects and details', async () => {
      const x = item(await detail(owner, tSchool));
      expect(x).toMatchObject({
        visibility: 'FULL',
        personId: w.people.T,
        ownerProgramId: w.programs.school,
        status: 'OPEN',
        version: 1,
        details: { synthetic: true },
      });
      expect(x.eventId).not.toBeNull();
      expect(item(await detail(orgRev, iHidden)).visibility).toBe('FULL');
    });

    it('a covering PROGRAM reader sees an assignment-owned item SCOPED (no subject ids, no details)', async () => {
      const x = item(await detail(schoolRev, tSchool));
      expect(x).toMatchObject({
        visibility: 'SCOPED',
        ownerProgramId: w.programs.school,
        eventId: null,
        sessionId: null,
        breakId: null,
        confirmationId: null,
        details: null,
      });
      expect(item(await detail(masjidRev, iMasjid)).visibility).toBe('SCOPED');
    });

    it('a Person-level item is MINIMAL for a reader covering every assignment, and indistinguishable from a missing id otherwise', async () => {
      const x = item(await detail(masjidRev, iPerson));
      expect(x).toMatchObject({
        visibility: 'MINIMAL',
        ownerProgramId: null,
        occurrenceId: null,
        eventId: null,
        details: null,
        resolvedByUserId: null,
        // D2 "no times" (review M2).
        createdAt: null,
        updatedAt: null,
      });
      // T holds School, Weekend, Supply (School) and Masjid assignments: School alone is partial.
      const hidden = await detail(schoolRev, tPerson);
      problem(hidden, 404, 'NOT_FOUND');
      expect(shape(hidden)).toEqual(shape(await detail(schoolRev, randomUUID())));
      // Another program's assignment-owned item is equally invisible.
      expect(shape(await detail(weekendRev, tSchool))).toEqual(
        shape(await detail(weekendRev, randomUUID())),
      );
    });

    it('the four OD-4 types stay hidden from PROGRAM and supervisor readers even when every assignment is covered', async () => {
      for (const type of [
        'UNSCHEDULED_ATTENDANCE',
        'AMBIGUOUS_ALLOCATION',
        'UNSCHEDULED_PRESENCE',
        'NETWORK_UNEXPECTED',
      ]) {
        const id =
          type === 'NETWORK_UNEXPECTED' ? iHidden : await exception(w.people.I, D, { type });
        expect(shape(await detail(masjidRev, id))).toEqual(
          shape(await detail(masjidRev, randomUUID())),
        );
        expect(await listIds(masjidRev, { type, programId: w.programs.masjid })).not.toContain(id);
        expect(item(await detail(owner, id)).visibility).toBe('FULL');
        problem(await resolve(masjidRev, id), 404, 'NOT_FOUND');
      }
    });

    it('lists apply the same rule: only covered, non-hidden items; programId filters', async () => {
      const school = await listIds(schoolRev, { programId: w.programs.school });
      expect(school).toContain(tSchool);
      expect(school).not.toContain(tPerson);
      expect(school).not.toContain(iPerson);
      const masjid = await listIds(masjidRev, { programId: w.programs.masjid });
      expect(masjid).toEqual(expect.arrayContaining([iPerson, iMasjid]));
      expect(masjid).not.toContain(iHidden);
      expect(masjid).not.toContain(tSchool);
      const all = await listIds(owner, { programId: w.programs.masjid });
      expect(all).toEqual(expect.arrayContaining([iPerson, iMasjid, iHidden, tPerson]));
      expect(all).not.toContain(tSchool);
    });

    it('PR #56 item 1: exceptions raised by the application get random UUIDv4 ids, so neither a MINIMAL id nor a list cursor encodes the creation time', async () => {
      // The single application path that creates exceptions (capture, detection, manual entry,
      // presence, derivation and reconciliation all call it).
      const created = new Date('2026-11-20T15:04:05.678Z');
      const raised: string[] = [];
      for (let i = 0; i < 3; i++) {
        const eventId = await event(w.people.I, D, `0${i + 6}:15`);
        const dedupe = `pr56-item1:${eventId}`;
        expect(
          await raiseException(prisma, {
            personId: w.people.I,
            localDate: D,
            type: 'MISSING_CLOCK_OUT',
            dedupe,
            details: { synthetic: true },
            now: created,
            eventId,
            // Fixture correction (§14.6 item 4): a MISSING_CLOCK_OUT names its session.
            sessionId: await fixtureSession(w.people.I, D),
          }),
        ).toBe(true);
        const [row] = await prisma.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM attendance_exceptions WHERE dedupe_key = ${dedupe}`;
        raised.push(row!.id);
      }
      /** The 48-bit Unix-millisecond prefix a UUIDv7 would carry. */
      const v7Millis = (id: string) => parseInt(id.replace(/-/g, '').slice(0, 12), 16);
      const timeless = (id: string) => {
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        // Not even approximately the creation time (a v7 id would be exact).
        expect(Math.abs(v7Millis(id) - created.getTime())).toBeGreaterThan(86_400_000);
      };
      for (const id of raised) {
        timeless(id);
        expect(item(await detail(masjidRev, id))).toMatchObject({
          id,
          visibility: 'MINIMAL',
          createdAt: null,
          updatedAt: null,
        });
      }
      // Page one item at a time so that every exposed id is also carried by a cursor.
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 200; i++) {
        const page = await list(masjidRev, {
          programId: w.programs.masjid,
          type: 'MISSING_CLOCK_OUT',
          limit: 1,
          ...(cursor ? { cursor } : {}),
        });
        for (const x of page.items) {
          timeless(x.id);
          seen.push(x.id);
        }
        cursor = page.nextCursor;
        if (!cursor) break;
        const [date, id] = cursor.split('.');
        expect(date).toBe(D);
        timeless(id!);
      }
      expect(seen).toEqual(expect.arrayContaining(raised));
    });

    it('a reader without attendance.read anywhere is refused (403) and audited', async () => {
      const before = await prisma.auditEvent.count({
        where: { action: 'access.denied', actorUserId: w.actors.payroll.user.id },
      });
      problem(
        await call(w.actors.payroll, 'get', `/attendance/exceptions?from=${D}&to=${D}`),
        403,
        'FORBIDDEN',
      );
      expect(
        await prisma.auditEvent.count({
          where: { action: 'access.denied', actorUserId: w.actors.payroll.user.id },
        }),
      ).toBeGreaterThan(before);
    });

    it('validates the list query (range, cursor)', async () => {
      problem(
        await call(owner, 'get', `/attendance/exceptions?from=${d(-40)}&to=${d(0)}`),
        400,
        'VALIDATION_FAILED',
      );
      // Unit-scoped readers list one program at a time (checkpoint §3.4); ORGANIZATION need not.
      problem(
        await call(schoolRev, 'get', `/attendance/exceptions?from=${D}&to=${D}`),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(supS, 'get', `/attendance/exceptions?from=${D}&to=${D}`),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(owner, 'get', `/attendance/exceptions?from=${D}&to=${D}&cursor=bad`),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(owner, 'get', `/attendance/exceptions/not-a-uuid`),
        400,
        'VALIDATION_FAILED',
      );
    });
  });

  describe('Person-level ownership (D1)', () => {
    it('supervision: an assignment-owned item of a supervised assignment, and a Person-level item of a generally supervised Person', async () => {
      const tWeekend = await exception(w.people.T, D, { owner: w.programs.weekend });
      expect(item(await detail(supS, tWeekend)).visibility).toBe('SCOPED');
      const vPerson = await exception(w.people.V, D);
      expect(item(await detail(supS, vPerson)).visibility).toBe('MINIMAL');
      // Weekend alone does not cover V (Weekend + Masjid).
      problem(await detail(weekendRev, vPerson), 404, 'NOT_FOUND');
      expect(item(await resolve(supS, vPerson)).status).toBe('RESOLVED');
      // T's Person-level items are not covered by S (S supervises only T's Weekend assignment).
      problem(await detail(supS, await exception(w.people.T, D)), 404, 'NOT_FOUND');
    });

    it('mixed programs: visible through read coverage but manage incomplete is 403 (audited), never a write', async () => {
      const id = await exception(w.people.T, D);
      expect(item(await detail(mixedRev, id)).visibility).toBe('MINIMAL');
      const res = await resolve(mixedRev, id);
      problem(res, 403, 'FORBIDDEN');
      const row = await prisma.$queryRaw<{ status: string; version: number }[]>`
        SELECT status::text, version FROM attendance_exceptions WHERE id = ${id}::uuid`;
      expect(row[0]).toEqual({ status: 'OPEN', version: 1 });
      expect(await auditRows('access.denied', id)).toHaveLength(1);
      // A School-owned item of the same Person is fully within School: allowed.
      const owned = await exception(w.people.T, D, { owner: w.programs.school });
      expect(item(await resolve(mixedRev, owned)).status).toBe('RESOLVED');
    });

    it('presence-only duties count: an assignment with no timed evidence on the date still has to be covered', async () => {
      // R works timed School duties and confirms Masjid presence duties; the exception concerns
      // a School session, but the Masjid assignment is in effect on the date too.
      const r = await person([{ programId: w.programs.school }, { programId: w.programs.masjid }]);
      const id = await exception(r.id, D);
      problem(await detail(schoolRev, id), 404, 'NOT_FOUND');
      problem(await resolve(schoolRev, id), 404, 'NOT_FOUND');
      problem(await detail(masjidRev, id), 404, 'NOT_FOUND');
      expect(item(await detail(orgRev, id)).visibility).toBe('FULL');
    });

    it('historical coverage: an ended assignment covers the dates it was in effect; a date with no assignment is ORGANIZATION only', async () => {
      const past = await exception(w.people.X, D);
      expect(item(await detail(schoolRev, past)).visibility).toBe('MINIMAL');
      expect(item(await resolve(schoolRev, past)).status).toBe('RESOLVED');
      // Evidence at local midnight today is always in the past.
      const now = await exception(w.people.X, today, { at: '00:00' });
      problem(await detail(schoolRev, now), 404, 'NOT_FOUND');
      problem(await resolve(schoolRev, now), 404, 'NOT_FOUND');
      expect(item(await detail(orgRev, now)).visibility).toBe('FULL');
    });

    it('supervision begun after the date never covers it', async () => {
      const p = await person([{ programId: w.programs.weekend }]);
      wc.ok(
        await call(
          w.actors.admin,
          'post',
          `/assignments/${p.assignments[0]}/supervision`,
          { supervisorPersonId: w.people.S, kind: 'PRIMARY', startDate: d(-2) },
          randomUUID(),
        ),
        201,
      );
      const before = await exception(p.id, d(-5));
      const after = await exception(p.id, d(-1));
      problem(await detail(supS, before), 404, 'NOT_FOUND');
      problem(await resolve(supS, before), 404, 'NOT_FOUND');
      expect(item(await detail(supS, after)).visibility).toBe('MINIMAL');
    });

    it('overnight sessions: every date the session touches is affected', async () => {
      // Q holds Masjid throughout and Weekend from d(-4): the d(-5)→d(-4) session touches Weekend.
      const q = await person([
        { programId: w.programs.masjid },
        { programId: w.programs.weekend, startDate: d(-4) },
      ]);
      const crossing = await exception(q.id, d(-5), { sessionId: await overnight(q.id, d(-5)) });
      problem(await detail(masjidRev, crossing), 404, 'NOT_FOUND');
      problem(await resolve(masjidRev, crossing), 404, 'NOT_FOUND');
      expect(item(await detail(owner, crossing)).sessionId).not.toBeNull();
      // A d(-8)→d(-7) session touches only Masjid: covered.
      const earlier = await exception(q.id, d(-8), { sessionId: await overnight(q.id, d(-8)) });
      expect(item(await detail(masjidRev, earlier)).visibility).toBe('MINIMAL');
      expect(item(await resolve(masjidRev, earlier)).status).toBe('RESOLVED');
    });

    it('an owner program in which the Person had no assignment on the date covers nobody', async () => {
      // Assignment-owned items need at least one in-effect assignment whose reliable program on
      // the date is the owner program (a transfer day or unknown context has none).
      const id = await exception(w.people.I, D, { owner: w.programs.school });
      problem(await detail(schoolRev, id), 404, 'NOT_FOUND');
      problem(await detail(masjidRev, id), 404, 'NOT_FOUND');
      expect(item(await detail(owner, id)).visibility).toBe('FULL');
    });
  });

  describe('protected Persons and isolation', () => {
    it('minors: hidden without workforce.read_minors (detail, write, list, paging); visible with it', async () => {
      const mx = await exception(w.people.M, D, { owner: w.programs.weekend });
      const adult = await exception(w.people.V, D, { owner: w.programs.weekend });
      expect(shape(await detail(weekendRev, mx))).toEqual(
        shape(await detail(weekendRev, randomUUID())),
      );
      problem(await resolve(weekendRev, mx), 404, 'NOT_FOUND');
      expect(shape(await detail(orgRev, mx))).toEqual(shape(await detail(orgRev, randomUUID())));
      expect(item(await detail(weekendMinorsRev, mx)).visibility).toBe('SCOPED');
      expect(item(await detail(owner, mx)).visibility).toBe('FULL');
      // Paging one item at a time never yields, skips to or counts the protected row.
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 200; i++) {
        const page = await list(weekendRev, {
          limit: 1,
          programId: w.programs.weekend,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...page.items.map((x) => x.id));
        expect(Object.keys(page)).toEqual(['items', 'nextCursor']);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toContain(adult);
      expect(seen).not.toContain(mx);
      expect(await listIds(weekendMinorsRev, { programId: w.programs.weekend })).toContain(mx);
    });

    describe('protected-Person read audit (Owner review, item 4)', () => {
      const PD = d(-41); // a date only these tests use
      const ACTION = 'attendance.exception.protected_viewed';
      const viewed = (personId: string) =>
        prisma.auditEvent.findMany({
          where: { action: ACTION, subjectId: personId },
          orderBy: { occurredAt: 'asc' },
        });
      const minorReader = () =>
        actorWithPermissions(
          app,
          ['workforce.read', 'workforce.read_minors', 'attendance.read'],
          'Synthetic Protected Reader',
        );

      it('a successful read is audited once per protected Person, with minimal metadata; adult reads and refusals are not', async () => {
        const m1 = await exception(w.people.M, PD, { owner: w.programs.weekend });
        const m2 = await exception(w.people.M, PD, { owner: w.programs.weekend, at: '10:00' });
        const adult = await exception(w.people.V, PD, { owner: w.programs.weekend });
        const reader = await minorReader();
        const before = (await viewed(w.people.M)).length;
        const beforeV = (await viewed(w.people.V)).length;

        expect(item(await detail(reader, m1)).visibility).toBe('FULL');
        let rows = await viewed(w.people.M);
        expect(rows).toHaveLength(before + 1);
        expect(rows.at(-1)).toMatchObject({
          actorUserId: reader.user.id,
          subjectType: 'person',
          outcome: 'SUCCESS',
        });
        expect(rows.at(-1)!.details).toEqual({
          view: 'attendance_exceptions',
          operation: 'detail',
          items: 1,
        });

        // A list page with two of M's items and one adult item: one row for M (items: 2).
        const page = await list(reader, { from: PD, to: PD, limit: 100 });
        const ids = page.items.map((x) => x.id);
        expect(ids).toEqual(expect.arrayContaining([m1, m2, adult]));
        rows = await viewed(w.people.M);
        expect(rows).toHaveLength(before + 2);
        expect(rows.at(-1)!.details).toEqual({
          view: 'attendance_exceptions',
          operation: 'list',
          items: page.items.filter((x) => x.personId === w.people.M).length,
        });
        expect(JSON.stringify(rows.at(-1)!.details)).not.toContain(m1);

        // Adults are not audited; refusals and hidden rows write nothing.
        item(await detail(reader, adult));
        problem(await detail(weekendRev, m1), 404, 'NOT_FOUND');
        expect(
          await listIds(weekendRev, { from: PD, to: PD, programId: w.programs.weekend }),
        ).not.toContain(m1);
        expect(await viewed(w.people.M)).toHaveLength(before + 2);
        expect(await viewed(w.people.V)).toHaveLength(beforeV);
      });

      it('a failed audit write is a generic 503 without exception data', async () => {
        const mx = await exception(w.people.M, PD, { owner: w.programs.weekend, at: '11:00' });
        const reader = await minorReader();
        const before = (await viewed(w.people.M)).length;
        await prisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION test_fail_exception_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.action = '${ACTION}' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
            RETURN NEW;
          END $$`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER test_fail_exception_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_exception_audit()`,
        );
        try {
          const one = await detail(reader, mx);
          problem(one, 503, 'SERVICE_UNAVAILABLE');
          expect(Object.keys(JSON.parse(one.text) as object)).not.toContain('personId');
          const many = await call(
            reader,
            'get',
            `/attendance/exceptions?from=${PD}&to=${PD}&limit=100`,
          );
          problem(many, 503, 'SERVICE_UNAVAILABLE');
          expect(many.text).not.toContain(mx);
          expect(Object.keys(JSON.parse(many.text) as object)).not.toContain('items');
        } finally {
          await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_exception_audit ON audit_events`);
          await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_exception_audit()`);
        }
        expect(await viewed(w.people.M)).toHaveLength(before);
      });

      it('review F3: revalidation never widens; a FULL read needs organization-wide read still', async () => {
        const mx = await exception(w.people.M, PD, { owner: w.programs.weekend, at: '13:00' });
        const before = (await viewed(w.people.M)).length;
        // Two routes: ORGANIZATION read (FULL) and a PROGRAM Weekend grant with read_minors.
        const r = await scopedActor(
          app,
          'Two-route Reader',
          minorsReviewerRole,
          'PROGRAM',
          w.programs.weekend,
        );
        const orgRead = await customRole(
          app,
          'Organization Minors Reader',
          ['workforce.read', 'workforce.read_minors', 'attendance.read'],
          ['ORGANIZATION'],
        );
        await grantRole(app, r.user.id, { id: orgRead }, 'ORGANIZATION');
        expect(item(await detail(r, mx)).visibility).toBe('FULL');
        const audited = (await viewed(w.people.M)).length;
        expect(audited).toBe(before + 1);
        const holder = await connect(process.env.DATABASE_URL);
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
            ACCESS_CONTROL_LOCK_KEY.toString(),
          ]);
          const pending = detail(r, mx).then((x) => x);
          for (let i = 0; i < 400; i++) {
            const n = await prisma.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (Number(n[0]?.n ?? 0) > 0) break;
            await new Promise((r2) => setTimeout(r2, 10));
          }
          await holder.query(
            "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1 AND scope_type = 'ORGANIZATION'",
            [r.user.id],
          );
          await holder.query('COMMIT');
          const res = await pending;
          expect(shape(res)).toEqual(shape(await detail(owner, randomUUID())));
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end();
        }
        expect(await viewed(w.people.M)).toHaveLength(audited);
        // Through the remaining PROGRAM route the item is SCOPED (and audited).
        expect(item(await detail(r, mx)).visibility).toBe('SCOPED');
      });

      it('a grant revoked before the audit transaction completes prevents release (revalidated)', async () => {
        const mx = await exception(w.people.M, PD, { owner: w.programs.weekend, at: '12:00' });
        const before = (await viewed(w.people.M)).length;
        const holder = await connect(process.env.DATABASE_URL);
        const waitForLockWaiter = async () => {
          for (let i = 0; i < 400; i++) {
            const r = await prisma.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            if (Number(r[0]?.n ?? 0) > 0) return;
            await new Promise((r2) => setTimeout(r2, 10));
          }
          throw new Error('no lock waiter appeared');
        };
        try {
          for (const op of ['detail', 'list'] as const) {
            const reader = await minorReader();
            await holder.query('BEGIN');
            await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
              ACCESS_CONTROL_LOCK_KEY.toString(),
            ]);
            const pending = (
              op === 'detail'
                ? detail(reader, mx)
                : call(reader, 'get', `/attendance/exceptions?from=${PD}&to=${PD}&limit=100`)
            ).then((r) => r);
            await waitForLockWaiter();
            await holder.query(
              "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1",
              [reader.user.id],
            );
            await holder.query('COMMIT');
            const res = await pending;
            if (op === 'detail') {
              expect(shape(res)).toEqual(shape(await detail(owner, randomUUID())));
            } else {
              problem(res, 503, 'SERVICE_UNAVAILABLE');
            }
            const keys = Object.keys(JSON.parse(res.text) as object);
            expect(keys).not.toContain('personId');
            expect(keys).not.toContain('items');
          }
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end();
        }
        expect(await viewed(w.people.M)).toHaveLength(before);
      });
    });

    it('unknown-age Persons are protected the same way', async () => {
      const ux = await exception(w.people.U, D, { owner: w.programs.masjid });
      problem(await detail(masjidRev, ux), 404, 'NOT_FOUND');
      expect(await listIds(masjidRev, { programId: w.programs.masjid })).not.toContain(ux);
    });

    it('ids of other Persons and programs answer exactly like ids that do not exist', async () => {
      const other = await exception(w.people.I, D, { owner: w.programs.masjid });
      const missing = randomUUID();
      expect(shape(await detail(schoolRev, other))).toEqual(
        shape(await detail(schoolRev, missing)),
      );
      expect(shape(await resolve(schoolRev, other))).toEqual(
        shape(await resolve(schoolRev, missing)),
      );
      const res = attendanceExceptionBulkResultSchema.parse(
        wc.ok(
          await bulk(schoolRev, [
            { id: other, version: 1 },
            { id: missing, version: 1 },
          ]),
          200,
        ).body,
      );
      expect(res.results.map((r) => r.outcome)).toEqual(['NOT_FOUND', 'NOT_FOUND']);
    });
  });

  // =======================================================================================
  // Exceptions: lifecycle, separation of duties (D3), concurrency, audit
  // =======================================================================================

  describe('lifecycle', () => {
    it('resolve and dismiss with a reason, then refuse stale versions and closed items', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      problem(await resolve(masjidRev, id, 7), 409, 'CONFLICT');
      const x = item(await resolve(masjidRev, id));
      expect(x).toMatchObject({
        status: 'RESOLVED',
        version: 2,
        resolvedByUserId: masjidRev.user.id,
        resolutionReason: 'Checked with the program lead (synthetic)',
      });
      expect(x.resolvedAt).not.toBeNull();
      problem(await resolve(masjidRev, id, 2), 409, 'EXCEPTION_STATE');
      problem(await dismiss(masjidRev, id, 2), 409, 'EXCEPTION_STATE');
      const audit = await auditRows('attendance.exception.resolved', id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actorUserId: masjidRev.user.id,
        subjectType: 'attendance_exception',
        reason: 'Checked with the program lead (synthetic)',
        outcome: 'SUCCESS',
      });
      expect(audit[0]!.details).toMatchObject({ previousStatus: 'OPEN', version: 2 });

      const y = await exception(w.people.I, D, { owner: w.programs.masjid });
      expect(item(await dismiss(masjidRev, y)).status).toBe('DISMISSED');
      expect(await auditRows('attendance.exception.dismissed', y)).toHaveLength(1);
    });

    it('validates the resolve body (reason, no link or allocation in this batch, read-only reviewers)', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      problem(
        await call(masjidRev, 'post', `/attendance/exceptions/${id}/resolve`, {
          version: 1,
          resolution: 'RESOLVED',
          reason: 'no',
        }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await resolve(masjidRev, id, 1, { linkOccurrenceId: randomUUID() }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await resolve(masjidRev, id, 1, { allocateToAssignmentId: randomUUID() }),
        400,
        'VALIDATION_FAILED',
      );
      problem(await resolve(masjidReader, id), 403, 'FORBIDDEN');
      expect(item(await resolve(masjidRev, id, 1, { linkOccurrenceId: null })).status).toBe(
        'RESOLVED',
      );
    });

    it('reopen is ORGANIZATION attendance.reopen only; it clears the resolution and the audit keeps it', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      item(await dismiss(masjidRev, id));
      problem(await reopen(masjidRev, id, 2), 403, 'FORBIDDEN');
      problem(await reopen(w.actors.admin, id, 2), 403, 'FORBIDDEN');
      problem(await reopen(owner, id, 1), 409, 'CONFLICT');
      const x = item(await reopen(owner, id, 2));
      expect(x).toMatchObject({
        status: 'OPEN',
        version: 3,
        resolvedByUserId: null,
        resolutionReason: null,
        resolvedAt: null,
      });
      problem(await reopen(owner, id, 3), 409, 'EXCEPTION_STATE');
      const audit = await auditRows('attendance.exception.reopened', id);
      expect(audit).toHaveLength(1);
      expect(audit[0]!.details).toMatchObject({
        previousStatus: 'DISMISSED',
        previousResolvedById: masjidRev.user.id,
        previousResolutionReason: 'Not an issue (synthetic)',
        version: 3,
      });
      // Reopened items can be decided again.
      expect(item(await resolve(masjidRev, id, 3)).status).toBe('RESOLVED');
    });

    it('a dismissed exception keeps its dedupe key: the same cause is never raised again (AT78)', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      item(await dismiss(masjidRev, id));
      const ev = await event(w.people.I, D);
      await expect(
        prisma.$executeRaw`
          INSERT INTO attendance_exceptions (id, person_id, local_date, type, severity, event_id,
            session_id, dedupe_key)
          VALUES (${randomUUID()}::uuid, ${w.people.I}::uuid, ${D}::date, 'MISSING_CLOCK_OUT',
            'REVIEW', ${ev}::uuid, ${await fixtureSession(w.people.I, D)}::uuid, ${`test:${id}`})`,
      ).rejects.toThrow(/dedupe_key|unique/i);
    });

    it('bulk dismissal reports one outcome per item in one transaction', async () => {
      const a = await exception(w.people.I, D, { owner: w.programs.masjid });
      const b = await exception(w.people.I, D, { owner: w.programs.masjid });
      const c = await exception(w.people.I, D, { owner: w.programs.masjid });
      item(await resolve(masjidRev, c));
      const hidden = await exception(w.people.I, D, { type: 'AMBIGUOUS_ALLOCATION' });
      const res = attendanceExceptionBulkResultSchema.parse(
        wc.ok(
          await bulk(masjidRev, [
            { id: a, version: 1 },
            { id: b, version: 9 },
            { id: c, version: 2 },
            { id: hidden, version: 1 },
          ]),
          200,
        ).body,
      );
      expect(res.results).toEqual([
        { id: a, outcome: 'DISMISSED', version: 2 },
        { id: b, outcome: 'CONFLICT', version: null },
        { id: c, outcome: 'EXCEPTION_STATE', version: null },
        { id: hidden, outcome: 'NOT_FOUND', version: null },
      ]);
      const dismissed = await auditRows('attendance.exception.dismissed', a);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0]!.details).toMatchObject({ bulk: true });
      // Bulk validation: duplicates, empty and oversized requests.
      problem(
        await bulk(masjidRev, [
          { id: a, version: 1 },
          { id: a.toUpperCase(), version: 1 },
        ]),
        400,
        'VALIDATION_FAILED',
      );
      problem(await bulk(masjidRev, []), 400, 'VALIDATION_FAILED');
      problem(
        await bulk(
          masjidRev,
          Array.from({ length: 101 }, () => ({ id: randomUUID(), version: 1 })),
        ),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('bulk dismissal reports FORBIDDEN for a visible but not fully managed item, audited', async () => {
      const partial = await exception(w.people.T, D);
      const owned = await exception(w.people.T, D, { owner: w.programs.school });
      const res = attendanceExceptionBulkResultSchema.parse(
        wc.ok(
          await bulk(mixedRev, [
            { id: partial, version: 1 },
            { id: owned, version: 1 },
          ]),
          200,
        ).body,
      );
      expect(res.results.map((r) => r.outcome)).toEqual(['FORBIDDEN', 'DISMISSED']);
      const denied = await auditRows('access.denied', partial);
      expect(denied).toHaveLength(1);
      expect(denied[0]!.details).toMatchObject({ bulk: true });
    });
  });

  describe('separation of duties (D3)', () => {
    let self: { id: string; assignments: string[] };
    let reviewer: Actor; // ORGANIZATION read + manage + reopen, linked to `self`

    beforeAll(async () => {
      self = await person([{ programId: w.programs.masjid }]);
      reviewer = await actorWithPermissions(
        app,
        [
          'workforce.read',
          'attendance.read',
          'attendance.manage',
          'attendance.approve',
          'attendance.reopen',
        ],
        'Linked Organization Reviewer',
      );
      await fixtureLink(prisma, reviewer.user.id, self.id);
    });

    it('nobody resolves or dismisses their own exception (403 SELF_ENTRY, audited, no override)', async () => {
      const own = await exception(self.id, D, { owner: w.programs.masjid });
      const res = await resolve(reviewer, own);
      problem(res, 403, 'SELF_ENTRY');
      problem(await dismiss(reviewer, own), 403, 'SELF_ENTRY');
      const denied = await auditRows('access.denied', own);
      expect(denied).toHaveLength(2);
      expect(denied[0]!.details).toMatchObject({ where: 'self_review' });
      expect(item(await detail(owner, own)).status).toBe('OPEN');
      // Someone else may.
      expect(item(await resolve(masjidRev, own)).status).toBe('RESOLVED');
    });

    it('nobody reopens their own exception', async () => {
      const own = await exception(self.id, D, { owner: w.programs.masjid });
      item(await dismiss(masjidRev, own));
      problem(await reopen(reviewer, own, 2), 403, 'SELF_ENTRY');
      expect(item(await reopen(owner, own, 2)).status).toBe('OPEN');
    });

    it('a bulk request cannot bypass it: own items are SELF_ENTRY, the others proceed', async () => {
      const own = await exception(self.id, D, { owner: w.programs.masjid });
      const other = await exception(w.people.I, D, { owner: w.programs.masjid });
      const res = attendanceExceptionBulkResultSchema.parse(
        wc.ok(
          await bulk(reviewer, [
            { id: own, version: 1 },
            { id: other, version: 1 },
          ]),
          200,
        ).body,
      );
      expect(res.results).toEqual([
        { id: own, outcome: 'SELF_ENTRY', version: null },
        { id: other, outcome: 'DISMISSED', version: 2 },
      ]);
      expect(item(await detail(owner, own)).status).toBe('OPEN');
      expect(await auditRows('access.denied', own)).toHaveLength(1);
    });

    it('the database refuses a self-review too (defence in depth)', async () => {
      const own = await exception(self.id, D, { owner: w.programs.masjid });
      await expect(
        prisma.$executeRaw`
          UPDATE attendance_exceptions SET status = 'DISMISSED', resolved_by_id = ${reviewer.user.id}::uuid,
            resolution_reason = 'Self (synthetic)', resolved_at = now(), version = version + 1
          WHERE id = ${own}::uuid`,
      ).rejects.toThrow(/own/i);
    });
  });

  describe('separation of duties with link history (Owner review, item 3)', () => {
    let lc: ReturnType<typeof linkClient>;
    const perms = [
      'workforce.read',
      'attendance.read',
      'attendance.manage',
      'attendance.approve',
      'attendance.reopen',
    ] as const;
    /** An ORGANIZATION reviewer (no read_minors), never linked. */
    const reviewer = (name: string) => actorWithPermissions(app, [...perms], name);
    /** Link through the real API; linking ends the account's sessions (B13-8). */
    const linkApi = async (a: Actor, personId: string): Promise<Actor> => {
      await lc.link(owner, a.user.id, personId);
      return lc.signInAgain(a);
    };
    const unlinkApi = async (a: Actor, personId: string) =>
      wc.ok(await lc.unlinkCall(owner, personId, a.user.id), 200);
    const basisOf = async (subjectId: string) =>
      (await auditRows('access.denied', subjectId)).map(
        (r) => (r.details as { basis?: string } | null)?.basis,
      );
    const rejectRequest = (a: Actor, id: string) =>
      call(a, 'post', `/attendance/correction-requests/${id}/reject`, {
        version: 1,
        reason: 'Not supported (synthetic)',
      });
    /** A request by the Person's own (fixture-linked) account, as the database requires. */
    async function request(personId: string): Promise<string> {
      const requester = await actorWith(app, ['EMPLOYEE'], 'Synthetic Requester');
      await fixtureLink(prisma, requester.user.id, personId);
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date,
          kind, proposed, reason)
        VALUES (${id}::uuid, ${personId}::uuid, ${requester.user.id}::uuid, ${D}::date,
          'OTHER', '{}'::jsonb, 'Synthetic request')`;
      return id;
    }

    beforeAll(() => {
      lc = linkClient(app, wc);
    });

    it('unlinking does not open a way around D3: resolve, dismiss, reopen and bulk stay SELF_ENTRY', async () => {
      const p = await person([{ programId: w.programs.masjid }]);
      const q = await person([{ programId: w.programs.masjid }]);
      let a = await reviewer('Formerly Linked Reviewer');
      a = await linkApi(a, p.id);
      await unlinkApi(a, p.id);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).personId).toBe(
        null,
      );
      const own = await exception(p.id, D, { owner: w.programs.masjid });
      const other = await exception(q.id, D, { owner: w.programs.masjid });
      const refused = problem(await resolve(a, own), 403, 'SELF_ENTRY');
      expect(refused.detail).toMatch(/your own attendance/);
      problem(await dismiss(a, own), 403, 'SELF_ENTRY');
      const res = attendanceExceptionBulkResultSchema.parse(
        wc.ok(
          await bulk(a, [
            { id: own, version: 1 },
            { id: other, version: 1 },
          ]),
          200,
        ).body,
      );
      expect(res.results).toEqual([
        { id: own, outcome: 'SELF_ENTRY', version: null },
        { id: other, outcome: 'DISMISSED', version: 2 },
      ]);
      expect(await basisOf(own)).toEqual(['history', 'history', 'history']);
      // Someone else resolves it; the formerly linked account cannot reopen it.
      item(await resolve(masjidRev, own));
      problem(await reopen(a, own, 2), 403, 'SELF_ENTRY');
      expect(item(await detail(owner, own))).toMatchObject({ status: 'RESOLVED', version: 2 });
    });

    it('relinking to another Person: both Persons are refused, an unrelated Person is not', async () => {
      const p = await person([{ programId: w.programs.masjid }]);
      const q = await person([{ programId: w.programs.masjid }]);
      const r = await person([{ programId: w.programs.masjid }]);
      let a = await reviewer('Relinked Reviewer');
      a = await linkApi(a, p.id);
      await unlinkApi(a, p.id);
      a = await linkApi(a, q.id);
      const exP = await exception(p.id, D, { owner: w.programs.masjid });
      const exQ = await exception(q.id, D, { owner: w.programs.masjid });
      const exR = await exception(r.id, D, { owner: w.programs.masjid });
      problem(await resolve(a, exP), 403, 'SELF_ENTRY');
      problem(await resolve(a, exQ), 403, 'SELF_ENTRY');
      expect(await basisOf(exP)).toEqual(['history']);
      expect(await basisOf(exQ)).toEqual(['current']);
      expect(item(await resolve(a, exR)).status).toBe('RESOLVED');
      // Linked to the first Person again: still consistent, still refused for both.
      await unlinkApi(a, q.id);
      a = await linkApi(a, p.id);
      problem(await dismiss(a, exQ), 403, 'SELF_ENTRY');
      const exR2 = await exception(r.id, D, { owner: w.programs.masjid });
      expect(item(await dismiss(a, exR2)).status).toBe('DISMISSED');
    });

    it('correction requests: an account once linked to the Person never rejects them', async () => {
      const p = await person([{ programId: w.programs.masjid }]);
      let a = await reviewer('Formerly Linked Decider');
      a = await linkApi(a, p.id);
      await unlinkApi(a, p.id);
      const id = await request(p.id);
      const res = problem(await rejectRequest(a, id), 403, 'SELF_APPROVAL');
      expect(res.detail).toMatch(/your own correction request/);
      expect(await basisOf(id)).toEqual(['history']);
      expect(corr(await rejectRequest(masjidRev, id)).status).toBe('REJECTED');
    });

    it('a link with no audited record makes the history unverifiable: every review action fails closed', async () => {
      const p = await person([{ programId: w.programs.masjid }]);
      const unrelated = await person([{ programId: w.programs.masjid }]);
      const a = await reviewer('Unverifiable Reviewer');
      // Written outside the API: no `workforce.account.linked` record exists.
      await prisma.$executeRaw`UPDATE users SET person_id = ${p.id}::uuid WHERE id = ${a.user.id}::uuid`;
      const ex = await exception(unrelated.id, D, { owner: w.programs.masjid });
      const res = problem(await resolve(a, ex), 403, 'SELF_ENTRY');
      expect(res.detail).toBe(LINK_HISTORY_UNVERIFIED);
      expect(await basisOf(ex)).toEqual(['unverified']);
      const b = attendanceExceptionBulkResultSchema.parse(
        wc.ok(await bulk(a, [{ id: ex, version: 1 }]), 200).body,
      );
      expect(b.results).toEqual([{ id: ex, outcome: 'SELF_ENTRY', version: null }]);
      const reqId = await request(unrelated.id);
      problem(await rejectRequest(a, reqId), 403, 'SELF_APPROVAL');
      expect(item(await detail(owner, ex)).status).toBe('OPEN');

      // An unlink outside the API after an audited link is unverifiable as well.
      let c = await reviewer('Silently Unlinked Reviewer');
      c = await linkApi(c, (await person([{ programId: w.programs.masjid }])).id);
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${c.user.id}::uuid`;
      problem(await resolve(c, ex), 403, 'SELF_ENTRY');
      expect(await basisOf(ex)).toEqual(['unverified', 'unverified', 'unverified']);
    });

    it('review F1: an id whose last groups are all digits is stored intact by the real audit path', async () => {
      const audit = app.get(AuditService);
      const userId = '01a24c2e-0fb8-7abc-8123-456789012345';
      const personId = '01a24c2e-0fb8-7abc-9123-456789012345';
      const rec = await audit.record({
        action: 'access.denied',
        outcome: 'DENIED',
        actor: { type: 'SYSTEM', label: 'synthetic redaction probe' },
        subject: { type: 'person', id: personId },
        details: { userId, personId, where: 'redaction_probe' },
      });
      const row = await prisma.auditEvent.findUniqueOrThrow({ where: { id: rec.id } });
      expect(row.details).toMatchObject({ userId, personId });
    });

    it('review F1: a link record whose account cannot be read makes that Person unreviewable for everyone', async () => {
      const p = await person([{ programId: w.programs.masjid }]);
      const other = await person([{ programId: w.programs.masjid }]);
      // A record as redaction stored it before the fix: the account id is masked.
      await prisma.$executeRaw`
        INSERT INTO audit_events (id, actor_type, actor_label, action, outcome, source,
          subject_type, subject_id, details)
        VALUES (gen_random_uuid(), 'SYSTEM', 'test fixture', 'workforce.account.linked', 'SUCCESS',
          'SEED', 'person', ${p.id}, ${JSON.stringify({ userId: '01a24c2e-0fb8-7abc-[REDACTED]', personId: p.id })}::jsonb)`;
      const a = await reviewer('Unrelated Reviewer');
      const ex = await exception(p.id, D, { owner: w.programs.masjid });
      const res = problem(await resolve(a, ex), 403, 'SELF_ENTRY');
      expect(res.detail).toBe(LINK_HISTORY_UNVERIFIED);
      expect(await basisOf(ex)).toEqual(['unverified']);
      const b = attendanceExceptionBulkResultSchema.parse(
        wc.ok(await bulk(a, [{ id: ex, version: 1 }]), 200).body,
      );
      expect(b.results[0]!.outcome).toBe('SELF_ENTRY');
      // Only that Person: the same reviewer reviews another Person normally.
      const fine = await exception(other.id, D, { owner: w.programs.masjid });
      expect(item(await resolve(a, fine)).status).toBe('RESOLVED');
    });

    it('review F4: a history or unverified refusal never reveals an item the caller cannot see', async () => {
      // An unverified account (linked outside the API) without workforce.read_minors.
      const a = await reviewer('Unverified Reviewer Without Minors');
      const somebody = await person([{ programId: w.programs.masjid }]);
      await prisma.$executeRaw`UPDATE users SET person_id = ${somebody.id}::uuid WHERE id = ${a.user.id}::uuid`;
      const hidden = await exception(w.people.M, D, { owner: w.programs.weekend });
      expect(shape(await resolve(a, hidden))).toEqual(shape(await resolve(a, randomUUID())));
      const b = attendanceExceptionBulkResultSchema.parse(
        wc.ok(await bulk(a, [{ id: hidden, version: 1 }]), 200).body,
      );
      expect(b.results).toEqual([{ id: hidden, outcome: 'NOT_FOUND', version: null }]);
      expect(await basisOf(hidden)).toEqual([]);
      // A visible item is still refused as self-review.
      const visible = await exception(w.people.I, D, { owner: w.programs.masjid });
      problem(await resolve(a, visible), 403, 'SELF_ENTRY');
    });

    it('a review racing an unlink is refused whichever commits first; nothing changes', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await person([{ programId: w.programs.masjid }]);
        let a = await reviewer(`Racing Reviewer ${i}`);
        a = await linkApi(a, p.id);
        const ex = await exception(p.id, D, { owner: w.programs.masjid });
        const [unlinked, resolved] = await Promise.all([
          lc.unlinkCall(owner, p.id, a.user.id),
          resolve(a, ex),
        ]);
        expect(unlinked.status).toBe(200);
        problem(resolved, 403, 'SELF_ENTRY');
        expect(item(await detail(owner, ex))).toMatchObject({ status: 'OPEN', version: 1 });
        expect(await auditRows('attendance.exception.resolved', ex)).toHaveLength(0);
      }
    });
  });

  describe('concurrency', () => {
    it('two resolutions of one version: exactly one succeeds, the other is a CONFLICT', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      const [a, b] = await Promise.all([resolve(masjidRev, id), dismiss(owner, id)]);
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(['CONFLICT', 'EXCEPTION_STATE']).toContain(shape(loser).code);
      const audits =
        (await auditRows('attendance.exception.resolved', id)).length +
        (await auditRows('attendance.exception.dismissed', id)).length;
      expect(audits).toBe(1);
      expect(item(await detail(owner, id)).version).toBe(2);
    });

    it('bulk and single dismissal of the same item: one change only', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      const [single, many] = await Promise.all([
        dismiss(masjidRev, id),
        bulk(owner, [{ id, version: 1 }]),
      ]);
      const bulkOutcome = attendanceExceptionBulkResultSchema.parse(many.body).results[0]!.outcome;
      expect([single.status === 200, bulkOutcome === 'DISMISSED'].filter(Boolean)).toHaveLength(1);
      expect(await auditRows('attendance.exception.dismissed', id)).toHaveLength(1);
    });

    it('two reopens of one version: exactly one succeeds and is audited once', async () => {
      const id = await exception(w.people.I, D, { owner: w.programs.masjid });
      item(await dismiss(masjidRev, id));
      const second = await actorWith(app, ['OWNER'], 'Synthetic Second Owner');
      const [r1, r2] = await Promise.all([reopen(owner, id, 2), reopen(second, id, 2)]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      expect(shape(r1.status === 409 ? r1 : r2).code).toBe('CONFLICT');
      expect(await auditRows('attendance.exception.reopened', id)).toHaveLength(1);
      expect(item(await detail(owner, id))).toMatchObject({ status: 'OPEN', version: 3 });
    });
  });

  // =======================================================================================
  // Correction requests (D4, D5)
  // =======================================================================================

  describe('correction requests', () => {
    const create = (actor: Actor, body: object, key = randomUUID()) =>
      call(actor, 'post', '/me/attendance/correction-requests', body, key);
    const withdraw = (actor: Actor, id: string, version: number) =>
      call(actor, 'post', `/me/attendance/correction-requests/${id}/withdraw`, { version });
    const reject = (actor: Actor, id: string, version = 1) =>
      call(actor, 'post', `/attendance/correction-requests/${id}/reject`, {
        version,
        reason: 'Evidence shows the original time (synthetic)',
      });
    const missing = (date = D, hhmm = '09:00') => ({
      kind: 'MISSING_PUNCH',
      localDate: date,
      reason: 'Forgot to clock in (synthetic)',
      proposed: { type: 'CLOCK_IN', occurredAt: at(date, hhmm) },
    });
    const listRequests = async (actor: Actor, query: Record<string, string | number> = {}) => {
      const qs = new URLSearchParams(
        Object.entries({ limit: 100, ...query }).map(([k, v]): [string, string] => [k, String(v)]),
      );
      const res = await call(actor, 'get', `/attendance/correction-requests?${qs.toString()}`);
      expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status: 200 });
      return attendanceCorrectionListSchema.parse(res.body);
    };
    /** Every request the reviewer may list, page by page. */
    const allRequests = async (actor: Actor, query: Record<string, string | number> = {}) => {
      const out: AttendanceCorrectionRequest[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 500; i++) {
        const page = await listRequests(actor, { ...query, ...(cursor ? { cursor } : {}) });
        out.push(...page.items);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return out;
    };

    /** A Person with the given programs and a linked EMPLOYEE (SELF) account. */
    async function employee(
      programs: { programId: string; startDate?: string }[],
      age: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
    ) {
      const p = await person(programs, age);
      const actor = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
      await fixtureLink(prisma, actor.user.id, p.id);
      return { ...p, actor };
    }

    let e: Awaited<ReturnType<typeof employee>>;
    beforeAll(async () => {
      e = await employee([{ programId: w.programs.school }]);
    });

    it('submits each kind (SELF), idempotently, never showing the decider to the requester', async () => {
      const key = randomUUID();
      const body = missing();
      const first = corr(await create(e.actor, body, key), 201);
      expect(first).toMatchObject({
        personId: e.id,
        kind: 'MISSING_PUNCH',
        status: 'SUBMITTED',
        version: 1,
        decidedByUserId: null,
      });
      const replay = await create(e.actor, body, key);
      expect(corr(replay, 201).id).toBe(first.id);
      const ev = await event(e.id, D, '08:00');
      corr(
        await create(e.actor, {
          kind: 'WRONG_TIME',
          localDate: D,
          reason: 'Clocked in late by mistake (synthetic)',
          proposed: { eventId: ev, correctedOccurredAt: at(D, '07:45') },
        }),
        201,
      );
      corr(
        await create(e.actor, {
          kind: 'WRONG_ASSIGNMENT',
          localDate: D,
          reason: 'This was my other duty (synthetic)',
          proposed: { assignmentId: e.assignments[0], eventId: ev },
        }),
        201,
      );
      corr(
        await create(e.actor, {
          kind: 'OTHER',
          localDate: D,
          reason: 'Something else is wrong (synthetic)',
          proposed: {},
        }),
        201,
      );
      const audit = await auditRows('attendance.correction_request.submitted', first.id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorUserId: e.actor.user.id, outcome: 'SUCCESS' });
      // Withdraw the four so the limit tests below start clean.
      for (const r of (await allRequests(owner)).filter((x) => x.personId === e.id)) {
        corr(await withdraw(e.actor, r.id, r.version));
      }
    });

    it('validates proposals: dates, instants, and ids that are not the requester’s own (identical 400)', async () => {
      problem(await create(e.actor, missing(d(1))), 400, 'VALIDATION_FAILED');
      problem(
        await create(e.actor, {
          ...missing(),
          proposed: { type: 'CLOCK_IN', occurredAt: at(d(-4), '09:00') },
        }),
        400,
        'VALIDATION_FAILED',
      );
      problem(await create(e.actor, missing(d(-150))), 409, 'ASSIGNMENT_NOT_IN_EFFECT');
      problem(
        await create(e.actor, {
          ...missing(),
          proposed: { type: 'CLOCK_IN', occurredAt: '2026-01-01T09:00:00' },
        }),
        400,
        'VALIDATION_FAILED',
      );
      const wrongTime = (eventId: string) => ({
        kind: 'WRONG_TIME',
        localDate: D,
        reason: 'Wrong time (synthetic)',
        proposed: { eventId, correctedOccurredAt: at(D, '07:45') },
      });
      const othersEvent = await event(w.people.I, D, '08:00');
      const a = await create(e.actor, wrongTime(othersEvent));
      problem(a, 400, 'VALIDATION_FAILED');
      const unknown = await create(e.actor, wrongTime(randomUUID()));
      expect(shape(a)).toEqual(shape(unknown));
      expect(problemDetailsSchema.parse(a.body).errors).toEqual(
        problemDetailsSchema.parse(unknown.body).errors,
      );
      const wrongAssignment = (assignmentId: string) => ({
        kind: 'WRONG_ASSIGNMENT',
        localDate: D,
        reason: 'Wrong duty (synthetic)',
        proposed: { assignmentId },
      });
      const b = await create(e.actor, wrongAssignment(w.assignments.iMasjid));
      problem(b, 400, 'VALIDATION_FAILED');
      expect(shape(b)).toEqual(shape(await create(e.actor, wrongAssignment(randomUUID()))));
      problem(await create(e.actor, { ...missing(), kind: 'OTHER' }), 400, 'VALIDATION_FAILED');
    });

    it('needs a linked Person and SELF attendance.read', async () => {
      problem(await create(w.actors.unlinked, missing()), 404, 'NOT_FOUND');
      problem(await create(orgRev, missing()), 403, 'FORBIDDEN');
    });

    it('withdraw: only the requester, current version, SUBMITTED only', async () => {
      const r = corr(await create(e.actor, missing(D, '10:00')), 201);
      const other = await employee([{ programId: w.programs.school }]);
      expect(shape(await withdraw(other.actor, r.id, 1))).toEqual(
        shape(await withdraw(other.actor, randomUUID(), 1)),
      );
      problem(await withdraw(other.actor, r.id, 1), 404, 'NOT_FOUND');
      problem(await withdraw(e.actor, r.id, 5), 409, 'CONFLICT');
      const x = corr(await withdraw(e.actor, r.id, 1));
      expect(x).toMatchObject({ status: 'WITHDRAWN', version: 2 });
      expect(x.withdrawnAt).not.toBeNull();
      problem(await withdraw(e.actor, r.id, 2), 409, 'CORRECTION_REQUEST_STATE');
      expect(await auditRows('attendance.correction_request.withdrawn', r.id)).toHaveLength(1);
    });

    it('withdraw: an account later linked to the same Person is not the requester (404)', async () => {
      const p = await person([{ programId: w.programs.school }]);
      const first = await actorWith(app, ['EMPLOYEE'], 'Synthetic First Account');
      await fixtureLink(prisma, first.user.id, p.id);
      const r = corr(await create(first, missing(D, '10:30')), 201);
      await fixtureLink(prisma, first.user.id, p.id, 'unlink');
      const second = await actorWith(app, ['EMPLOYEE'], 'Synthetic Second Account');
      await fixtureLink(prisma, second.user.id, p.id);
      expect(shape(await withdraw(second, r.id, 1))).toEqual(
        shape(await withdraw(second, randomUUID(), 1)),
      );
      problem(await withdraw(second, r.id, 1), 404, 'NOT_FOUND');
      const rows = await prisma.$queryRaw<{ status: string }[]>`
        SELECT status::text FROM attendance_correction_requests WHERE id = ${r.id}::uuid`;
      expect(rows[0]!.status).toBe('SUBMITTED');
    });

    it('at most 10 SUBMITTED requests per Person; withdrawing frees a place', async () => {
      const p = await employee([{ programId: w.programs.school }]);
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        ids.push(corr(await create(p.actor, missing(D, `0${i}:30`.slice(-5))), 201).id);
      }
      problem(await create(p.actor, missing(D, '11:00')), 409, 'CORRECTION_REQUEST_LIMIT');
      corr(await withdraw(p.actor, ids[0]!, 1));
      corr(await create(p.actor, missing(D, '11:00')), 201);
      problem(await create(p.actor, missing(D, '11:30')), 409, 'CORRECTION_REQUEST_LIMIT');
      // The database refuses an eleventh even without the service (backstop).
      await expect(
        prisma.$executeRaw`
          INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date,
            kind, proposed, reason)
          VALUES (${randomUUID()}::uuid, ${p.id}::uuid, ${p.actor.user.id}::uuid, ${D}::date,
            'OTHER', '{}'::jsonb, 'Direct insert (synthetic)')`,
      ).rejects.toThrow(/10|open correction/i);
    });

    it('concurrent submissions never exceed the limit', async () => {
      const p = await employee([{ programId: w.programs.school }]);
      for (let i = 0; i < 9; i++)
        corr(await create(p.actor, missing(D, `0${i}:15`.slice(-5))), 201);
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => create(p.actor, missing(D, `1${i}:00`))),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      for (const r of results.filter((x) => x.status !== 201)) {
        problem(r, 409, 'CORRECTION_REQUEST_LIMIT');
      }
      const n = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM attendance_correction_requests
        WHERE person_id = ${p.id}::uuid AND status = 'SUBMITTED'`;
      expect(n[0]!.n).toBe(10);
    });

    it('lists only requests whose Person is covered on the date (D1), minors only with read_minors', async () => {
      const school = corr(await create(e.actor, missing(D, '12:30')), 201);
      const mixed = await employee([
        { programId: w.programs.school },
        { programId: w.programs.masjid },
      ]);
      const mixedReq = corr(await create(mixed.actor, missing(D, '12:30')), 201);
      const minor = await employee([{ programId: w.programs.weekend }], 'KNOWN_MINOR');
      const minorReq = corr(await create(minor.actor, missing(D, '12:30')), 201);

      const bySchool = (await allRequests(schoolRev)).map((x) => x.id);
      expect(bySchool).toContain(school.id);
      expect(bySchool).not.toContain(mixedReq.id);
      expect(bySchool).not.toContain(minorReq.id);
      expect((await allRequests(weekendRev)).map((x) => x.id)).not.toContain(minorReq.id);
      expect((await allRequests(weekendMinorsRev)).map((x) => x.id)).toContain(minorReq.id);
      expect((await allRequests(orgRev)).map((x) => x.id)).not.toContain(minorReq.id);
      const all = (await allRequests(owner)).map((x) => x.id);
      expect(all).toEqual(expect.arrayContaining([school.id, mixedReq.id, minorReq.id]));
      expect((await allRequests(owner, { programId: w.programs.masjid })).map((x) => x.id)).toEqual(
        expect.arrayContaining([mixedReq.id]),
      );
      problem(await reject(schoolRev, mixedReq.id), 404, 'NOT_FOUND');
      problem(await reject(weekendRev, minorReq.id), 404, 'NOT_FOUND');
      problem(await call(masjidReader, 'get', '/attendance/correction-requests'), 403, 'FORBIDDEN');
      // Reviewers see who decided; the shape is the reviewer one.
      const rejected = corr(await reject(schoolRev, school.id));
      expect(rejected).toMatchObject({
        status: 'REJECTED',
        version: 2,
        decidedByUserId: schoolRev.user.id,
        decisionReason: 'Evidence shows the original time (synthetic)',
      });
      problem(await reject(schoolRev, school.id, 2), 409, 'CORRECTION_REQUEST_STATE');
      problem(await withdraw(e.actor, school.id, 2), 409, 'CORRECTION_REQUEST_STATE');
      expect(await auditRows('attendance.correction_request.rejected', school.id)).toHaveLength(1);
      // Paging: cursors come from returned rows only.
      const page = await listRequests(owner, { limit: 1 });
      if (page.nextCursor) {
        const next = await listRequests(owner, { limit: 1, cursor: page.nextCursor });
        expect(next.items[0]?.id).not.toBe(page.items[0]?.id);
      }
    });

    describe('protected-Person read audit (PR #56, item 5)', () => {
      const ACTION = 'attendance.correction_request.protected_viewed';
      const viewed = (personId: string) =>
        prisma.auditEvent.findMany({
          where: { action: ACTION, subjectId: personId },
          orderBy: { occurredAt: 'asc' },
        });
      let minor: Awaited<ReturnType<typeof employee>>;
      let adult: Awaited<ReturnType<typeof employee>>;
      const CD = d(-42); // a date only these tests use
      beforeAll(async () => {
        minor = await employee([{ programId: w.programs.weekend }], 'KNOWN_MINOR');
        adult = await employee([{ programId: w.programs.weekend }]);
      });
      const listOn = (a: Actor) =>
        call(a, 'get', `/attendance/correction-requests?from=${CD}&to=${CD}&limit=100`);

      it('a successful list is audited once per protected Person, with minimal metadata; adult rows, hidden rows and refusals are not', async () => {
        const m1 = corr(await create(minor.actor, missing(CD, '08:10')), 201);
        const m2 = corr(await create(minor.actor, missing(CD, '08:20')), 201);
        const a1 = corr(await create(adult.actor, missing(CD, '08:30')), 201);
        const before = (await viewed(minor.id)).length;
        const beforeAdult = (await viewed(adult.id)).length;

        const page = attendanceCorrectionListSchema.parse(
          wc.ok(await listOn(weekendMinorsRev), 200).body,
        );
        expect(page.items.map((x) => x.id)).toEqual(expect.arrayContaining([m1.id, m2.id, a1.id]));
        const rows = await viewed(minor.id);
        expect(rows).toHaveLength(before + 1);
        expect(rows.at(-1)).toMatchObject({
          actorUserId: weekendMinorsRev.user.id,
          subjectType: 'person',
          outcome: 'SUCCESS',
        });
        expect(rows.at(-1)!.details).toEqual({
          view: 'attendance_correction_requests',
          operation: 'list',
          items: 2,
        });
        const stored = JSON.stringify(rows.at(-1)!.details);
        for (const leak of [m1.id, m2.id, CD, 'MISSING_PUNCH', m1.reason]) {
          expect(stored).not.toContain(leak);
        }
        // The response is unchanged by auditing: no extra keys, no counts.
        expect(Object.keys(page)).toEqual(['items', 'nextCursor']);

        // A reader who cannot see the minor writes nothing; nor does a refused reader.
        const hidden = attendanceCorrectionListSchema.parse(
          wc.ok(await listOn(weekendRev), 200).body,
        );
        expect(hidden.items.map((x) => x.id)).toContain(a1.id);
        expect(hidden.items.map((x) => x.id)).not.toContain(m1.id);
        problem(await listOn(masjidReader), 403, 'FORBIDDEN');
        expect(await viewed(minor.id)).toHaveLength(before + 1);
        expect(await viewed(adult.id)).toHaveLength(beforeAdult);
      });

      it('a failed audit write is a generic 503 without request data', async () => {
        const mx = corr(await create(minor.actor, missing(CD, '09:10')), 201);
        const before = (await viewed(minor.id)).length;
        await prisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION test_fail_correction_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.action = '${ACTION}' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
            RETURN NEW;
          END $$`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER test_fail_correction_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_correction_audit()`,
        );
        try {
          const res = await listOn(weekendMinorsRev);
          problem(res, 503, 'SERVICE_UNAVAILABLE');
          expect(res.text).not.toContain(mx.id);
          expect(Object.keys(JSON.parse(res.text) as object)).not.toContain('items');
        } finally {
          await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_correction_audit ON audit_events`);
          await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_correction_audit()`);
        }
        expect(await viewed(minor.id)).toHaveLength(before);
        // Unaffected otherwise: the same list succeeds again (and is audited).
        wc.ok(await listOn(weekendMinorsRev), 200);
        expect(await viewed(minor.id)).toHaveLength(before + 1);
      });

      it('a grant revoked before the audit transaction completes prevents release (revalidated)', async () => {
        corr(await create(minor.actor, missing(CD, '09:40')), 201);
        const before = (await viewed(minor.id)).length;
        const reader = await scopedActor(
          app,
          'Revoked Minors Reviewer',
          minorsReviewerRole,
          'PROGRAM',
          w.programs.weekend,
        );
        const holder = await connect(process.env.DATABASE_URL);
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
            ACCESS_CONTROL_LOCK_KEY.toString(),
          ]);
          const pending = listOn(reader).then((r) => r);
          let waiting = false;
          for (let i = 0; i < 400 && !waiting; i++) {
            const n = await prisma.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            waiting = Number(n[0]?.n ?? 0) > 0;
            if (!waiting) await new Promise((r2) => setTimeout(r2, 10));
          }
          expect(waiting).toBe(true);
          await holder.query(
            "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1",
            [reader.user.id],
          );
          await holder.query('COMMIT');
          const res = await pending;
          problem(res, 503, 'SERVICE_UNAVAILABLE');
          expect(Object.keys(JSON.parse(res.text) as object)).not.toContain('items');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end();
        }
        expect(await viewed(minor.id)).toHaveLength(before);
      });

      describe('rejection response (PR #56 F5)', () => {
        const rejectedRows = (id: string) =>
          auditRows('attendance.correction_request.rejected', id);

        it('rejecting a protected Person’s request records the rejection and, separately, one minimal protected read', async () => {
          const m = corr(await create(minor.actor, missing(CD, '10:10')), 201);
          const before = (await viewed(minor.id)).length;
          const res = corr(await reject(weekendMinorsRev, m.id));
          expect(res).toMatchObject({ id: m.id, status: 'REJECTED', version: 2 });
          // The rejection audit is unchanged.
          const rejected = await rejectedRows(m.id);
          expect(rejected).toHaveLength(1);
          expect(rejected[0]!.details).toMatchObject({ kind: 'MISSING_PUNCH', version: 2 });
          const rows = await viewed(minor.id);
          expect(rows).toHaveLength(before + 1);
          expect(rows.at(-1)).toMatchObject({
            actorUserId: weekendMinorsRev.user.id,
            subjectType: 'person',
            outcome: 'SUCCESS',
          });
          expect(rows.at(-1)!.details).toEqual({
            view: 'attendance_correction_requests',
            operation: 'reject',
            items: 1,
          });
          const stored = JSON.stringify(rows.at(-1)!.details);
          for (const leak of [m.id, CD, 'MISSING_PUNCH', m.reason])
            expect(stored).not.toContain(leak);
          // The response carries nothing new.
          expect(Object.keys(res).sort()).toEqual(Object.keys(m).sort());
        });

        it('an adult’s rejection, and refused or failed rejections, write no protected read', async () => {
          const a1 = corr(await create(adult.actor, missing(CD, '10:20')), 201);
          const beforeAdult = (await viewed(adult.id)).length;
          corr(await reject(weekendMinorsRev, a1.id));
          expect(await viewed(adult.id)).toHaveLength(beforeAdult);

          const m = corr(await create(minor.actor, missing(CD, '10:30')), 201);
          const before = (await viewed(minor.id)).length;
          problem(await reject(weekendRev, m.id), 404, 'NOT_FOUND'); // no read_minors
          problem(await reject(weekendMinorsRev, m.id, 7), 409, 'CONFLICT'); // stale
          corr(await reject(weekendMinorsRev, m.id));
          problem(await reject(weekendMinorsRev, m.id, 2), 409, 'CORRECTION_REQUEST_STATE');
          // Only the one successful rejection was a protected read.
          expect(await viewed(minor.id)).toHaveLength(before + 1);
        });

        it('a failed protected-read audit rolls the rejection back: generic 503, no data, nothing changed', async () => {
          const m = corr(await create(minor.actor, missing(CD, '10:40')), 201);
          const before = (await viewed(minor.id)).length;
          await prisma.$executeRawUnsafe(`
            CREATE OR REPLACE FUNCTION test_fail_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.action = '${ACTION}' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF;
              RETURN NEW;
            END $$`);
          await prisma.$executeRawUnsafe(
            `CREATE TRIGGER test_fail_reject_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_fail_reject_audit()`,
          );
          try {
            const res = await reject(weekendMinorsRev, m.id);
            problem(res, 503, 'SERVICE_UNAVAILABLE');
            expect(res.text).not.toContain(m.reason);
            const keys = Object.keys(JSON.parse(res.text) as object);
            for (const k of ['personId', 'proposed', 'reason', 'localDate'])
              expect(keys).not.toContain(k);
          } finally {
            await prisma.$executeRawUnsafe(`DROP TRIGGER test_fail_reject_audit ON audit_events`);
            await prisma.$executeRawUnsafe(`DROP FUNCTION test_fail_reject_audit()`);
          }
          // One transaction: the rejection and its audit rolled back with the failed read audit.
          const row = await prisma.$queryRaw<{ status: string; version: number }[]>`
            SELECT status::text AS status, version FROM attendance_correction_requests
            WHERE id = ${m.id}::uuid`;
          expect(row[0]).toEqual({ status: 'SUBMITTED', version: 1 });
          expect(await rejectedRows(m.id)).toHaveLength(0);
          expect(await viewed(minor.id)).toHaveLength(before);
          // And then it works.
          corr(await reject(weekendMinorsRev, m.id));
          expect(await viewed(minor.id)).toHaveLength(before + 1);
        });

        it('authorization is revalidated in the rejecting transaction: a grant revoked while it waits releases nothing', async () => {
          const m = corr(await create(minor.actor, missing(CD, '10:50')), 201);
          const before = (await viewed(minor.id)).length;
          const r = await scopedActor(
            app,
            'Revoked Minors Decider',
            minorsReviewerRole,
            'PROGRAM',
            w.programs.weekend,
          );
          const holder = await connect(process.env.DATABASE_URL);
          try {
            await holder.query('BEGIN');
            await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [
              ACCESS_CONTROL_LOCK_KEY.toString(),
            ]);
            const pending = reject(r, m.id).then((x) => x);
            let waiting = false;
            for (let i = 0; i < 400 && !waiting; i++) {
              const n = await prisma.$queryRaw<{ n: bigint }[]>`
                SELECT count(*) AS n FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`;
              waiting = Number(n[0]?.n ?? 0) > 0;
              if (!waiting) await new Promise((r2) => setTimeout(r2, 10));
            }
            expect(waiting).toBe(true);
            await holder.query(
              "UPDATE user_role_grants SET revoked_at = now(), revocation_reason = 'REVOKED' WHERE user_id = $1",
              [r.user.id],
            );
            await holder.query('COMMIT');
            const res = await pending;
            expect(res.status).toBeGreaterThanOrEqual(400);
            expect(res.text).not.toContain(m.reason);
          } finally {
            await holder.query('ROLLBACK').catch(() => undefined);
            await holder.end();
          }
          expect(await viewed(minor.id)).toHaveLength(before);
          expect(await rejectedRows(m.id)).toHaveLength(0);
        });
      });
    });

    it('never decided by the requester: neither the requesting account nor any account linked to the Person', async () => {
      const p = await person([{ programId: w.programs.school }]);
      const requester = await actorWith(app, ['EMPLOYEE', 'OWNER'], 'Synthetic Owner Employee');
      await fixtureLink(prisma, requester.user.id, p.id);
      const r = corr(await create(requester, missing(D, '13:00')), 201);
      const own = await reject(requester, r.id);
      problem(own, 403, 'SELF_APPROVAL');
      const denied = await auditRows('access.denied', r.id);
      expect(denied).toHaveLength(1);
      expect(denied[0]!.details).toMatchObject({ where: 'self_decision' });
      // The account is unlinked and another account is linked to the same Person.
      await fixtureLink(prisma, requester.user.id, p.id, 'unlink');
      const linked = await actorWith(app, ['OWNER'], 'Synthetic Second Account');
      await fixtureLink(prisma, linked.user.id, p.id);
      problem(await reject(requester, r.id), 403, 'SELF_APPROVAL');
      problem(await reject(linked, r.id), 403, 'SELF_APPROVAL');
      // The database refuses it as well.
      await expect(
        prisma.$executeRaw`
          UPDATE attendance_correction_requests SET status = 'REJECTED',
            decided_by_id = ${requester.user.id}::uuid, decision_reason = 'Self (synthetic)',
            decided_at = now(), version = version + 1
          WHERE id = ${r.id}::uuid`,
      ).rejects.toThrow(/request/i);
      // An independent reviewer may.
      expect(corr(await reject(owner, r.id)).status).toBe('REJECTED');
    });

    it('rejection of WRONG_ASSIGNMENT and OTHER is allowed; accepting them is refused (D5, B-11)', async () => {
      const r = corr(
        await create(e.actor, {
          kind: 'OTHER',
          localDate: D,
          reason: 'Something else (synthetic)',
          proposed: {},
        }),
        201,
      );
      // Batch 4.6-min B added the accept route; OTHER stays non-acceptable and nothing changes.
      problem(
        await call(
          owner,
          'post',
          `/attendance/correction-requests/${r.id}/accept`,
          { version: 1, reason: 'Synthetic decision' },
          randomUUID(),
        ),
        409,
        'CORRECTION_NOT_APPLICABLE',
      );
      expect(corr(await reject(schoolRev, r.id)).status).toBe('REJECTED');
    });

    it('rejections racing each other and a withdrawal: exactly one change', async () => {
      const r = corr(await create(e.actor, missing(D, '14:00')), 201);
      const results = await Promise.all([
        reject(schoolRev, r.id),
        reject(owner, r.id),
        withdraw(e.actor, r.id, 1),
      ]);
      expect(results.filter((x) => x.status === 200)).toHaveLength(1);
      for (const x of results.filter((y) => y.status !== 200)) {
        expect(['CONFLICT', 'CORRECTION_REQUEST_STATE']).toContain(shape(x).code);
      }
      const rows = await prisma.$queryRaw<{ version: number }[]>`
        SELECT version FROM attendance_correction_requests WHERE id = ${r.id}::uuid`;
      expect(rows[0]!.version).toBe(2);
    });
  });

  // =======================================================================================
  // Database guards (migration 20261206120000)
  // =======================================================================================

  describe('correction request database guards', () => {
    let p: { id: string; assignments: string[] };
    let account: Actor;
    let requestId: string;

    beforeAll(async () => {
      p = await person([{ programId: w.programs.school }]);
      account = await actorWith(app, ['EMPLOYEE'], 'Synthetic Guarded Employee');
      await fixtureLink(prisma, account.user.id, p.id);
      requestId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date,
          kind, proposed, reason)
        VALUES (${requestId}::uuid, ${p.id}::uuid, ${account.user.id}::uuid, ${D}::date, 'OTHER',
          '{}'::jsonb, 'Guard fixture (synthetic)')`;
    });

    it('is raised SUBMITTED by an account linked to the Person', async () => {
      await expect(
        prisma.$executeRaw`
          INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date,
            kind, proposed, reason)
          VALUES (${randomUUID()}::uuid, ${p.id}::uuid, ${owner.user.id}::uuid, ${D}::date, 'OTHER',
            '{}'::jsonb, 'Not linked (synthetic)')`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`
          INSERT INTO attendance_correction_requests (id, person_id, requested_by_user_id, local_date,
            kind, proposed, reason, status, decided_by_id, decision_reason, decided_at)
          VALUES (${randomUUID()}::uuid, ${p.id}::uuid, ${account.user.id}::uuid, ${D}::date, 'OTHER',
            '{}'::jsonb, 'Pre-decided (synthetic)', 'REJECTED', ${owner.user.id}::uuid, 'x', now())`,
      ).rejects.toThrow();
    });

    it('keeps its content immutable, is never deleted or accepted without a result event', async () => {
      await expect(
        prisma.$executeRaw`UPDATE attendance_correction_requests SET reason = 'Changed (synthetic)'
          WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE attendance_correction_requests SET local_date = ${d(-4)}::date
          WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`DELETE FROM attendance_correction_requests WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`
          UPDATE attendance_correction_requests SET status = 'ACCEPTED', decided_by_id = ${owner.user.id}::uuid,
            decision_reason = 'Accept (synthetic)', decided_at = now(), version = version + 1
          WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
    });

    it('a decided request never changes again', async () => {
      await prisma.$executeRaw`
        UPDATE attendance_correction_requests SET status = 'REJECTED', decided_by_id = ${owner.user.id}::uuid,
          decision_reason = 'Reject (synthetic)', decided_at = now(), version = version + 1
        WHERE id = ${requestId}::uuid`;
      await expect(
        prisma.$executeRaw`UPDATE attendance_correction_requests SET status = 'SUBMITTED',
          decided_by_id = NULL, decision_reason = NULL, decided_at = NULL, version = version + 1
          WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE attendance_correction_requests SET decision_reason = 'Edited (synthetic)'
          WHERE id = ${requestId}::uuid`,
      ).rejects.toThrow();
    });
  });
});
