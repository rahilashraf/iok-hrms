import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connectForRaces } from './support/schedule-sql.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Batch 3.8D, P38C-T2 = Option B (Owner approval of 2026-11-17). A correction that transfers an
 * assignment AND narrows its dates: duties affected only by the transfer use
 * `transfer: MOVE_WITH_ASSIGNMENT` (or `slotDuties`); duties outside the new dates use their
 * coverage-specific field (`uncovered`, `partlyCovered`, `fullyCovered`). No field is applied to
 * another field's duties, and a field that would resolve nothing with `transfer` is refused.
 * Real API, PostgreSQL 17, its own scratch database, synthetic data only.
 */
describe('transfer resolution, Option B (P38C-T2; PostgreSQL, scratch database)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let t: ReturnType<typeof timetableClient>;
  let owner: Actor;
  let teacher: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  const END = d(20);

  async function world() {
    const from = await s.program(owner, `Synthetic From ${s.letters()}`);
    const to = await s.program(owner, `Synthetic To ${s.letters()}`);
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = (
      await s.assignment(owner, e.id, { positionId: teacher, programId: from, startDate: d(-30) })
    ).id;
    return { from, to, person, assignment };
  }

  /** Another Person's ACTIVE assignment in `programId` (`kind` SUPPLY_POOL for a substitute). */
  async function colleague(programId: string, kind?: string) {
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, {
      kind: kind ? 'TEMPORARY_PAID' : 'EMPLOYMENT',
      startDate: d(-30),
    });
    const assignment = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId,
        startDate: d(-30),
        ...(kind ? { kind } : {}),
      })
    ).id;
    return { person, assignment };
  }

  const duty = (assignmentId: string, date: string, from = '08:30', to = '15:30') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  async function publish(programId: string, date: string) {
    const body = await withPreviewToken(s, owner, {
      programId,
      from: date,
      to: date,
      acknowledgeWarnings: [UNDELIVERABLE],
    });
    s.ok(await s.call(owner, 'post', '/schedules/publications', body, randomUUID()), 201);
  }

  /** A RELEASED coverage request on `occurrenceId` covered from..to by `substitute`. */
  async function covered(occurrenceId: string, substitute: string, from: string, to: string) {
    const q = s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${occurrenceId}/coverage-requirements`, {
        reasonCategory: 'TRAINING',
        releaseState: 'RELEASED',
        ...(from === '08:30' && to === '15:30' ? {} : { localStartTime: from, localEndTime: to }),
      }),
      201,
    ).body as { id: string };
    const c = s.ok(
      await s.call(owner, 'post', `/schedules/coverage-requirements/${q.id}/assignments`, {
        payArrangement: 'SEPARATELY_PAID',
        substituteAssignmentId: substitute,
        localStartTime: from,
        localEndTime: to,
      }),
      201,
    ).body as { id: string };
    return { requirementId: q.id, coverageId: c.id };
  }

  const patch = (actor: Actor, id: string, body: Record<string, unknown>, key?: string) =>
    s.call(actor, 'patch', `/assignments/${id}`, { reason: 'Synthetic correction', ...body }, key);

  async function token(actor: Actor, id: string, change: Record<string, unknown>) {
    return s.problem(
      await patch(actor, id, { ...change, version: await assignmentVersion(app, id) }),
      409,
      'SCHEDULE_IMPACT',
    ).scheduleImpact?.impactToken as string;
  }

  async function resolve(
    actor: Actor,
    id: string,
    change: Record<string, unknown>,
    resolution: Record<string, unknown>,
    opts: { token?: string; key?: string; version?: number } = {},
  ) {
    return patch(
      actor,
      id,
      {
        ...change,
        version: opts.version ?? (await assignmentVersion(app, id)),
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: opts.token ?? (await token(actor, id, change)),
          ...resolution,
        },
      },
      opts.key ?? randomUUID(),
    );
  }

  const MOVE = { transfer: { action: 'MOVE_WITH_ASSIGNMENT' } };
  const CANCEL = { action: 'CANCEL' };
  const change = (w: { to: string }) => ({ programId: w.to, endDate: END });
  const row = (id: string) => prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
  const successors = (id: string) =>
    prisma.shiftOccurrence.findMany({
      where: { succeedsOccurrenceId: id, status: { not: 'CANCELLED' } },
      orderBy: { startAt: 'asc' },
    });
  const categoryOf = async (id: string) =>
    (
      await prisma.shiftOccurrenceRevision.findFirstOrThrow({
        where: { occurrenceId: id, cancellationCategory: { not: null } },
        orderBy: { revision: 'desc' },
      })
    ).cancellationCategory;

  const fingerprint = async () =>
    (
      await prisma.$queryRaw<{ f: string }[]>`
        SELECT concat_ws(':',
          (SELECT count(*) FROM shift_occurrences), (SELECT sum(version) FROM shift_occurrences),
          (SELECT count(*) FROM shift_occurrence_revisions),
          (SELECT count(*) FROM coverage_assignments), (SELECT sum(version) FROM coverage_assignments),
          (SELECT count(*) FROM schedule_templates), (SELECT sum(version) FROM assignments),
          (SELECT count(*) FROM schedule_impact_resolutions),
          (SELECT count(*) FROM schedule_publications), (SELECT count(*) FROM notifications),
          (SELECT count(*) FROM idempotency_keys)) AS f`
    )[0]?.f;

  beforeAll(async () => {
    scratch = await createScratchDatabase('transferb');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER']);
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  it('O1 partly covered: the transfer-only duty moves (coverage superseded); the one after the end gets partlyCovered (covered part to the substitute)', async () => {
    const w = await world();
    const sub = await colleague(w.from, 'SUPPLY_POOL');
    const inside = await duty(w.assignment, d(5));
    const outside = await duty(w.assignment, d(30));
    await publish(w.from, d(5));
    await publish(w.from, d(30));
    const cIn = await covered(inside.id, sub.assignment, '10:00', '12:00');
    const cOut = await covered(outside.id, sub.assignment, '10:00', '12:00');
    await publish(w.from, d(5));
    await publish(w.from, d(30));
    // partlyCovered is required for the duty outside the new dates.
    const missing = await resolve(owner, w.assignment, change(w), MOVE);
    s.problem(missing, 400, 'VALIDATION_FAILED');
    expect(missing.text).toMatch(/scheduleResolution\.partlyCovered/);
    s.ok(
      await resolve(owner, w.assignment, change(w), {
        ...MOVE,
        partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: CANCEL },
      }),
      200,
    );
    // Inside: moved with the assignment; its coverage is superseded (R4.5), not attributed.
    const [moved, ...more] = await successors(inside.id);
    expect(more).toEqual([]);
    expect(moved).toMatchObject({ assignmentId: w.assignment, programId: w.to });
    expect(
      await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: cIn.coverageId } }),
    ).toMatchObject({ status: 'SUPERSEDED', successorOccurrenceId: null });
    // Outside: the covered part becomes the substitute's duty; the rest is cancelled.
    const out = await successors(outside.id);
    expect(out.map((o) => o.assignmentId)).toEqual([sub.assignment]);
    expect(out[0]?.programId).toBe(w.from);
    expect(
      await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: cOut.coverageId } }),
    ).toMatchObject({ status: 'SUPERSEDED', successorOccurrenceId: out[0]?.id });
    expect(await categoryOf(inside.id)).toBe('PROGRAM_CHANGE');
    expect(await categoryOf(outside.id)).toBe('ASSIGNMENT_ENDED');
    expect(await s.violations()).toEqual([]);
  });

  it('O2 fully covered: the transfer-only duty moves; the one after the end is attributed to the substitute by fullyCovered', async () => {
    const w = await world();
    const sub = await colleague(w.from, 'SUPPLY_POOL');
    const inside = await duty(w.assignment, d(6));
    const outside = await duty(w.assignment, d(31));
    await publish(w.from, d(6));
    await publish(w.from, d(31));
    await covered(inside.id, sub.assignment, '08:30', '15:30');
    await covered(outside.id, sub.assignment, '08:30', '15:30');
    await publish(w.from, d(6));
    await publish(w.from, d(31));
    s.problem(await resolve(owner, w.assignment, change(w), MOVE), 400, 'VALIDATION_FAILED');
    s.ok(
      await resolve(owner, w.assignment, change(w), {
        ...MOVE,
        fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
      }),
      200,
    );
    expect((await successors(inside.id)).map((o) => [o.assignmentId, o.programId])).toEqual([
      [w.assignment, w.to],
    ]);
    expect((await successors(outside.id)).map((o) => [o.assignmentId, o.programId])).toEqual([
      [sub.assignment, w.from],
    ]);
    expect(await s.violations()).toEqual([]);
  });

  it('O3 coverage fields are never silently ignored: with transfer they apply only to duties outside the new dates, otherwise they are refused', async () => {
    const w = await world();
    const sub = await colleague(w.from, 'SUPPLY_POOL');
    const inside = await duty(w.assignment, d(7));
    await publish(w.from, d(7));
    await covered(inside.id, sub.assignment, '10:00', '12:00');
    await publish(w.from, d(7));
    const before = await fingerprint();
    // A single transfer: partlyCovered would resolve nothing (the duty moves): refused.
    const res = await resolve(
      owner,
      w.assignment,
      { programId: w.to },
      { ...MOVE, partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: CANCEL } },
    );
    s.problem(res, 400, 'VALIDATION_FAILED');
    expect(res.text).toMatch(/scheduleResolution\.partlyCovered/);
    // The web dialog relies on this message prefix to remove the choice (P38C-T2 re-review).
    expect(res.text).toMatch(/"message":"not used: /);
    expect(await fingerprint()).toBe(before);
    // Without transfer, the transfer-only covered duty takes partlyCovered (no MOVE needed).
    s.ok(
      await resolve(
        owner,
        w.assignment,
        { programId: w.to },
        { partlyCovered: { covered: 'ATTRIBUTE_TO_SUBSTITUTE', uncovered: CANCEL } },
      ),
      200,
    );
    expect((await successors(inside.id)).map((o) => o.assignmentId)).toEqual([sub.assignment]);
    expect(await s.violations()).toEqual([]);
  });

  it('O4 slot duties: with transfer, the transfer-only slot duty needs slotDuties even when uncovered is sent; the slot duty after the end uses uncovered; slotDuties without transfer is refused', async () => {
    const w = await world();
    const target = await colleague(w.from);
    const cell = (date: string) => ({
      localDate: date,
      seriesKey: 'salah:fajr',
      localStartTime: '06:00',
      localEndTime: '06:30',
      holders: [{ assignmentId: w.assignment }],
    });
    await t.save(owner, { programId: w.from, from: d(4), to: d(4), cells: [cell(d(4))] });
    await t.save(owner, { programId: w.from, from: d(30), to: d(30), cells: [cell(d(30))] });
    const [inside, outside] = await prisma.shiftOccurrence.findMany({
      where: { assignmentId: w.assignment, slotId: { not: null } },
      orderBy: { localDate: 'asc' },
    });
    const before = await fingerprint();
    const noSlot = await resolve(owner, w.assignment, change(w), {
      ...MOVE,
      uncovered: { action: 'REASSIGN', toAssignmentId: target.assignment },
    });
    s.problem(noSlot, 400, 'VALIDATION_FAILED');
    expect(noSlot.text).toMatch(/scheduleResolution\.slotDuties/);
    const noTransfer = await resolve(owner, w.assignment, change(w), {
      uncovered: CANCEL,
      slotDuties: CANCEL,
    });
    s.problem(noTransfer, 400, 'VALIDATION_FAILED');
    expect(noTransfer.text).toMatch(/"message":"only with transfer: /);
    expect(await fingerprint()).toBe(before);
    s.ok(
      await resolve(owner, w.assignment, change(w), {
        ...MOVE,
        slotDuties: CANCEL,
        uncovered: { action: 'REASSIGN', toAssignmentId: target.assignment },
      }),
      200,
    );
    // Inside: slotDuties CANCEL (no successor). Outside: uncovered REASSIGN keeps its slot.
    expect(await successors(inside?.id as string)).toEqual([]);
    const [re] = await successors(outside?.id as string);
    expect(re).toMatchObject({ assignmentId: target.assignment, slotId: outside?.slotId });
    expect(await s.violations()).toEqual([]);
  });

  it('O5 overlap refusal: an uncovered REASSIGN target that already works then is refused as a whole; nothing changes', async () => {
    const w = await world();
    const target = await colleague(w.from);
    await duty(w.assignment, d(8));
    await duty(w.assignment, d(32));
    await duty(target.assignment, d(32), '09:00', '10:00');
    const before = await fingerprint();
    const res = await resolve(owner, w.assignment, change(w), {
      ...MOVE,
      uncovered: { action: 'REASSIGN', toAssignmentId: target.assignment },
    });
    expect(res.status).toBe(409);
    expect(await fingerprint()).toBe(before);
  });

  it('O6 publication and notifications: the moved duty is a published PROGRAM_CHANGE plus a published successor; the duty after the end a published ASSIGNMENT_ENDED; history is kept', async () => {
    const w = await world();
    const inside = await duty(w.assignment, d(9));
    const outside = await duty(w.assignment, d(33));
    await publish(w.from, d(9));
    await publish(w.from, d(33));
    const history = await prisma.shiftOccurrenceRevision.findMany({
      where: { occurrenceId: { in: [inside.id, outside.id] } },
      orderBy: [{ occurrenceId: 'asc' }, { revision: 'asc' }],
    });
    const noticesBefore = await prisma.notification.count({
      where: { recipientPersonId: w.person },
    });
    s.ok(await resolve(owner, w.assignment, change(w), { ...MOVE, uncovered: CANCEL }), 200);
    const after = await prisma.shiftOccurrenceRevision.findMany({
      where: { occurrenceId: { in: [inside.id, outside.id] } },
      orderBy: [{ occurrenceId: 'asc' }, { revision: 'asc' }],
    });
    // Earlier revisions are immutable; one cancellation revision is appended to each.
    const key = (r: { occurrenceId: string; revision: number }) =>
      `${r.occurrenceId}:${r.revision}`;
    const old = new Set(history.map(key));
    expect(after.filter((r) => old.has(key(r)))).toEqual(history);
    expect(after).toHaveLength(history.length + 2);
    for (const id of [inside.id, outside.id]) {
      const o = await row(id);
      expect(o).toMatchObject({ status: 'CANCELLED', publishedRevision: o.revision });
    }
    expect(await categoryOf(inside.id)).toBe('PROGRAM_CHANGE');
    expect(await categoryOf(outside.id)).toBe('ASSIGNMENT_ENDED');
    const [moved] = await successors(inside.id);
    expect(moved).toMatchObject({ programId: w.to, publishedLive: true });
    expect(await successors(outside.id)).toEqual([]);
    // Notices: both cancellations and the moved duty's publication, in one publication.
    const notices = await prisma.notification.findMany({
      where: { recipientPersonId: w.person },
      orderBy: { createdAt: 'asc' },
      skip: noticesBefore,
    });
    expect(notices.map((n) => [n.kind, n.occurrenceId]).sort()).toEqual(
      [
        ['DUTY_CANCELLED', inside.id],
        ['DUTY_CANCELLED', outside.id],
        ['DUTY_PUBLISHED', moved?.id],
      ].sort(),
    );
    expect(new Set(notices.map((n) => n.publicationId)).size).toBe(1);
    expect(await s.violations()).toEqual([]);
  });

  it('O7 idempotency: the same key replays the combined resolution; another body with that key is refused; nothing more is written', async () => {
    const w = await world();
    await duty(w.assignment, d(10));
    await duty(w.assignment, d(34));
    const key = randomUUID();
    const tok = await token(owner, w.assignment, change(w));
    const version = await assignmentVersion(app, w.assignment);
    const body = { ...MOVE, uncovered: CANCEL };
    const one = s.ok(
      await resolve(owner, w.assignment, change(w), body, { token: tok, key, version }),
      200,
    );
    const written = await fingerprint();
    const two = s.ok(
      await resolve(owner, w.assignment, change(w), body, { token: tok, key, version }),
      200,
    );
    expect(two.headers['idempotency-replayed']).toBe('true');
    expect(two.body).toEqual(one.body);
    const other = await resolve(
      owner,
      w.assignment,
      change(w),
      { uncovered: CANCEL },
      { token: tok, key, version },
    );
    expect(other.status).toBe(409);
    expect(await fingerprint()).toBe(written);
  });

  it('O8 stale preview under a deterministic lock barrier: a duty changed while the combined resolution waits makes it SCHEDULE_IMPACT_CHANGED; nothing is written; a fresh token applies Option B', async () => {
    const c: pg.Client = await connectForRaces(scratch.url);
    try {
      const w = await world();
      const inside = await duty(w.assignment, d(11));
      const outside = await duty(w.assignment, d(35));
      const tok = await token(owner, w.assignment, change(w));
      const version = await assignmentVersion(app, w.assignment);
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [
        ACCESS_CONTROL_LOCK_KEY.toString(),
      ]);
      const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const pending: Promise<request.Response> = resolve(
        owner,
        w.assignment,
        change(w),
        { ...MOVE, uncovered: CANCEL },
        { token: tok, version },
      );
      for (;;) {
        const r = await c.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))`,
          [pid],
        );
        if (Number(r.rows[0]?.n) > 0) break;
        await new Promise<void>((done) => setImmediate(done));
      }
      await c.query('UPDATE shift_occurrences SET version = version + 1 WHERE id = $1', [
        outside.id,
      ]);
      await c.query('COMMIT');
      s.problem(await pending, 409, 'SCHEDULE_IMPACT_CHANGED');
      expect((await row(inside.id)).status).not.toBe('CANCELLED');
      expect(await successors(inside.id)).toEqual([]);
      s.ok(await resolve(owner, w.assignment, change(w), { ...MOVE, uncovered: CANCEL }), 200);
      expect((await successors(inside.id)).map((o) => o.programId)).toEqual([w.to]);
      expect(await successors(outside.id)).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('O9 cross-program authorization: a manager of the old program only cannot resolve the combined transfer; with the new program too they can', async () => {
    const w = await world();
    await duty(w.assignment, d(12));
    await duty(w.assignment, d(36));
    const role = await customRole(
      app,
      'Program scheduler',
      ['workforce.read', 'assignments.manage', 'schedules.read', 'schedules.manage'],
      ['PROGRAM'],
    );
    const manager = await scopedActor(app, 'Synthetic Old Manager', role, 'PROGRAM', w.from);
    const ownerToken = await token(owner, w.assignment, change(w));
    const before = await fingerprint();
    const refused = await resolve(
      manager,
      w.assignment,
      change(w),
      { ...MOVE, uncovered: CANCEL },
      { token: ownerToken },
    );
    expect([403, 404]).toContain(refused.status);
    expect(await fingerprint()).toBe(before);
    await grantRole(app, manager.user.id, { id: role }, 'PROGRAM', { scopeId: w.to });
    s.ok(await resolve(manager, w.assignment, change(w), { ...MOVE, uncovered: CANCEL }), 200);
    expect(await s.violations()).toEqual([]);
  });

  it('O11 pending cancellations (security re-review N1): a published duty with an unpublished cancellation is rewritten, not routed; MOVE alone resolves the rest; a field only it would need is refused as unused', async () => {
    const w = await world();
    const moving = await duty(w.assignment, d(14));
    const pending = await duty(w.assignment, d(15));
    await publish(w.from, d(14));
    await publish(w.from, d(15));
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${pending.id}/cancel`, {
        reasonCategory: 'SCHEDULE_CHANGE',
        version: (await row(pending.id)).version,
        reason: 'Synthetic pending cancellation',
      }),
      200,
    );
    const p0 = await row(pending.id);
    expect(p0).toMatchObject({ status: 'CANCELLED', publishedLive: true });
    // Nothing but the moving duty needs a choice: uncovered would resolve nothing.
    const unused = await resolve(
      owner,
      w.assignment,
      { programId: w.to },
      {
        ...MOVE,
        uncovered: CANCEL,
      },
    );
    s.problem(unused, 400, 'VALIDATION_FAILED');
    expect(unused.text).toMatch(/scheduleResolution\.uncovered/);
    s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE), 200);
    expect((await successors(moving.id)).map((o) => o.programId)).toEqual([w.to]);
    expect(await successors(pending.id)).toEqual([]);
    const p1 = await row(pending.id);
    expect(p1).toMatchObject({ status: 'CANCELLED', publishedLive: false });
    expect(p1.publishedRevision).toBe(p1.revision);
    expect(await s.violations()).toEqual([]);
  });

  // Enforcement is activated in this scratch database only (one-way), so this runs last.
  it('O10 eligibility (scratch database only): an ineligible uncovered REASSIGN target for the duties after the end is NOT_ELIGIBLE; nothing changes', async () => {
    const admin = await actorWith(app, ['ADMIN']);
    const w = await world();
    const target = await colleague(w.from);
    await duty(w.assignment, d(13));
    await duty(w.assignment, d(37));
    const typeId = (
      s.ok(
        await s.call(owner, 'post', '/organization/qualification-types', {
          name: `Synthetic check ${s.letters()}`,
          requiresExpiry: false,
        }),
        201,
      ).body as { id: string }
    ).id;
    const q = s.ok(
      await s.call(admin, 'post', `/people/${w.person}/qualifications`, {
        qualificationTypeId: typeId,
        issuedOn: d(-365),
      }),
      201,
    ).body as { id: string; version: number };
    s.ok(
      await s.call(owner, 'post', `/qualifications/${q.id}/verifications`, {
        qualificationVersion: q.version,
        decision: 'VERIFIED',
        method: 'ORIGINAL_SIGHTED',
      }),
      201,
    );
    s.ok(
      await s.call(owner, 'post', '/organization/eligibility-requirements', {
        qualificationTypeId: typeId,
        programId: w.from,
        startDate: d(-60),
        enforcement: 'BLOCKING',
      }),
      201,
    );
    const state = s.ok(await s.call(owner, 'get', '/organization/scheduling-eligibility'), 200)
      .body as { pendingCounts: object };
    s.ok(
      await s.call(owner, 'post', '/organization/scheduling-eligibility/activate', {
        reason: 'Synthetic activation (scratch database)',
        confirmation: 'ENFORCE ELIGIBILITY',
        expectedBlockedDuties: state.pendingCounts,
      }),
      200,
    );
    const before = await fingerprint();
    s.problem(
      await resolve(owner, w.assignment, change(w), {
        ...MOVE,
        uncovered: { action: 'REASSIGN', toAssignmentId: target.assignment },
      }),
      422,
      'NOT_ELIGIBLE',
    );
    expect(await fingerprint()).toBe(before);
  });
});
