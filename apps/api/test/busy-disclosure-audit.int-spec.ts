import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  assignmentEndResponseSchema,
  coverageAssignmentSchema,
  coverageCandidatesResponseSchema,
  coverageRequirementSchema,
  type MoveFutureDutiesPreview,
  moveFutureDutiesPreviewSchema,
  moveFutureDutiesResponseSchema,
  overlapListResponseSchema,
  scheduleImpactPreviewSchema,
} from '@iok/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3 D-5 (P33-14 pre-production item 2): the read audit of cross-program BUSY
 * disclosures, against the real API and PostgreSQL 17 (synthetic data only).
 *
 * `schedule.busy.disclosed` is written once per request when — and only when — the response
 * carries busy time taken from a duty or coverage the caller cannot read: `BUSY` sides of
 * `GET /schedules/overlaps`, and the conflict intervals of coverage candidates and coverage
 * mutation responses. Identifiers and counts only. Fail closed: no event, no response.
 *
 * Assignment-change responses (Owner D-5 scope decision, 2026-12-25): a move preview's
 * `OVERLAP_*` held reason caused by a duty of another assignment the caller cannot read is a
 * disclosure; counts limited to the changed assignment's own duties (the schedule-impact
 * preview, `409 SCHEDULE_IMPACT`, the resolved change, the move itself) are not.
 */
describe('BUSY disclosure read audit (D-5, PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let audit: AuditService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let admin: Actor;
  let school: string;
  let hifdh: string;
  let teacher: string;
  /** schedules.read/manage/publish + workforce.read for School only. */
  let schoolScheduler: Actor;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 40;
  const nextDay = () => d((day += 2));
  const ACTION = 'schedule.busy.disclosed';

  async function person() {
    const p = await s.person(owner);
    const e = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assign = async (programId: string, kind?: string) =>
      (
        await s.assignment(owner, e.id, {
          positionId: teacher,
          programId,
          startDate: d(-30),
          ...(kind ? { kind } : {}),
        })
      ).id;
    return { person: p, school: await assign(school), hifdh: await assign(hifdh) };
  }

  /** A School supply substitute who is also employed in Hifdh. */
  async function substitute() {
    const p = await s.person(owner);
    const se = await s.engagement(owner, p, { kind: 'TEMPORARY_PAID', startDate: d(-30) });
    const he = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const subAssignment = (
      await s.assignment(owner, se.id, {
        positionId: teacher,
        programId: school,
        startDate: d(-30),
        kind: 'SUPPLY_POOL',
      })
    ).id;
    const hifdhAssignment = (
      await s.assignment(owner, he.id, {
        positionId: teacher,
        programId: hifdh,
        startDate: d(-30),
      })
    ).id;
    return { person: p, subAssignment, hifdhAssignment };
  }

  const duty = (
    assignmentId: string,
    localDate: string,
    from: string,
    to: string,
    label?: string,
  ) =>
    s.duty(owner, {
      assignmentId,
      localDate,
      localStartTime: from,
      localEndTime: to,
      ...(label ? { label } : {}),
    });

  const events = (actor: Actor) =>
    prisma.auditEvent.findMany({
      where: { actorUserId: actor.user.id, action: ACTION },
      orderBy: { occurredAt: 'asc' },
    });

  const overlapsRes = (actor: Actor, query: string) =>
    s.call(actor, 'get', `/schedules/overlaps?${query}`);

  const overlaps = async (actor: Actor, query: string) =>
    overlapListResponseSchema.parse(s.ok(await overlapsRes(actor, query), 200).body).items;

  /** A published School duty of a fresh holder, and a RELEASED coverage request for it. */
  async function releasedRequest(date: string, releaseState = 'RELEASED') {
    const holder = await s.person(owner);
    const e = await s.engagement(owner, holder, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const a = (
      await s.assignment(owner, e.id, { positionId: teacher, programId: school, startDate: d(-30) })
    ).id;
    const o = await duty(a, date, '08:30', '15:30');
    const body = await withPreviewToken(
      s,
      admin,
      ackUndeliverable({ programId: school, from: date, to: date }),
    );
    s.ok(await s.call(admin, 'post', '/schedules/publications', body, randomUUID()), 201);
    return coverageRequirementSchema.parse(
      s.ok(
        await s.call(admin, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
          reasonCategory: 'TRAINING',
          releaseState,
        }),
        201,
      ).body,
    );
  }

  const candidatesRes = (actor: Actor, requirementId: string) =>
    s.call(actor, 'get', `/schedules/coverage-requirements/${requirementId}/candidates?limit=100`);

  const coverRes = (
    actor: Actor,
    requirementId: string,
    substituteAssignmentId: string,
    from = '08:30',
    to = '15:30',
  ) =>
    s.call(actor, 'post', `/schedules/coverage-requirements/${requirementId}/assignments`, {
      payArrangement: 'SEPARATELY_PAID',
      substituteAssignmentId,
      localStartTime: from,
      localEndTime: to,
    });

  /** Makes the BUSY disclosure audit write fail; every other audit write is unchanged. */
  function failBusyAudit() {
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, tx) => {
      if (input.action === ACTION) throw new Error('synthetic audit failure');
      return original(input, tx);
    });
  }

  /** The stored event holds identifiers and counts only. */
  function expectNoTimesOrNames(
    event: { subjectId: string | null; reason: string | null; details: unknown } | undefined,
    forbidden: readonly string[],
  ) {
    expect(event).toBeDefined();
    const text = JSON.stringify([event?.subjectId, event?.reason, event?.details]);
    expect(text).not.toMatch(/T\d{2}:\d{2}/);
    for (const f of forbidden) expect(text).not.toContain(f);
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
    audit = app.get(AuditService);
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    school = await s.program(owner, `Synthetic School ${s.letters()}`);
    hifdh = await s.program(owner, `Synthetic Hifdh ${s.letters()}`);
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
    const schedulerRole = await customRole(
      app,
      'Program scheduler',
      ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
      ['PROGRAM'],
    );
    schoolScheduler = await scopedActor(
      app,
      'Synthetic School Scheduler',
      schedulerRole,
      'PROGRAM',
      school,
    );
  }, 180_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app?.close();
  });

  describe('GET /schedules/overlaps', () => {
    it('writes exactly one IDs-only event for a page with BUSY sides', async () => {
      const p = await person();
      const q = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00', 'Synthetic Grade 4');
      const y = await duty(p.hifdh, date, '11:00', '13:00', 'Synthetic secret circle');
      await duty(q.school, date, '09:00', '12:00');
      await duty(q.hifdh, date, '10:00', '11:00');
      await duty(q.hifdh, date, '11:30', '12:30');
      const before = (await events(schoolScheduler)).length;
      const items = (await overlaps(schoolScheduler, `from=${date}&to=${date}`)).filter((o) =>
        [p.person, q.person].includes(o.personId),
      );
      expect(items).toHaveLength(3);
      const after = await events(schoolScheduler);
      expect(after).toHaveLength(before + 1);
      const e = after.at(-1);
      expect(e).toMatchObject({
        actorType: 'USER',
        outcome: 'SUCCESS',
        subjectType: null,
        subjectId: null,
      });
      const details = e?.details as Record<string, unknown>;
      expect(details).toMatchObject({ view: 'overlaps', overlapView: 'WORKING' });
      // Other tests' Persons may share the date; ours are counted and listed.
      expect(details.personIds).toEqual(expect.arrayContaining([p.person, q.person]));
      expect(details.busyIntervals as number).toBeGreaterThanOrEqual(3);
      expect(Object.keys(details).sort()).toEqual(
        ['busyIntervals', 'overlapView', 'personIdsOmitted', 'personIds', 'persons', 'view'].sort(),
      );
      expectNoTimesOrNames(e, [y.id, p.hifdh, hifdh, 'secret circle', 'Synthetic']);
    });

    it('names the single Person as the subject when one Person is disclosed', async () => {
      const p = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      const before = (await events(schoolScheduler)).length;
      await overlaps(schoolScheduler, `from=${date}&to=${date}&personId=${p.person}`);
      const after = await events(schoolScheduler);
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)).toMatchObject({ subjectType: 'person', subjectId: p.person });
      expect(after.at(-1)?.details).toEqual({
        view: 'overlaps',
        overlapView: 'WORKING',
        persons: 1,
        busyIntervals: 1,
        personIds: [p.person],
        personIdsOmitted: 0,
      });
    });

    it('writes nothing for in-scope-only and empty results', async () => {
      const p = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      const before = (await events(owner)).length;
      // Both sides visible to the owner (FULL/FULL): no BUSY disclosure.
      const seen = await overlaps(owner, `from=${date}&to=${date}&personId=${p.person}`);
      expect(seen).toHaveLength(1);
      expect([seen[0]?.a.visibility, seen[0]?.b.visibility]).toEqual(['FULL', 'FULL']);
      expect(await events(owner)).toHaveLength(before);
      // An empty page for the scoped scheduler.
      const empty = d(300);
      const schedBefore = (await events(schoolScheduler)).length;
      expect(await overlaps(schoolScheduler, `from=${empty}&to=${empty}`)).toEqual([]);
      // Non-overlapping School and Hifdh duties: nothing to disclose.
      const r = await person();
      const date2 = nextDay();
      await duty(r.school, date2, '09:00', '10:00');
      await duty(r.hifdh, date2, '10:00', '11:00');
      expect(
        await overlaps(schoolScheduler, `from=${date2}&to=${date2}&personId=${r.person}`),
      ).toEqual([]);
      expect(await events(schoolScheduler)).toHaveLength(schedBefore);
    });

    it('fails closed: no event, no overlaps released', async () => {
      const p = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      const before = (await events(schoolScheduler)).length;
      failBusyAudit();
      const res = await overlapsRes(
        schoolScheduler,
        `from=${date}&to=${date}&personId=${p.person}`,
      );
      expect(res.status).toBe(500);
      expect(res.text).not.toContain(p.person);
      expect(res.text).not.toContain('BUSY');
      vi.restoreAllMocks();
      expect(await events(schoolScheduler)).toHaveLength(before);
      // A caller whose response holds no BUSY side is unaffected by the failing writer.
      failBusyAudit();
      s.ok(await overlapsRes(owner, `from=${date}&to=${date}&personId=${p.person}`), 200);
    });
  });

  describe('coverage candidates and coverage responses', () => {
    it('candidates: one event when a candidate is busy in a program the caller cannot read', async () => {
      const sub = await substitute();
      const date = nextDay();
      const hidden = await duty(sub.hifdhAssignment, date, '09:00', '10:00', 'Synthetic hidden');
      const q = await releasedRequest(date);
      const before = (await events(schoolScheduler)).length;
      const page = coverageCandidatesResponseSchema.parse(
        s.ok(await candidatesRes(schoolScheduler, q.id), 200).body,
      );
      const mine = page.items.find((c) => c.assignmentId === sub.subAssignment);
      expect(mine?.conflicts).toHaveLength(1);
      const after = await events(schoolScheduler);
      expect(after).toHaveLength(before + 1);
      const details = after.at(-1)?.details as Record<string, unknown>;
      expect(details).toMatchObject({ view: 'coverage_candidates', requirementId: q.id });
      expect(details.personIds).toContain(sub.person);
      expectNoTimesOrNames(after.at(-1), [hidden.id, sub.hifdhAssignment, hifdh, 'Synthetic']);
      // The organization-wide admin reads Hifdh: the same busy time is in scope, no event.
      const adminBefore = (await events(admin)).length;
      const adminPage = coverageCandidatesResponseSchema.parse(
        s.ok(await candidatesRes(admin, q.id), 200).body,
      );
      expect(adminPage.items.find((c) => c.assignmentId === sub.subAssignment)?.conflicts).toEqual(
        mine?.conflicts,
      );
      expect(await events(admin)).toHaveLength(adminBefore);
    });

    it('candidates: no event without conflicts', async () => {
      const date = nextDay();
      await substitute();
      const q = await releasedRequest(date);
      const before = (await events(schoolScheduler)).length;
      const page = coverageCandidatesResponseSchema.parse(
        s.ok(await candidatesRes(schoolScheduler, q.id), 200).body,
      );
      // Other tests' substitutes are busy on other dates only.
      expect(page.items.every((c) => c.conflicts.length === 0)).toBe(true);
      expect(await events(schoolScheduler)).toHaveLength(before);
    });

    it('candidates: fails closed', async () => {
      const sub = await substitute();
      const date = nextDay();
      await duty(sub.hifdhAssignment, date, '09:00', '10:00');
      const q = await releasedRequest(date);
      const before = (await events(schoolScheduler)).length;
      failBusyAudit();
      const res = await candidatesRes(schoolScheduler, q.id);
      expect(res.status).toBe(500);
      expect(res.text).not.toContain(sub.subAssignment);
      vi.restoreAllMocks();
      expect(await events(schoolScheduler)).toHaveLength(before);
    });

    it('a coverage mutation response with a hidden conflict writes one event in its transaction', async () => {
      const sub = await substitute();
      const date = nextDay();
      await duty(sub.hifdhAssignment, date, '09:00', '10:00');
      const q = await releasedRequest(date);
      const before = (await events(schoolScheduler)).length;
      const c = coverageAssignmentSchema.parse(
        s.ok(await coverRes(schoolScheduler, q.id, sub.subAssignment), 201).body,
      );
      expect(c.conflicts).toHaveLength(1);
      const after = await events(schoolScheduler);
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)).toMatchObject({ subjectType: 'person', subjectId: sub.person });
      expect(after.at(-1)?.details).toEqual({
        view: 'coverage_assignment',
        requirementId: q.id,
        coverageId: c.id,
        persons: 1,
        busyIntervals: 1,
        personIds: [sub.person],
        personIdsOmitted: 0,
      });
      // The same busy time, in scope for the admin: no event.
      const sub2 = await substitute();
      const date2 = nextDay();
      await duty(sub2.hifdhAssignment, date2, '09:00', '10:00');
      const q2 = await releasedRequest(date2);
      const adminBefore = (await events(admin)).length;
      const c2 = coverageAssignmentSchema.parse(
        s.ok(await coverRes(admin, q2.id, sub2.subAssignment), 201).body,
      );
      expect(c2.conflicts).toHaveLength(1);
      expect(await events(admin)).toHaveLength(adminBefore);
    });

    it('a coverage response audits only the coverage it returns', async () => {
      const busy = await substitute();
      const free = await substitute();
      const date = nextDay();
      await duty(busy.hifdhAssignment, date, '09:00', '10:00');
      const q = await releasedRequest(date);
      // The admin (in scope) covers the morning with the busy substitute: no event.
      s.ok(await coverRes(admin, q.id, busy.subAssignment, '08:30', '12:00'), 201);
      const before = (await events(schoolScheduler)).length;
      // The scheduler covers the afternoon with a free substitute. The response is that
      // coverage alone, with no conflict: nothing is disclosed, so no event.
      const c = coverageAssignmentSchema.parse(
        s.ok(await coverRes(schoolScheduler, q.id, free.subAssignment, '12:00', '15:30'), 201).body,
      );
      expect(c.conflicts).toEqual([]);
      expect(await events(schoolScheduler)).toHaveLength(before);
    });

    it('a request response (release) audits the conflicts of the coverage it returns', async () => {
      const sub = await substitute();
      const date = nextDay();
      await duty(sub.hifdhAssignment, date, '09:00', '10:00');
      const q = await releasedRequest(date, 'EXPLORING');
      s.ok(await coverRes(admin, q.id, sub.subAssignment), 201);
      const version = (await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: q.id } }))
        .version;
      const before = (await events(schoolScheduler)).length;
      const released = coverageRequirementSchema.parse(
        s.ok(
          await s.call(
            schoolScheduler,
            'post',
            `/schedules/coverage-requirements/${q.id}/release`,
            {
              version,
              reasonCategory: 'ILLNESS',
            },
          ),
          200,
        ).body,
      );
      expect(released.coverage[0]?.conflicts).toHaveLength(1);
      const after = await events(schoolScheduler);
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)?.details).toEqual({
        view: 'coverage_request',
        requirementId: q.id,
        persons: 1,
        busyIntervals: 1,
        personIds: [sub.person],
        personIdsOmitted: 0,
      });
    });

    it('a coverage mutation fails closed: nothing is committed without its event', async () => {
      const sub = await substitute();
      const date = nextDay();
      await duty(sub.hifdhAssignment, date, '09:00', '10:00');
      const q = await releasedRequest(date);
      const before = (await events(schoolScheduler)).length;
      failBusyAudit();
      const res = await coverRes(schoolScheduler, q.id, sub.subAssignment);
      expect(res.status).toBe(500);
      vi.restoreAllMocks();
      expect(await events(schoolScheduler)).toHaveLength(before);
      expect(await prisma.coverageAssignment.count({ where: { requirementId: q.id } })).toBe(0);
      // Without the failure, the same request succeeds and is audited.
      s.ok(await coverRes(schoolScheduler, q.id, sub.subAssignment), 201);
      expect(await events(schoolScheduler)).toHaveLength(before + 1);
    });
  });

  describe('assignment-change responses (Owner D-5 scope decision)', () => {
    /** schedules.* + workforce.read + assignments.manage for School only (partial scope). */
    let schoolManager: Actor;
    let senior: string;
    let aide: string;

    beforeAll(async () => {
      senior = await s.position(owner, `Senior ${s.letters()}`);
      aide = await s.position(owner, `Aide ${s.letters()}`);
      const role = await customRole(
        app,
        'Program schedule and assignment manager',
        [
          'schedules.read',
          'schedules.manage',
          'schedules.publish',
          'workforce.read',
          'assignments.manage',
        ],
        ['PROGRAM'],
      );
      schoolManager = await scopedActor(app, 'Synthetic School Manager', role, 'PROGRAM', school);
    }, 60_000);

    /** One Person: a School source, a School destination, and a third assignment. */
    async function mover(thirdProgram: string) {
      const p = await s.person(owner);
      const e = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const mk = async (positionId: string, programId: string) =>
        (await s.assignment(owner, e.id, { positionId, programId, startDate: d(-30) })).id;
      return {
        person: p,
        source: await mk(teacher, school),
        dest: await mk(senior, school),
        third: await mk(aide, thirdProgram),
      };
    }

    const publishRange = async (programId: string, date: string) => {
      const body = await withPreviewToken(
        s,
        owner,
        ackUndeliverable({ programId, from: date, to: date }),
      );
      s.ok(await s.call(owner, 'post', '/schedules/publications', body, randomUUID()), 201);
    };

    /**
     * A published source duty that overlaps a published duty of the third assignment, the
     * source pair authorized (so both publish) and the destination pair not: the moved duty's
     * successor would be in an unauthorized overlap (as in move-future-duties test 14).
     */
    async function overlappingMove(thirdProgram: string) {
      const m = await mover(thirdProgram);
      const date = nextDay();
      const x = await duty(m.source, date, '09:00', '10:00');
      const y = await duty(m.third, date, '09:30', '10:30', 'Synthetic hidden circle');
      s.ok(
        await s.call(owner, 'post', '/schedules/overlap-authorizations', {
          personId: m.person,
          assignmentAId: m.source,
          assignmentBId: m.third,
          kind: 'TEMPORARY',
          validFrom: date,
          validTo: date,
          compatibilityStatement: 'Synthetic: the two duties share one room.',
          reason: 'Synthetic overlap approval',
        }),
        201,
      );
      await publishRange(school, date);
      if (thirdProgram !== school) await publishRange(thirdProgram, date);
      return { ...m, date, x, y };
    }

    const movePreviewRes = (actor: Actor, from: string, to: string) =>
      s.call(
        actor,
        'get',
        `/schedules/assignments/${from}/move-future-duties/preview?toAssignmentId=${to}&fromDate=${d(10)}`,
      );

    const movePreview = async (actor: Actor, from: string, to: string) =>
      moveFutureDutiesPreviewSchema.parse(s.ok(await movePreviewRes(actor, from, to), 200).body);

    const moveBody = (p: MoveFutureDutiesPreview) => ({
      version: p.version,
      toAssignmentId: p.toAssignmentId,
      fromDate: p.fromDate,
      previewToken: p.previewToken,
      reason: 'Synthetic position change',
      acknowledgeWarnings: [UNDELIVERABLE],
    });

    it('move preview: a held reason caused by a duty in a program the caller cannot read writes one IDs-only event; the move writes none', async () => {
      const m = await overlappingMove(hifdh);
      const before = (await events(schoolManager)).length;
      const p = await movePreview(schoolManager, m.source, m.dest);
      expect(p.duties).toEqual([
        expect.objectContaining({
          occurrenceId: m.x.id,
          outcome: 'DRAFT',
          heldReasons: ['OVERLAP_UNAUTHORIZED'],
        }),
      ]);
      const after = await events(schoolManager);
      expect(after).toHaveLength(before + 1);
      const e = after.at(-1);
      expect(e).toMatchObject({
        actorType: 'USER',
        outcome: 'SUCCESS',
        subjectType: 'person',
        subjectId: m.person,
      });
      expect(e?.details).toEqual({
        view: 'move_preview',
        assignmentId: m.source,
        toAssignmentId: m.dest,
        persons: 1,
        busyIntervals: 1,
        personIds: [m.person],
        personIdsOmitted: 0,
      });
      expectNoTimesOrNames(e, [m.y.id, m.third, hifdh, 'hidden circle', 'Synthetic']);
      // The organization-wide admin reads Hifdh: the same held reason is in scope, no event.
      const adminBefore = (await events(admin)).length;
      const seen = await movePreview(admin, m.source, m.dest);
      expect(seen.duties.map((x) => x.heldReasons)).toEqual([['OVERLAP_UNAUTHORIZED']]);
      expect(await events(admin)).toHaveLength(adminBefore);
      // The move's own response (moved ids, templates, publication) carries no busy time: no
      // event, though its successor stays a draft for the same reason.
      const res = moveFutureDutiesResponseSchema.parse(
        s.ok(
          await s.call(
            schoolManager,
            'post',
            `/schedules/assignments/${m.source}/move-future-duties`,
            moveBody(p),
            randomUUID(),
          ),
          200,
        ).body,
      );
      expect(res.moved).toHaveLength(1);
      expect(
        await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: res.moved[0]?.to } }),
      ).toMatchObject({ status: 'DRAFT', publishedRevision: null });
      expect(await events(schoolManager)).toHaveLength(before + 1);
    });

    it('move preview: the same held reason caused by an in-scope duty writes nothing', async () => {
      const m = await overlappingMove(school);
      const before = (await events(schoolManager)).length;
      const p = await movePreview(schoolManager, m.source, m.dest);
      expect(p.duties.map((x) => x.heldReasons)).toEqual([['OVERLAP_UNAUTHORIZED']]);
      expect(await events(schoolManager)).toHaveLength(before);
    });

    it('move preview: fails closed (no event, no preview released)', async () => {
      const m = await overlappingMove(hifdh);
      const before = (await events(schoolManager)).length;
      failBusyAudit();
      const res = await movePreviewRes(schoolManager, m.source, m.dest);
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('OVERLAP_UNAUTHORIZED');
      expect(res.text).not.toContain(m.x.id);
      vi.restoreAllMocks();
      expect(await events(schoolManager)).toHaveLength(before);
      // Without the failure the same preview is released and audited once.
      await movePreview(schoolManager, m.source, m.dest);
      expect(await events(schoolManager)).toHaveLength(before + 1);
    });

    it('own-duty counts only: the impact preview, 409 SCHEDULE_IMPACT and the resolved end write nothing for a partial-scope caller', async () => {
      // The Person is busy in Hifdh at the same time as the School duty: real out-of-scope
      // busy time exists (the overlap list discloses it), but no assignment-change response
      // below carries it.
      const p = await person();
      const date = nextDay();
      const own = await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00', 'Synthetic hidden circle');
      const control = (await events(schoolManager)).length;
      const listed = await overlaps(schoolManager, `from=${date}&to=${date}&personId=${p.person}`);
      expect(listed).toHaveLength(1);
      expect(await events(schoolManager)).toHaveLength(control + 1);
      const before = control + 1;
      const endDate = d(day - 1);
      // GET /assignments/:id/schedule-impact: counts of the School assignment's own duty.
      const preview = scheduleImpactPreviewSchema.parse(
        s.ok(
          await s.call(
            schoolManager,
            'get',
            `/assignments/${p.school}/schedule-impact?change=END&date=${endDate}`,
          ),
          200,
        ).body,
      );
      expect(preview).toMatchObject({ detailed: true, counts: { uncovered: 1 } });
      expect(preview.categories.H1.map((x) => x.occurrenceId)).toEqual([own.id]);
      expect(await events(schoolManager)).toHaveLength(before);
      // 409 SCHEDULE_IMPACT: the same own-duty counts and the token.
      const end = (body: Record<string, unknown>, key?: string) =>
        s.call(
          schoolManager,
          'post',
          `/assignments/${p.school}/end`,
          { endReasonCategory: 'COMPLETED', reason: 'Synthetic end', ...body },
          key,
        );
      const problem = s.problem(
        await end({ version: await assignmentVersion(app, p.school), endDate }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(problem.scheduleImpact).toMatchObject({ occurrences: 1, earliestDate: date });
      expect(await events(schoolManager)).toHaveLength(before);
      // The resolved end (and its idempotent replay).
      const key = randomUUID();
      const body = {
        version: await assignmentVersion(app, p.school),
        endDate,
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: problem.scheduleImpact?.impactToken,
          uncovered: { action: 'CANCEL' },
        },
      };
      const ok = assignmentEndResponseSchema.parse(s.ok(await end(body, key), 200).body);
      expect(ok.assignment.endDate).toBe(endDate);
      expect(s.ok(await end(body, key), 200).headers['idempotency-replayed']).toBe('true');
      expect(
        await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: own.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      expect(await events(schoolManager)).toHaveLength(before);
    });
  });
});
