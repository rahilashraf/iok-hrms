import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendanceEventChangeResponse,
  type AttendancePolicyRules,
  attendanceEventChangeResponseSchema,
  attendanceEventListSchema,
  manualAttendanceEventResponseSchema,
  problemDetailsSchema,
} from '@iok/contracts';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AttendanceJobsService } from '../src/attendance-jobs/attendance-jobs.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { ManualClock } from '../src/common/clock.js';
import { localDate } from '../src/common/local-date.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { signIn } from './support/identity.js';
import { customRole, fixtureLink, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, workClient } from './support/work.js';

/**
 * Batch 4.6-min B, checkpoint 2: `POST /attendance/events/:id/correct` and `…/void`
 * (BATCH-4.6MIN-B-DESIGN §2–§5; B-1–B-21, D-12, D-15 a, D-17, D-18 ii). Real API and a scratch
 * PostgreSQL database, synthetic data only.
 *
 * Corrections and voids are stamped by the **database** clock (K-T), so the evidence here lies a
 * few days in the real past and the application clock is the real time (plus a minute).
 */
describe('attendance corrections and voids (PostgreSQL)', () => {
  // Policies are prospective only, so the setup runs 70 days back and the clock then moves to now.
  const SETUP_LEAD_MS = 70 * 24 * 3_600_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const TZ = 'America/Toronto';
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let jobs: AttendanceJobsService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let schoolManager: Actor;
  const programs = { school: '', office: '' };
  let position: string;
  const TODAY = localDate(new Date(), TZ);
  const d = (n: number) => addDays(TODAY, n);
  const MIN = 60_000;
  const HOUR = 60 * MIN;

  const base = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
  };
  const timedRules = {
    ...base,
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: null,
      graceEarlyDepartureMinutes: null,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;
  const orgRules = {
    ...base,
    recordingMethods: ['MANUAL' as const],
    kioskActions: [] as never[],
    session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
  } satisfies AttendancePolicyRules;

  const call = (actor: Actor) => w.call.bind(null, actor);
  const problem = (res: request.Response, status: number, code: string) => {
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status });
    const p = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(p.code).toBe(code);
    return p;
  };
  const changed = (res: request.Response, status = 201): AttendanceEventChangeResponse => {
    expect({ status: res.status, body: res.text.slice(0, 900) }).toMatchObject({ status });
    return attendanceEventChangeResponseSchema.parse(res.body);
  };
  /** An instant at a local Toronto wall time on a date. */
  async function at(date: string, hhmm: string): Promise<Date> {
    const rows = await prisma.$queryRaw<{ at: Date }[]>`
      SELECT ((${date}::date + ${hhmm}::time) AT TIME ZONE 'America/Toronto') AS at`;
    return rows[0]!.at;
  }
  const manual = async (
    actor: Actor,
    personId: string,
    type: string,
    when: Date,
    reason = 'Synthetic manual evidence',
  ) => {
    const res = await call(actor)(
      'post',
      '/attendance/events',
      { personId, type, occurredAt: when.toISOString(), reason },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
    return manualAttendanceEventResponseSchema.parse(res.body);
  };
  const correct = (actor: Actor, eventId: string, when: Date, key: string = randomUUID()) =>
    call(actor)(
      'post',
      `/attendance/events/${eventId}/correct`,
      { correctedOccurredAt: when.toISOString(), reason: 'The kiosk clock was wrong (synthetic)' },
      key,
    );
  const voidEvent = (
    actor: Actor,
    eventId: string,
    voidScope: 'EVENT' | 'LAST_CORRECTION' = 'EVENT',
    key: string = randomUUID(),
  ) =>
    call(actor)(
      'post',
      `/attendance/events/${eventId}/void`,
      { voidScope, reason: 'Recorded in error (synthetic)' },
      key,
    );

  async function policy(mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) {
    const res = await call(owner)(
      'post',
      '/attendance/policies',
      {
        name: `Corrections ${mode} ${w.letters()}`,
        reason: 'Synthetic test policy',
        revision: { mode, rules, effectiveFrom: d(-60) },
      },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
    return (res.body as { id: string }).id;
  }
  async function bind(policyId: string, level: string, targetId?: string) {
    const res = await call(owner)(
      'post',
      '/attendance/policy-bindings',
      {
        policyId,
        level,
        ...(targetId ? { targetId } : {}),
        effectiveFrom: d(-60),
        reason: 'Synthetic',
      },
      randomUUID(),
    );
    expect({ status: res.status, body: res.text.slice(0, 700) }).toMatchObject({ status: 201 });
  }
  async function person(
    programIds: string[],
    opts: { age?: 'KNOWN_ADULT' | 'KNOWN_MINOR' } = {},
  ): Promise<string> {
    const id = await w.person(owner, opts.age ?? 'KNOWN_ADULT');
    const eng = await w.engagement(owner, id, {
      kind: opts.age === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-50),
    });
    for (const programId of programIds) {
      await w.assignment(owner, eng.id, { positionId: position, programId, startDate: d(-50) });
    }
    return id;
  }

  /** A CLOSED session on `date` from `from` to `to` (local), with optional breaks. */
  async function closedSession(
    personId: string,
    date: string,
    from: string,
    to: string,
    breaks: readonly [string, string][] = [],
  ) {
    const clockIn = await manual(owner, personId, 'CLOCK_IN', await at(date, from));
    const breakIds: { start: string; end: string }[] = [];
    for (const [bs, be] of breaks) {
      const s = await manual(owner, personId, 'BREAK_START', await at(date, bs));
      const e = await manual(owner, personId, 'BREAK_END', await at(date, be));
      breakIds.push({ start: s.eventId, end: e.eventId });
    }
    const clockOut = await manual(owner, personId, 'CLOCK_OUT', await at(date, to));
    return {
      sessionId: clockIn.sessionId,
      in: clockIn.eventId,
      out: clockOut.eventId,
      breaks: breakIds,
    };
  }

  const session = (id: string) => prisma.timedSession.findUniqueOrThrow({ where: { id } });
  const liveSessions = (personId: string) =>
    prisma.timedSession.findMany({
      where: { personId, status: { not: 'VOID' } },
      orderBy: { startAt: 'asc' },
    });
  const breaksOf = (sessionId: string) =>
    prisma.sessionBreak.findMany({ where: { sessionId }, orderBy: { startAt: 'asc' } });
  const exceptionsOf = (personId: string) =>
    prisma.attendanceException.findMany({ where: { personId }, orderBy: { createdAt: 'asc' } });
  const audits = (action: string, subjectId: string) =>
    prisma.auditEvent.findMany({ where: { action, subjectId } });
  const effective = async (rootId: string) =>
    (
      await prisma.$queryRaw<{ head_id: string; voided: boolean; effective_at: Date }[]>`
        SELECT head_id, voided, effective_at FROM attendance_event_effective(${rootId}::uuid)`
    )[0]!;

  beforeAll(async () => {
    scratch = await createScratchDatabase('attcorr');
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
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    programs.school = await w.program(owner, `School ${w.letters()}`);
    programs.office = await w.program(owner, `Office ${w.letters()}`);
    position = await w.position(owner, `Synthetic role ${w.letters()}`);
    await bind(await policy('NONE', orgRules), 'ORGANIZATION');
    const timedPolicy = await policy('TIMED', timedRules);
    await bind(timedPolicy, 'PROGRAM', programs.school);
    await bind(timedPolicy, 'PROGRAM', programs.office);
    const managerRole = await customRole(
      app,
      'School attendance manager',
      ['attendance.read', 'attendance.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolManager = await scopedActor(
      app,
      'School manager',
      managerRole,
      'PROGRAM',
      programs.school,
    );
    clock.advance(Date.now() + 60_000 - clock.now().getTime());
    // Sign in again at the real time (the setup sessions were issued 70 days back).
    owner = { user: owner.user, session: await signIn(app, owner.user) };
    schoolManager = { user: schoolManager.user, session: await signIn(app, schoolManager.user) };
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // =============================================================================================
  describe('corrections replace the session (§3; B-1, B-2, B-7, D-12)', () => {
    it('a corrected clock-in voids the session and inserts one RECONSTRUCTED replacement, audited', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [['12:00', '12:30']]);
      const original = await session(s.sessionId);
      const newStart = await at(day, '08:30');
      const res = changed(await correct(schoolManager, s.in, newStart));
      expect(res).toMatchObject({
        result: 'CORRECTED',
        rootEventId: s.in,
        supersededEventId: s.in,
        rootType: 'CLOCK_IN',
        voidScope: null,
        effectiveOccurredAt: newStart.toISOString(),
        voidedSessionId: s.sessionId,
        orphanedEventIds: [],
        breakPairsVoided: 0,
      });
      // The original row is untouched except for the one-way transition to VOID with its cause.
      const old = await session(s.sessionId);
      expect(old).toMatchObject({
        status: 'VOID',
        voidReason: 'EVIDENCE_CORRECTED',
        voidedByEventId: res.eventId,
        startAt: original.startAt,
        endAt: original.endAt,
        startEventId: s.in,
        endEventId: s.out,
      });
      const r = await session(res.replacementSessionId!);
      expect(r).toMatchObject({
        status: 'CLOSED',
        origin: 'RECONSTRUCTED',
        replacesSessionId: s.sessionId,
        startEventId: s.in, // the root, never the CORRECTION event (§2.3)
        endEventId: s.out,
        startAt: newStart,
        endAt: original.endAt,
        localDate: original.localDate,
        sessionRulesRevisionId: original.sessionRulesRevisionId,
        maxSessionMinutes: original.maxSessionMinutes,
        policyRevisionIds: original.policyRevisionIds,
      });
      // The replacement carries the break pair unchanged.
      const [ob] = await breaksOf(s.sessionId);
      const [rb] = await breaksOf(r.id);
      expect(rb).toMatchObject({
        startEventId: ob!.startEventId,
        endEventId: ob!.endEventId,
        startAt: ob!.startAt,
        endAt: ob!.endAt,
        autoClosed: false,
      });
      // The CORRECTION is stamped at recording: occurred_at = received_at, the database clock.
      const chainEvent = await prisma.attendanceEvent.findUniqueOrThrow({
        where: { id: res.eventId },
      });
      expect(chainEvent).toMatchObject({
        type: 'CORRECTION',
        source: 'MANUAL',
        actorUserId: schoolManager.user.id,
        supersedesEventId: s.in,
        correctedOccurredAt: newStart,
      });
      expect(chainEvent.occurredAt.getTime()).toBe(chainEvent.receivedAt.getTime());
      expect(res.recordedAt).toBe(chainEvent.occurredAt.toISOString());
      expect(await effective(s.in)).toMatchObject({ head_id: res.eventId, voided: false });
      // One live session; the audit row names the change.
      expect((await liveSessions(p)).map((x) => x.id)).toEqual([r.id]);
      const [audit] = await audits('attendance.event.corrected', res.eventId);
      expect(audit).toMatchObject({
        actorUserId: schoolManager.user.id,
        reason: 'The kiosk clock was wrong (synthetic)',
      });
      expect(audit!.details).toMatchObject({
        rootEventId: s.in,
        rootType: 'CLOCK_IN',
        supersededEventId: s.in,
        previousOccurredAt: (await at(day, '09:00')).toISOString(),
        effectiveOccurredAt: newStart.toISOString(),
        voidedSpanId: s.sessionId,
        replacementSpanId: r.id,
      });
      // D-12: the affected dates plus the recording date are queued for recompute.
      const recordingDate = localDate(chainEvent.occurredAt, TZ);
      expect(res.affectedDates).toEqual([...new Set([day, recordingDate])].sort());
      const queued = await prisma.attendanceRecomputeRequest.findMany({
        where: { personId: p, processedAt: null },
      });
      expect(queued.map((q) => q.localDate.toISOString().slice(0, 10)).sort()).toEqual(
        res.affectedDates,
      );
    });

    it('a chain of corrections: the old head is ALREADY_SUPERSEDED, the head is corrected, and LAST_CORRECTION reverts one step', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const first = changed(await correct(owner, s.out, await at(day, '16:00')));
      problem(await correct(owner, s.out, await at(day, '15:00')), 409, 'ALREADY_SUPERSEDED');
      const second = changed(await correct(owner, first.eventId, await at(day, '15:00')));
      expect(second).toMatchObject({ rootEventId: s.out, supersededEventId: first.eventId });
      const r2 = await session(second.replacementSessionId!);
      expect(r2).toMatchObject({
        replacesSessionId: first.replacementSessionId,
        endEventId: s.out,
        endAt: await at(day, '15:00'),
      });
      const reverted = changed(await voidEvent(owner, second.eventId, 'LAST_CORRECTION'));
      expect(reverted).toMatchObject({
        result: 'VOIDED',
        voidScope: 'LAST_CORRECTION',
        effectiveOccurredAt: (await at(day, '16:00')).toISOString(),
        voidedSessionId: r2.id,
      });
      expect(await session(reverted.replacementSessionId!)).toMatchObject({
        endAt: await at(day, '16:00'),
        replacesSessionId: r2.id,
      });
      expect(await effective(s.out)).toMatchObject({
        head_id: reverted.eventId,
        effective_at: await at(day, '16:00'),
      });
      // Revert the remaining correction; then there is nothing left to revert.
      const back = changed(await voidEvent(owner, reverted.eventId, 'LAST_CORRECTION'));
      expect(back.effectiveOccurredAt).toBe((await at(day, '17:00')).toISOString());
      problem(
        await voidEvent(owner, back.eventId, 'LAST_CORRECTION'),
        409,
        'NO_CORRECTION_TO_REVERT',
      );
      expect(await liveSessions(p)).toHaveLength(1);
    });

    it('a corrected BREAK_END moves the break inside the replacement; a break cannot end before it starts', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [['12:00', '12:30']]);
      problem(
        await correct(owner, s.breaks[0]!.end, await at(day, '11:50')),
        409,
        'ATTENDANCE_CHRONOLOGY',
      );
      const res = changed(await correct(owner, s.breaks[0]!.end, await at(day, '12:45')));
      expect(res.rootType).toBe('BREAK_END');
      const [rb] = await breaksOf(res.replacementSessionId!);
      expect(rb).toMatchObject({
        startEventId: s.breaks[0]!.start,
        endEventId: s.breaks[0]!.end,
        startAt: await at(day, '12:00'),
        endAt: await at(day, '12:45'),
      });
      expect(await session(res.replacementSessionId!)).toMatchObject({
        startAt: await at(day, '09:00'),
        endAt: await at(day, '17:00'),
      });
    });

    it('a long replacement re-raises LONG_SESSION under a new key; the old one is superseded (B-7, D-17)', async () => {
      const p = await person([programs.school]);
      const day = d(-5);
      const s = await closedSession(p, day, '07:00', '18:00'); // 11 h > 600 min
      const [long] = (await exceptionsOf(p)).filter((x) => x.type === 'LONG_SESSION');
      expect(long).toMatchObject({ status: 'OPEN', sessionId: s.sessionId });
      // A reviewer dismissed it; the corrected session is still long, so it is raised again.
      await prisma.$executeRaw`
        UPDATE attendance_exceptions SET status = 'DISMISSED', resolved_by_id = ${owner.user.id}::uuid,
          resolution_reason = 'Reviewed (synthetic)', resolved_at = now(), version = version + 1
        WHERE id = ${long!.id}::uuid`;
      const res = changed(await correct(owner, s.out, await at(day, '18:30')));
      const after = await exceptionsOf(p);
      expect(after.find((x) => x.id === long!.id)).toMatchObject({ status: 'DISMISSED' });
      const raised = after.filter(
        (x) => x.type === 'LONG_SESSION' && x.sessionId === res.replacementSessionId,
      );
      expect(raised).toHaveLength(1);
      expect(raised[0]).toMatchObject({
        status: 'OPEN',
        dedupeKey: `LONG_SESSION:${res.replacementSessionId}`,
      });
      // Shortened below the threshold: the replacement's OPEN LONG_SESSION is superseded.
      const shorter = changed(await correct(owner, res.eventId, await at(day, '16:00')));
      expect((await exceptionsOf(p)).find((x) => x.id === raised[0]!.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededReason: 'EVIDENCE_CORRECTED',
      });
      expect(
        (await exceptionsOf(p)).filter(
          (x) => x.sessionId === shorter.replacementSessionId && x.status === 'OPEN',
        ),
      ).toEqual([]);
    });

    it('an UNRESOLVED session: the replacement stays UNRESOLVED and re-raises MISSING_CLOCK_OUT; manual entry cannot close it', async () => {
      const p = await person([programs.school]);
      const day = d(-4);
      const opened = await manual(owner, p, 'CLOCK_IN', await at(day, '09:00'));
      await jobs.detection.run();
      const s = await session(opened.sessionId);
      expect(s.status).toBe('UNRESOLVED');
      const [mco] = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_OUT');
      const res = changed(await correct(owner, opened.eventId, await at(day, '08:00')));
      const r = await session(res.replacementSessionId!);
      expect(r).toMatchObject({
        status: 'UNRESOLVED',
        origin: 'RECONSTRUCTED',
        unresolvedEventId: s.unresolvedEventId,
        startAt: await at(day, '08:00'),
      });
      // horizon = least(marker, start + maximum), from the effective start (review N5).
      expect(r.horizonAt.getTime()).toBe((await at(day, '08:00')).getTime() + 960 * MIN);
      const all = await exceptionsOf(p);
      expect(all.find((x) => x.id === mco!.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededReason: 'EVIDENCE_CORRECTED',
      });
      expect(
        all
          .filter((x) => x.type === 'MISSING_CLOCK_OUT' && x.status === 'OPEN')
          .map((x) => x.sessionId),
      ).toEqual([r.id]);
      // v5 V4-9: only an accepted request closes a reconstructed session; manual entry is refused.
      const res2 = await call(owner)(
        'post',
        '/attendance/events',
        {
          personId: p,
          type: 'CLOCK_OUT',
          occurredAt: (await at(day, '17:00')).toISOString(),
          reason: 'Synthetic manual evidence',
        },
        randomUUID(),
      );
      problem(res2, 409, 'ATTENDANCE_CHRONOLOGY');
    });
  });

  // =============================================================================================
  describe('voids (§2.4; B-3, D-15 a, D-18)', () => {
    it('a voided BREAK_START voids its BREAK_END too and the replacement drops the pair', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [
        ['10:00', '10:15'],
        ['12:00', '12:30'],
      ]);
      const res = changed(await voidEvent(owner, s.breaks[0]!.start));
      expect(res).toMatchObject({ result: 'VOIDED', voidScope: 'EVENT', breakPairsVoided: 1 });
      expect(await effective(s.breaks[0]!.start)).toMatchObject({ voided: true });
      expect(await effective(s.breaks[0]!.end)).toMatchObject({ voided: true });
      const rb = await breaksOf(res.replacementSessionId!);
      expect(rb.map((b) => b.startEventId)).toEqual([s.breaks[1]!.start]);
      expect(await session(s.sessionId)).toMatchObject({
        status: 'VOID',
        voidReason: 'EVIDENCE_CORRECTED',
      });
      const [audit] = await audits('attendance.event.voided', res.eventId);
      expect(audit!.details).toMatchObject({ breakPairsVoided: 1, voidScope: 'EVENT' });
      expect((audit!.details as { pairVoidEventIds: string[] }).pairVoidEventIds).toHaveLength(1);
    });

    it('a voided CLOCK_IN voids the session with no replacement, voids every break pair, and flags the orphan clock-out', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [
        ['10:00', '10:15'],
        ['12:00', '12:30'],
      ]);
      const res = changed(await voidEvent(owner, s.in));
      expect(res).toMatchObject({
        result: 'VOIDED',
        voidedSessionId: s.sessionId,
        replacementSessionId: null,
        orphanedEventIds: [s.out],
        breakPairsVoided: 2,
        effectiveOccurredAt: null,
      });
      expect(await session(s.sessionId)).toMatchObject({
        status: 'VOID',
        voidReason: 'EVIDENCE_VOIDED',
        voidedByEventId: res.eventId,
      });
      for (const b of s.breaks) {
        expect(await effective(b.start)).toMatchObject({ voided: true });
        expect(await effective(b.end)).toMatchObject({ voided: true });
      }
      expect(await effective(s.out)).toMatchObject({ voided: false });
      expect(await liveSessions(p)).toEqual([]);
      const mci = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      expect(mci).toHaveLength(1);
      expect(mci[0]).toMatchObject({
        status: 'OPEN',
        eventId: s.out,
        dedupeKey: `MISSING_CLOCK_IN:${s.out}:${res.eventId}`,
      });
      expect(mci[0]!.localDate.toISOString().slice(0, 10)).toBe(day);
      // History: the voided evidence is not corrected or voided again, and the voided session's
      // break evidence no longer belongs to a session.
      problem(await correct(owner, res.eventId, await at(day, '08:00')), 409, 'EVENT_VOIDED');
      problem(await voidEvent(owner, s.in), 409, 'EVENT_VOIDED');
      problem(
        await correct(owner, s.breaks[0]!.start, await at(day, '10:05')),
        409,
        'EVENT_VOIDED',
      );
    });

    it('a CLOCK_OUT or BREAK_END of a session cannot be voided (B-3); an orphan CLOCK_OUT can', async () => {
      const p = await person([programs.school]);
      const day = d(-5);
      const s = await closedSession(p, day, '09:00', '17:00', [['12:00', '12:30']]);
      problem(await voidEvent(owner, s.out), 409, 'VOID_NOT_SUPPORTED');
      problem(await voidEvent(owner, s.breaks[0]!.end), 409, 'VOID_NOT_SUPPORTED');
      const voided = changed(await voidEvent(owner, s.in));
      const res = changed(await voidEvent(owner, s.out));
      expect(res).toMatchObject({ voidedSessionId: null, replacementSessionId: null });
      const mci = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      expect(mci).toHaveLength(1);
      expect(mci[0]).toMatchObject({ status: 'SUPERSEDED', supersededReason: 'EVIDENCE_VOIDED' });
      expect(voided.orphanedEventIds).toEqual([s.out]);
    });

    it('an orphan clock-out corrected across midnight is re-flagged on its new date (D-18 ii)', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '23:30');
      changed(await voidEvent(owner, s.in));
      const [before] = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      const moved = await at(d(-5), '00:20');
      const res = changed(await correct(owner, s.out, moved));
      const mci = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      expect(mci.find((x) => x.id === before!.id)).toMatchObject({
        status: 'SUPERSEDED',
        supersededReason: 'EVIDENCE_CORRECTED',
      });
      const open = mci.filter((x) => x.status === 'OPEN');
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ dedupeKey: `MISSING_CLOCK_IN:${s.out}:${res.eventId}` });
      expect(open[0]!.localDate.toISOString().slice(0, 10)).toBe(d(-5));
      expect(res.affectedDates).toEqual(expect.arrayContaining([day, d(-5)]));
      // Moved back within the same new date: the flag is kept, not re-raised.
      const again = changed(await correct(owner, res.eventId, await at(d(-5), '00:10')));
      const open2 = (await exceptionsOf(p)).filter(
        (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
      );
      expect(open2.map((x) => x.id)).toEqual([open[0]!.id]);
      expect(again.voidedSessionId).toBeNull();
    });

    it('a MISSING_CLOCK_IN reopens only on its orphan’s effective date (review finding 2, F3)', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '23:30');
      changed(await voidEvent(owner, s.in));
      const review = (id: string, action: 'resolve' | 'reopen', version: number) =>
        call(owner)(
          'post',
          `/attendance/exceptions/${id}/${action}`,
          action === 'resolve'
            ? { version, resolution: 'DISMISSED', reason: 'Not an issue (synthetic)' }
            : { version, reason: 'Reopened for review (synthetic)' },
        );
      const ok = (res: request.Response) =>
        expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status: 200 });
      const [first] = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      ok(await review(first!.id, 'resolve', first!.version));
      // The orphan moves to the next date: a new flag there; the dismissed one stays on `day`.
      const moved = changed(await correct(owner, s.out, await at(d(-5), '00:20')));
      const second = (await exceptionsOf(p)).find(
        (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
      )!;
      expect(second.localDate.toISOString().slice(0, 10)).toBe(d(-5));
      // While the new flag is OPEN, and after it is dismissed, the old one cannot reopen: it
      // would flag the orphan on a date it no longer has. 409, not a database error.
      const stale = (await exceptionsOf(p)).find((x) => x.id === first!.id)!;
      problem(await review(first!.id, 'reopen', stale.version), 409, 'EXCEPTION_STATE');
      ok(await review(second.id, 'resolve', second.version));
      problem(await review(first!.id, 'reopen', stale.version), 409, 'EXCEPTION_STATE');
      // Both dismissed, the orphan live: the database refuses the wrong-date reopening itself.
      await expect(prisma.$executeRaw`
        UPDATE attendance_exceptions SET status = 'OPEN', resolved_by_id = NULL,
          resolution_reason = NULL, resolved_at = NULL, version = version + 1
        WHERE id = ${first!.id}::uuid`).rejects.toThrow(/effective instant/);
      ok(await review(second.id, 'reopen', second.version + 1));
      // Back on `day`: the date now matches the first flag, but a newer flag for the same orphan
      // is OPEN there, so the first still cannot reopen.
      changed(await correct(owner, moved.eventId, await at(day, '23:40')));
      const third = (await exceptionsOf(p)).find(
        (x) => x.type === 'MISSING_CLOCK_IN' && x.status === 'OPEN',
      )!;
      expect(third.id).not.toBe(first!.id);
      expect(third.localDate.toISOString().slice(0, 10)).toBe(day);
      const refused = problem(
        await review(first!.id, 'reopen', stale.version),
        409,
        'EXCEPTION_STATE',
      );
      expect(refused.detail).toMatch(/evidence has since been corrected/);
      expect((await exceptionsOf(p)).find((x) => x.id === first!.id)).toMatchObject({
        status: 'DISMISSED',
        version: stale.version,
      });
    });
  });

  // =============================================================================================
  describe('validation (§3.3; nothing is written on a refusal)', () => {
    async function fingerprint(personId: string) {
      const [events, sessions, exceptions, audit] = await Promise.all([
        prisma.attendanceEvent.count({ where: { personId } }),
        prisma.timedSession.findMany({
          where: { personId },
          select: { id: true, status: true, version: true },
        }),
        prisma.attendanceException.findMany({
          where: { personId },
          select: { id: true, status: true },
        }),
        prisma.auditEvent.count({
          where: { action: { in: ['attendance.event.corrected', 'attendance.event.voided'] } },
        }),
      ]);
      return JSON.stringify({ events, sessions, exceptions, audit });
    }

    it('refuses invalid corrections with the documented codes and writes nothing', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [['12:00', '12:30']]);
      const later = await closedSession(p, day, '18:00', '20:00');
      const before = await fingerprint(p);
      problem(await correct(owner, s.in, await at(d(-7), '23:00')), 409, 'ATTENDANCE_DATE_CHANGE');
      problem(
        await correct(owner, s.out, await at(d(-5), '17:01')),
        409,
        'CORRECTION_OUT_OF_RANGE',
      );
      problem(
        await correct(owner, s.out, new Date(Date.now() + HOUR)),
        400,
        'ATTENDANCE_TIME_INVALID',
      );
      problem(await correct(owner, s.out, await at(day, '17:00')), 400, 'VALIDATION_FAILED');
      // End before the start, or before a break.
      problem(await correct(owner, s.out, await at(day, '08:00')), 409, 'ATTENDANCE_CHRONOLOGY');
      problem(await correct(owner, s.out, await at(day, '12:15')), 409, 'ATTENDANCE_CHRONOLOGY');
      // A break moved outside its session.
      problem(
        await correct(owner, s.breaks[0]!.start, await at(day, '08:30')),
        409,
        'ATTENDANCE_CHRONOLOGY',
      );
      // Into the next session (AI3).
      problem(await correct(owner, s.out, await at(day, '18:30')), 409, 'ATTENDANCE_OVERLAP');
      // The later session's start pulled back over the earlier session.
      problem(await correct(owner, later.in, await at(day, '16:00')), 409, 'ATTENDANCE_OVERLAP');
      // Longer than the session's maximum (960 min).
      problem(await correct(owner, s.in, await at(day, '00:30')), 409, 'SESSION_MAX_EXCEEDED'); // 990 min
      // PRESENCE and marker evidence is not correctable (B-11); unknown ids are 404.
      problem(await correct(owner, randomUUID(), await at(day, '10:00')), 404, 'NOT_FOUND');
      expect(await fingerprint(p)).toBe(before);
    });

    it('an orphan never moves into a session, and absorbed evidence is refused (N6)', async () => {
      const p = await person([programs.school]);
      const day = d(-5);
      const a = await closedSession(p, day, '06:00', '08:00');
      changed(await voidEvent(owner, a.in));
      const b = await closedSession(p, day, '09:00', '12:00');
      // The orphan clock-out (08:00) cannot move into b.
      problem(await correct(owner, a.out, await at(day, '10:00')), 409, 'ATTENDANCE_CHRONOLOGY');
      // b's start cannot move before the orphan: it would absorb it.
      problem(await correct(owner, b.in, await at(day, '07:30')), 409, 'ATTENDANCE_CHRONOLOGY');
    });

    it('an OPEN session is refused (ATTENDANCE_SESSION_OPEN)', async () => {
      const p = await person([programs.school]);
      const opened = await manual(owner, p, 'CLOCK_IN', new Date(Date.now() - 2 * HOUR));
      problem(
        await correct(owner, opened.eventId, new Date(Date.now() - 3 * HOUR)),
        409,
        'ATTENDANCE_SESSION_OPEN',
      );
      problem(await voidEvent(owner, opened.eventId), 409, 'ATTENDANCE_SESSION_OPEN');
    });
  });

  // =============================================================================================
  describe('authorization (§5.1)', () => {
    it('needs attendance.manage over every assignment on every affected date (404 / 403 audited)', async () => {
      const both = await person([programs.school, programs.office]);
      const day = d(-6);
      const s = await closedSession(both, day, '09:00', '17:00');
      const p = problem(
        await correct(schoolManager, s.in, await at(day, '08:45')),
        403,
        'FORBIDDEN',
      );
      expect(p.detail).toMatch(/every affected assignment/);
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: schoolManager.user.id, subjectId: both },
      });
      expect(denied.map((a) => (a.details as { where: string }).where)).toContain(
        'attendance_event_all_assignments',
      );
      const officeOnly = await person([programs.office]);
      const o = await closedSession(officeOnly, day, '09:00', '17:00');
      problem(await correct(schoolManager, o.in, await at(day, '08:45')), 404, 'NOT_FOUND');
      const reader = await actorWithPermissions(app, ['attendance.read', 'workforce.read']);
      problem(await correct(reader, o.in, await at(day, '08:45')), 403, 'FORBIDDEN');
    });

    it('protected Persons need workforce.read_minors (404 otherwise)', async () => {
      const minor = await person([programs.school], { age: 'KNOWN_MINOR' });
      const day = d(-6);
      const s = await closedSession(minor, day, '09:00', '12:00');
      problem(await correct(schoolManager, s.in, await at(day, '08:45')), 404, 'NOT_FOUND');
      const fixed = changed(await correct(owner, s.in, await at(day, '08:45')));
      const voided = changed(await voidEvent(owner, fixed.eventId, 'LAST_CORRECTION'));
      // Each release of the protected Person's evidence is findable by Person (§0r item 2).
      const viewed = await prisma.auditEvent.findMany({
        where: { action: 'attendance.event.protected_viewed', subjectId: minor },
      });
      // The test clock stands still, so both rows share an instant: compared as a set.
      expect(
        viewed
          .map((a) => [a.actorUserId, a.details])
          .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
      ).toEqual([
        [owner.user.id, { view: 'attendance_events', operation: 'correct', items: 1 }],
        // The two manual entries that set the session up (TF1).
        [owner.user.id, { view: 'attendance_events', operation: 'record', items: 1 }],
        [owner.user.id, { view: 'attendance_events', operation: 'record', items: 1 }],
        [owner.user.id, { view: 'attendance_events', operation: 'void', items: 1 }],
      ]);
      expect(voided.result).toBe('VOIDED');
      // An adult's correction writes none.
      const adult = await person([programs.school]);
      const a = await closedSession(adult, day, '09:00', '12:00');
      changed(await correct(owner, a.in, await at(day, '08:45')));
      expect(
        await prisma.auditEvent.count({
          where: { action: 'attendance.event.protected_viewed', subjectId: adult },
        }),
      ).toBe(0);
    });

    it('never one’s own attendance: the current link, a historical link (audited), no override', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const self = await actorWith(app, ['OWNER'], 'Synthetic Linked Owner');
      await fixtureLink(prisma, self.user.id, p);
      const linked = { user: self.user, session: await signIn(app, self.user) };
      problem(await correct(linked, s.in, await at(day, '08:45')), 403, 'SELF_ENTRY');
      problem(await voidEvent(linked, s.in), 403, 'SELF_ENTRY');
      await fixtureLink(prisma, self.user.id, p, 'unlink');
      const unlinked = { user: self.user, session: await signIn(app, self.user) };
      problem(await correct(unlinked, s.in, await at(day, '08:45')), 403, 'SELF_ENTRY');
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: self.user.id, subjectId: p },
      });
      expect(denied.map((a) => (a.details as { basis: string }).basis)).toContain('history');
      expect(await liveSessions(p)).toHaveLength(1);
      expect((await liveSessions(p))[0]!.id).toBe(s.sessionId);
    });

    it('a link made and removed outside the API still counts (database link history; audited 403)', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '23:30');
      changed(await voidEvent(owner, s.in));
      const [flag] = (await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN');
      const dismissed = await call(owner)('post', `/attendance/exceptions/${flag!.id}/resolve`, {
        version: flag!.version,
        resolution: 'DISMISSED',
        reason: 'Not an issue (synthetic)',
      });
      expect({ status: dismissed.status, body: dismissed.text.slice(0, 500) }).toMatchObject({
        status: 200,
      });
      // No audit record: only the database link history (trigger) knows about this link.
      const self = await actorWith(app, ['OWNER'], 'Synthetic Transient Owner');
      await prisma.$executeRaw`UPDATE users SET person_id = ${p}::uuid WHERE id = ${self.user.id}::uuid`;
      await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${self.user.id}::uuid`;
      const was = { user: self.user, session: await signIn(app, self.user) };
      problem(await correct(was, s.out, await at(day, '23:00')), 403, 'SELF_ENTRY');
      // Reopening is guarded by the API only: the history must count there too.
      const stale = (await exceptionsOf(p)).find((x) => x.id === flag!.id)!;
      problem(
        await call(was)('post', `/attendance/exceptions/${flag!.id}/reopen`, {
          version: stale.version,
          reason: 'Reopened for review (synthetic)',
        }),
        403,
        'SELF_ENTRY',
      );
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: self.user.id },
      });
      expect(denied.map((a) => (a.details as { basis: string }).basis)).toEqual([
        'history',
        'history',
      ]);
      expect((await exceptionsOf(p)).find((x) => x.id === flag!.id)).toMatchObject({
        status: 'DISMISSED',
        version: stale.version,
      });
      expect(await effective(s.out)).toMatchObject({ head_id: s.out });
    });
  });

  // =============================================================================================
  describe('idempotency, atomicity and concurrency (§5.4, §6)', () => {
    it('a replay needs the caller’s current authority; a protected replay is audited (review L1)', async () => {
      const day = d(-6);
      const p = await person([programs.school]);
      const s = await closedSession(p, day, '09:00', '17:00');
      const key = randomUUID();
      const first = changed(await correct(schoolManager, s.out, await at(day, '16:00'), key));
      const replay = await correct(schoolManager, s.out, await at(day, '16:00'), key);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(changed(replay)).toEqual(first);
      // An Office assignment on that date, which the school manager does not cover: the stored
      // response is not released again, and nothing is written.
      const eng = await prisma.engagement.findFirstOrThrow({ where: { personId: p } });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: day,
        endDate: day,
      });
      problem(await correct(schoolManager, s.out, await at(day, '16:00'), key), 403, 'FORBIDDEN');
      expect(await prisma.attendanceEvent.count({ where: { supersedesEventId: s.out } })).toBe(1);

      const minor = await person([programs.school], { age: 'KNOWN_MINOR' });
      const ms = await closedSession(minor, day, '09:00', '12:00');
      const mkey = randomUUID();
      changed(await voidEvent(owner, ms.in, 'EVENT', mkey));
      const again = await voidEvent(owner, ms.in, 'EVENT', mkey);
      expect(again.headers['idempotency-replayed']).toBe('true');
      const viewed = await prisma.auditEvent.findMany({
        where: { action: 'attendance.event.protected_viewed', subjectId: minor },
      });
      expect(
        viewed
          .map((a) => a.details)
          .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
      ).toEqual([
        // The two manual entries that set the session up (TF1).
        { view: 'attendance_events', operation: 'record', items: 1 },
        { view: 'attendance_events', operation: 'record', items: 1 },
        { view: 'attendance_events', operation: 'void', items: 1 },
        { view: 'attendance_events', operation: 'void', items: 1, replayed: true },
      ]);
    });

    it('every correct, void and accept needs an Idempotency-Key (400, nothing written)', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const before = await prisma.attendanceEvent.count({ where: { personId: p } });
      const when = (await at(day, '16:30')).toISOString();
      for (const [path, body] of [
        [`/attendance/events/${s.out}/correct`, { correctedOccurredAt: when, reason: 'Synthetic' }],
        [`/attendance/events/${s.out}/void`, { voidScope: 'EVENT', reason: 'Synthetic' }],
        [
          `/attendance/correction-requests/${randomUUID()}/accept`,
          { version: 1, reason: 'Synthetic decision reason' },
        ],
      ] as const) {
        const p400 = problem(await call(owner)('post', path, body), 400, 'VALIDATION_FAILED');
        expect(p400.detail).toMatch(/Idempotency-Key/);
      }
      expect(await prisma.attendanceEvent.count({ where: { personId: p } })).toBe(before);
    });

    it('a same-key retry replays; a different body under the key is a conflict', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const key = randomUUID();
      const first = changed(await correct(owner, s.in, await at(day, '08:50'), key));
      const replay = await correct(owner, s.in, await at(day, '08:50'), key);
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(attendanceEventChangeResponseSchema.parse(replay.body)).toEqual(first);
      problem(await correct(owner, s.in, await at(day, '08:40'), key), 409, 'CONFLICT');
      expect(await prisma.attendanceEvent.count({ where: { supersedesEventId: s.in } })).toBe(1);
    });

    it('a failed audit write rolls everything back (503)', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00', [['12:00', '12:30']]);
      const auditService = app.get(AuditService);
      const original = auditService.record.bind(auditService);
      const spy = vi.spyOn(auditService, 'record').mockImplementation(async (event, tx) => {
        if (event.action === 'attendance.event.voided') throw new Error('synthetic audit outage');
        return original(event, tx);
      });
      try {
        problem(await voidEvent(owner, s.in), 503, 'SERVICE_UNAVAILABLE');
      } finally {
        spy.mockRestore();
      }
      expect(await session(s.sessionId)).toMatchObject({ status: 'CLOSED' });
      expect(
        await prisma.attendanceEvent.count({
          where: { personId: p, type: { in: ['VOID', 'CORRECTION'] } },
        }),
      ).toBe(0);
      expect((await exceptionsOf(p)).filter((x) => x.type === 'MISSING_CLOCK_IN')).toEqual([]);
    });

    it('two concurrent corrections of one head: exactly one commits', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const results = await Promise.all([
        correct(owner, s.in, await at(day, '08:40')),
        correct(owner, s.in, await at(day, '08:20')),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      const refused = results.find((r) => r.status === 409)!;
      expect(problemDetailsSchema.parse(JSON.parse(refused.text)).code).toBe('ALREADY_SUPERSEDED');
      expect(await liveSessions(p)).toHaveLength(1);
      expect(await prisma.attendanceEvent.count({ where: { supersedesEventId: s.in } })).toBe(1);
    });
  });

  // =============================================================================================
  describe('manual entry after corrections (B-8)', () => {
    it('chronology uses the effective instants of live evidence', async () => {
      const p = await person([programs.school]);
      const day = d(-3);
      const s = await closedSession(p, day, '09:00', '17:00');
      changed(await correct(owner, s.out, await at(day, '15:00')));
      // 16:00 is after the corrected clock-out (the raw 17:00 no longer blocks it).
      const opened = await manual(owner, p, 'CLOCK_IN', await at(day, '16:00'));
      expect(opened.sessionStatus).toBe('OPEN');
      const res = await call(owner)(
        'post',
        '/attendance/events',
        {
          personId: p,
          type: 'CLOCK_OUT',
          occurredAt: (await at(day, '14:00')).toISOString(),
          reason: 'Synthetic manual evidence',
        },
        randomUUID(),
      );
      problem(res, 409, 'ATTENDANCE_CHRONOLOGY');
    });
  });

  // =============================================================================================
  describe('GET /attendance/people/:id/events (D-4, A18)', () => {
    const list = (actor: Actor, personId: string, from: string, to: string) =>
      call(actor)('get', `/attendance/people/${personId}/events?from=${from}&to=${to}`);

    it('returns each root with its effective value, followed by its chain; no device fields', async () => {
      const p = await person([programs.school]);
      const day = d(-6);
      const s = await closedSession(p, day, '09:00', '17:00');
      const fix = changed(await correct(owner, s.out, await at(day, '16:00')));
      const res = await list(schoolManager, p, d(-7), d(-5));
      expect({ status: res.status, body: res.text.slice(0, 500) }).toMatchObject({ status: 200 });
      expect(res.headers['cache-control']).toBe('no-store');
      const body = attendanceEventListSchema.parse(res.body); // strict: no extra fields
      expect(body.items.map((i) => [i.id, i.rootEventId, i.type])).toEqual([
        [s.in, s.in, 'CLOCK_IN'],
        [s.out, s.out, 'CLOCK_OUT'],
        [fix.eventId, s.out, 'CORRECTION'],
      ]);
      expect(body.items[1]!.effective).toEqual({
        headEventId: fix.eventId,
        voided: false,
        effectiveOccurredAt: (await at(day, '16:00')).toISOString(),
      });
      expect(body.items[2]).toMatchObject({
        supersedesEventId: s.out,
        correctedOccurredAt: (await at(day, '16:00')).toISOString(),
        effective: null,
      });
      expect(JSON.stringify(res.body)).not.toMatch(/device|ipAddress|network|location/i);
      problem(await list(owner, p, d(-40), d(-5)), 400, 'VALIDATION_FAILED');
    });

    it('needs every assignment on every returned date (403 audited), reach (404) and read_minors', async () => {
      const both = await person([programs.school, programs.office]);
      const day = d(-6);
      await closedSession(both, day, '09:00', '17:00');
      problem(await list(schoolManager, both, day, day), 403, 'FORBIDDEN');
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: schoolManager.user.id, subjectId: both },
      });
      expect(denied.map((a) => (a.details as { where: string }).where)).toContain(
        'attendance_events_all_assignments',
      );
      const officeOnly = await person([programs.office]);
      problem(await list(schoolManager, officeOnly, day, day), 404, 'NOT_FOUND');
      const minor = await person([programs.school], { age: 'KNOWN_MINOR' });
      await closedSession(minor, day, '09:00', '12:00');
      problem(await list(schoolManager, minor, day, day), 404, 'NOT_FOUND');
      const res = await list(owner, minor, day, day);
      expect(res.status).toBe(200);
      const viewed = await prisma.auditEvent.findMany({
        where: {
          action: 'attendance.event.protected_viewed',
          actorUserId: owner.user.id,
          subjectId: minor,
        },
      });
      // One row for the read; the other two are the manual entries that set it up (TF1).
      const ops = (r: (typeof viewed)[number]) => (r.details as { operation: string }).operation;
      expect(viewed.map(ops).sort()).toEqual(['list', 'record', 'record']);
      expect(viewed.find((r) => ops(r) === 'list')!.details).toMatchObject({
        view: 'attendance_events',
        items: 2,
      });
    });

    it('authorizes the date each event was received (review L2)', async () => {
      // School throughout; Office today only. Evidence for `day` recorded today shows today.
      const day = d(-6);
      const p = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: TODAY,
        endDate: TODAY,
      });
      await closedSession(p, day, '09:00', '17:00');
      problem(await list(schoolManager, p, day, day), 403, 'FORBIDDEN');
      const res = await list(owner, p, day, day);
      expect(res.status).toBe(200);
    });

    it('authorizes the date of every corrected instant it returns, not only the effective one', async () => {
      // School throughout; Office on the next date only, which the school manager does not cover.
      const day = d(-6);
      const p = await w.person(owner, 'KNOWN_ADULT');
      const eng = await w.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-50) });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.school,
        startDate: d(-50),
      });
      await w.assignment(owner, eng.id, {
        positionId: position,
        programId: programs.office,
        startDate: d(-5),
        endDate: d(-5),
      });
      const s = await closedSession(p, day, '09:00', '23:30');
      const before = await list(schoolManager, p, day, day);
      expect({ status: before.status, body: before.text.slice(0, 500) }).toMatchObject({
        status: 200,
      });
      // Moved across midnight (onto the Office date), then back: effective again on `day`.
      const moved = changed(await correct(owner, s.out, await at(d(-5), '00:20')));
      changed(await correct(owner, moved.eventId, await at(day, '23:40')));
      expect((await effective(s.out)).effective_at.toISOString()).toBe(
        (await at(day, '23:40')).toISOString(),
      );
      // The chain reveals the 00:20 instant on the Office date: 403, audited, nothing returned.
      problem(await list(schoolManager, p, day, day), 403, 'FORBIDDEN');
      const res = await list(owner, p, day, day);
      const body = attendanceEventListSchema.parse(res.body);
      expect(body.items.map((i) => i.correctedOccurredAt)).toContain(
        (await at(d(-5), '00:20')).toISOString(),
      );
    });
  });
});
