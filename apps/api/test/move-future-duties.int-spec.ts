import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type MoveFutureDutiesPreview,
  moveFutureDutiesPreviewSchema,
  moveFutureDutiesResponseSchema,
  myScheduleResponseSchema,
  publicationSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
import { connectForRaces, publishDuty } from './support/schedule-sql.js';
import { STALE_MOVE_TOKEN, scheduleClient } from './support/schedules.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.8C (Owner decision D-2): the move-future-duties preview, its token, and the
 * re-homing of recurring templates as DRAFT successors. Real API, PostgreSQL 17, synthetic data
 * only, in its own scratch database (eligibility enforcement is activated for the eligibility
 * case, and the clock is advanced at the end).
 *
 * Covered: preview content and non-mutation; templates ended or cancelled and their DRAFT
 * successors (recurrence, wall times, program, location, provenance, never materialized);
 * history; exceptions and cancellations; no duplicate materialization when a successor is
 * activated later; DST; blockers; destination dates; permissions, self-moves and age
 * protection; eligibility and overlaps; the stale-preview check (sequential and with
 * deterministic lock barriers for a template change and a publication); idempotent replay;
 * atomic rollback; My Schedule published-only; notifications.
 */
describe('move future duties: preview, token and templates (D-2; PostgreSQL, scratch database)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let links: ReturnType<typeof linkClient>;
  let owner: Actor;
  let admin: Actor;
  let teacher: string;
  let senior: string;
  const clock = new ManualClock(Date.now());
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  /** One adult Person with a source assignment A and a destination B (same program by default). */
  async function world(
    opts: { destProgram?: string; destStart?: string; destEnd?: string; minor?: boolean } = {},
  ) {
    const program = await s.program(owner, `Synthetic Move ${s.letters()}`);
    const person = await s.person(owner, opts.minor ? 'KNOWN_MINOR' : undefined);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const source = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId: program,
        startDate: d(-30),
      })
    ).id;
    const dest = (
      await s.assignment(owner, e.id, {
        positionId: senior,
        programId: opts.destProgram ?? program,
        startDate: opts.destStart ?? d(-30),
        ...(opts.destEnd ? { endDate: opts.destEnd } : {}),
      })
    ).id;
    return { program, person, engagement: e.id, source, dest };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const publish = async (programId: string, from: string, to: string) =>
    publicationSchema.parse(
      s.ok(
        await withPreviewToken(s, owner, ackUndeliverable({ programId, from, to })).then((body) =>
          s.call(owner, 'post', '/schedules/publications', body, randomUUID()),
        ),
        201,
      ).body,
    );

  const previewCall = (actor: Actor, from: string, to: string, fromDate: string) =>
    s.call(
      actor,
      'get',
      `/schedules/assignments/${from}/move-future-duties/preview?toAssignmentId=${to}&fromDate=${fromDate}`,
    );

  const preview = async (
    actor: Actor,
    from: string,
    to: string,
    fromDate: string,
  ): Promise<MoveFutureDutiesPreview> =>
    moveFutureDutiesPreviewSchema.parse(
      s.ok(await previewCall(actor, from, to, fromDate), 200).body,
    );

  const bodyOf = (p: MoveFutureDutiesPreview, extra: Record<string, unknown> = {}) => ({
    version: p.version,
    toAssignmentId: p.toAssignmentId,
    fromDate: p.fromDate,
    previewToken: p.previewToken ?? STALE_MOVE_TOKEN,
    reason: 'Synthetic position change',
    acknowledgeWarnings: [UNDELIVERABLE],
    ...extra,
  });

  const move = (actor: Actor, from: string, body: Record<string, unknown>, key = randomUUID()) =>
    s.call(actor, 'post', `/schedules/assignments/${from}/move-future-duties`, body, key);

  /** Everything a move writes, as one fingerprint (the preview must leave it unchanged). */
  const fingerprint = async () =>
    (
      await prisma.$queryRaw<{ f: string }[]>`
        SELECT concat_ws(':',
          (SELECT count(*) FROM shift_occurrences), (SELECT sum(version) FROM shift_occurrences),
          (SELECT count(*) FROM shift_occurrence_revisions),
          (SELECT count(*) FROM schedule_templates), (SELECT sum(version) FROM schedule_templates),
          (SELECT count(*) FROM schedule_template_revisions),
          (SELECT count(*) FROM schedule_publications), (SELECT count(*) FROM notifications),
          (SELECT count(*) FROM audit_events), (SELECT count(*) FROM idempotency_keys)) AS f`
    )[0]?.f;

  const row = (id: string) => prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });
  const template = (id: string) => prisma.scheduleTemplate.findUniqueOrThrow({ where: { id } });
  const live = (assignmentId: string) =>
    prisma.shiftOccurrence.findMany({
      where: { assignmentId, status: { not: 'CANCELLED' } },
      orderBy: [{ localDate: 'asc' }, { id: 'asc' }],
    });

  async function employeeOf(personId: string): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Employee' });
    await grantRole(app, user.id, 'EMPLOYEE');
    await links.link(owner, user.id, personId);
    return { user, session: await signIn(app, user) };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('movefuture');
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
    s = scheduleClient(app);
    links = linkClient(app, s);
    owner = await actorWith(app, ['OWNER']);
    admin = await actorWith(app, ['ADMIN']);
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
    senior = await s.position(owner, `Senior Teacher ${s.letters()}`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  // -------------------------------------------------------------------------
  // 1–4: the preview and the move with templates
  // -------------------------------------------------------------------------

  it('1: the preview shows duties, templates, successors and outcomes, and changes nothing', async () => {
    const w = await world();
    const published = await duty(w.source, d(20));
    const draft = await duty(w.source, d(21), '13:00', '14:00');
    await publish(w.program, d(20), d(20));
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [1, 3],
      startDate: d(2),
      endDate: d(120),
      localStartTime: '15:00',
      localEndTime: '16:00',
      label: 'Synthetic tutoring',
    });
    const before = await fingerprint();
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(await fingerprint()).toBe(before);
    expect(p).toMatchObject({
      assignmentId: w.source,
      toAssignmentId: w.dest,
      fromDate: d(10),
      templateCutoff: d(9),
      canMove: true,
      blockers: [],
      notMoved: [],
      eligibilityEnforcement: 'NOT_ACTIVE',
    });
    expect(p.previewToken).toMatch(/^mp1\./);
    expect(p.duties.map((x) => [x.occurrenceId, x.published, x.outcome, x.heldReasons])).toEqual([
      [published.id, true, 'PUBLISHED', []],
      [draft.id, false, 'DRAFT', ['ORIGINAL_UNPUBLISHED']],
    ]);
    // A DRAFT template starting before the cut-off is ended there (it stays a draft); its
    // successor covers the rest, in the same pattern and wall times.
    expect(p.templates).toEqual([
      {
        templateId: t.template.id,
        label: 'Synthetic tutoring',
        status: 'DRAFT',
        weekdays: [1, 3],
        intervalWeeks: 1,
        localStartTime: '15:00',
        localEndTime: '16:00',
        endDayOffset: 0,
        action: 'END',
        endDate: d(9),
        successor: { startDate: d(10), endDate: d(120), workLocationCarried: false },
        notCarried: [],
      },
    ]);
    // The same preview twice gives the same token (deterministic; bound to the state).
    expect((await preview(owner, w.source, w.dest, d(10))).previewToken).toBe(p.previewToken);
  });

  it('2: the move re-homes an ACTIVE template as a DRAFT successor, never materialized, with provenance', async () => {
    const w = await world();
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [2],
      startDate: d(1),
      endDate: d(250),
      localStartTime: '16:00',
      localEndTime: '17:30',
    });
    s.ok(
      await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
        version: t.template.version,
      }),
      200,
    );
    const source = await template(t.template.id);
    const mt = source.materializedThrough?.toISOString().slice(0, 10) as string;
    const materialized = await live(w.source);
    expect(materialized.length).toBeGreaterThan(5);
    const p = await preview(owner, w.source, w.dest, d(14));
    const plan = p.templates[0];
    expect(plan).toMatchObject({ action: 'END', endDate: d(13), status: 'ACTIVE' });
    // R2: the successor starts after the last materialized date (those dates move as duties).
    expect(plan?.successor).toEqual({
      startDate: addDays(mt, 1),
      endDate: d(250),
      workLocationCarried: false,
    });
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    const successorId = res.templates[0]?.to as string;
    expect(successorId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.templates).toEqual([{ from: t.template.id, to: successorId }]);
    const ended = await template(t.template.id);
    expect(ended).toMatchObject({ status: 'ENDED', version: source.version + 1 });
    expect(ended.endDate?.toISOString().slice(0, 10)).toBe(d(13));
    const successor = await template(successorId);
    expect(successor).toMatchObject({
      assignmentId: w.dest,
      programId: w.program,
      status: 'DRAFT',
      weekdays: [2],
      intervalWeeks: 1,
      materializedThrough: null,
      selfPrepared: false,
    });
    expect(successor.anchorDate).toEqual(source.anchorDate);
    expect(successor.localStartTime).toEqual(source.localStartTime);
    expect(successor.localEndTime).toEqual(source.localEndTime);
    expect(successor.startDate.toISOString().slice(0, 10)).toBe(addDays(mt, 1));
    // Not materialized: no duty belongs to the successor template.
    expect(await prisma.shiftOccurrence.count({ where: { templateId: successorId } })).toBe(0);
    // Provenance (P38C-1): both revision snapshots and the audit event.
    const revs = await prisma.scheduleTemplateRevision.findMany({
      where: { templateId: { in: [t.template.id, successorId] } },
      orderBy: { revision: 'asc' },
    });
    expect(revs.find((r) => r.templateId === successorId)?.snapshot).toMatchObject({
      copiedFromTemplateId: t.template.id,
    });
    expect(revs.filter((r) => r.templateId === t.template.id).at(-1)?.snapshot).toMatchObject({
      movedToTemplateId: successorId,
      status: 'ENDED',
    });
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'schedule.duties.moved', subjectId: w.source },
    });
    expect(audit.details).toMatchObject({
      templates: [{ from: t.template.id, to: successorId }],
    });
    // The moved template duties are one-off successors on B; those before the date stay on A.
    const onB = await live(w.dest);
    expect(onB.every((o) => o.origin === 'SUCCESSION' && o.templateId === null)).toBe(true);
    expect(onB.every((o) => o.localDate.toISOString().slice(0, 10) >= d(14))).toBe(true);
    const onA = await live(w.source);
    expect(onA.every((o) => o.localDate.toISOString().slice(0, 10) < d(14))).toBe(true);
    expect(onA.length + onB.length).toBe(materialized.length);
    expect(await s.violations()).toEqual([]);
  });

  it('3: a template starting after the cut-off is cancelled; its successor keeps its dates', async () => {
    const w = await world();
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [4],
      startDate: d(30),
      endDate: d(90),
      localStartTime: '08:00',
      localEndTime: '09:00',
    });
    const p = await preview(owner, w.source, w.dest, d(5));
    expect(p.templates[0]).toMatchObject({
      action: 'CANCEL',
      endDate: null,
      successor: { startDate: d(30), endDate: d(90) },
    });
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    expect((await template(t.template.id)).status).toBe('CANCELLED');
    expect(await template(res.templates[0]?.to as string)).toMatchObject({
      status: 'DRAFT',
      assignmentId: w.dest,
    });
  });

  it('4: history is preserved: past duties, earlier publications and revisions are unchanged', async () => {
    const w = await world();
    const early = await duty(w.source, d(3));
    const later = await duty(w.source, d(12));
    const pub = await publish(w.program, d(3), d(12));
    const revisionsBefore = await prisma.shiftOccurrenceRevision.findMany({
      where: { occurrenceId: { in: [early.id, later.id] } },
      orderBy: [{ occurrenceId: 'asc' }, { revision: 'asc' }],
    });
    const p = await preview(owner, w.source, w.dest, d(10));
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
    expect(await row(early.id)).toMatchObject({ status: 'PUBLISHED', assignmentId: w.source });
    const cancelled = await row(later.id);
    expect(cancelled).toMatchObject({ status: 'CANCELLED', assignmentId: w.source });
    // Earlier revisions untouched (append-only), and the earlier publication still lists both.
    const revisionsAfter = await prisma.shiftOccurrenceRevision.findMany({
      where: { occurrenceId: { in: [early.id, later.id] } },
      orderBy: [{ occurrenceId: 'asc' }, { revision: 'asc' }],
    });
    expect(revisionsAfter.slice(0, revisionsBefore.length)).toEqual(revisionsBefore);
    expect(
      await prisma.schedulePublicationItem.count({
        where: { publicationId: pub.id, subjectId: { in: [early.id, later.id] } },
      }),
    ).toBe(2);
  });

  // -------------------------------------------------------------------------
  // 5–7: exceptions, DST, destination dates
  // -------------------------------------------------------------------------

  it('5: exceptions and cancellations: a cancelled template date is neither moved nor re-created', async () => {
    const w = await world();
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: d(1),
      endDate: d(40),
      localStartTime: '07:00',
      localEndTime: '07:30',
    });
    s.ok(
      await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
        version: t.template.version,
      }),
      200,
    );
    const target = (await live(w.source)).find(
      (o) => o.localDate.toISOString().slice(0, 10) === d(20),
    );
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${target?.id}/cancel`, {
        reasonCategory: 'SCHEDULE_CHANGE',
        version: target?.version,
        reason: 'Synthetic exception',
      }),
      200,
    );
    const p = await preview(owner, w.source, w.dest, d(15));
    expect(p.duties.map((x) => x.occurrenceId)).not.toContain(target?.id);
    expect(p.duties.map((x) => x.localDate)).not.toContain(d(20));
    // Every remaining date was materialized: nothing recurring is left to carry.
    expect(p.templates[0]?.successor).toBeNull();
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
    const onB = (await live(w.dest)).map((o) => o.localDate.toISOString().slice(0, 10));
    expect(onB).not.toContain(d(20));
    expect(onB).toHaveLength(26 - 1);
    expect(await row(target?.id as string)).toMatchObject({ status: 'CANCELLED' });
  });

  it('6: DST: moved duties keep their wall times and instants on both sides of a transition', async () => {
    // The next Toronto DST transition (the offset at local noon changes from the day before).
    const offset = (date: string) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        timeZoneName: 'shortOffset',
      })
        .formatToParts(new Date(`${date}T17:00:00Z`))
        .find((x) => x.type === 'timeZoneName')?.value;
    let n = 3;
    while (offset(d(n)) === offset(d(n - 1))) n += 1;
    const w = await world();
    const before = await duty(w.source, d(n - 1), '09:00', '10:00');
    const on = await duty(w.source, d(n), '09:00', '10:00');
    expect(before.startAt.slice(11, 13)).not.toBe(on.startAt.slice(11, 13));
    const p = await preview(owner, w.source, w.dest, d(n - 1));
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    for (const [original, moved] of [
      [before, res.moved.find((m) => m.from === before.id)?.to],
      [on, res.moved.find((m) => m.from === on.id)?.to],
    ] as const) {
      const succ = await row(moved as string);
      expect(succ.startAt.toISOString()).toBe(new Date(original.startAt).toISOString());
      expect(succ.endAt.toISOString()).toBe(new Date(original.endAt).toISOString());
      expect(succ.localStartTime.toISOString().slice(11, 16)).toBe('09:00');
      expect(succ.localEndTime.toISOString().slice(11, 16)).toBe('10:00');
    }
  });

  it('7: a duty outside the destination blocks the move; template dates beyond it are listed as not carried', async () => {
    const w = await world({ destStart: d(20), destEnd: d(60) });
    await duty(w.source, d(12));
    await s.template(owner, {
      assignmentId: w.source,
      weekdays: [5],
      startDate: d(25),
      endDate: d(100),
      localStartTime: '10:00',
      localEndTime: '11:00',
    });
    const blocked = await preview(owner, w.source, w.dest, d(10));
    expect(blocked).toMatchObject({ canMove: false, previewToken: null });
    expect(blocked.blockers).toEqual([
      { code: 'OUTSIDE_DESTINATION', occurrenceIds: [expect.any(String)] },
    ]);
    const before = await fingerprint();
    s.problem(await move(owner, w.source, bodyOf(blocked)), 409, 'CONFLICT');
    expect(await fingerprint()).toBe(before);
    // From the destination's start on: movable; the template beyond its end is not carried.
    const p = await preview(owner, w.source, w.dest, d(20));
    expect(p.canMove).toBe(true);
    expect(p.templates[0]).toMatchObject({
      action: 'CANCEL',
      successor: { startDate: d(25), endDate: d(60) },
      notCarried: [{ from: d(61), to: d(100), reason: 'AFTER_DESTINATION_END' }],
    });
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
    expect(await s.violations()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 8–11: validation, permissions, self, age protection
  // -------------------------------------------------------------------------

  it('8: invalid input, a missing or inactive destination, and another Person are refused without changes', async () => {
    const w = await world();
    await duty(w.source, d(15));
    const writes = async () => (await fingerprint())?.split(':').slice(0, 8);
    const before = await writes();
    s.problem(await previewCall(owner, w.source, w.dest, '2026-02-30'), 400, 'VALIDATION_FAILED');
    s.problem(await previewCall(owner, w.source, 'not-a-uuid', d(5)), 400, 'VALIDATION_FAILED');
    s.problem(
      await s.call(
        owner,
        'get',
        `/schedules/assignments/${w.source}/move-future-duties/preview?fromDate=${d(5)}`,
      ),
      400,
      'VALIDATION_FAILED',
    );
    s.problem(await previewCall(owner, w.source, randomUUID(), d(5)), 403, 'FORBIDDEN');
    s.problem(await previewCall(owner, w.source, w.source, d(5)), 400, 'VALIDATION_FAILED');
    const other = await world();
    s.problem(await previewCall(owner, w.source, other.dest, d(5)), 400, 'VALIDATION_FAILED');
    // A POST without a token, or with a malformed one, is refused by validation.
    const p = await preview(owner, w.source, w.dest, d(5));
    const { previewToken: _t, ...noToken } = bodyOf(p);
    s.problem(await move(owner, w.source, noToken), 400, 'VALIDATION_FAILED');
    s.problem(
      await move(owner, w.source, bodyOf(p, { previewToken: 'mp1.short' })),
      400,
      'VALIDATION_FAILED',
    );
    // Refusals write nothing but their DENIED audit events.
    expect(await writes()).toEqual(before);
    const ended = await world();
    s.ok(
      await s.call(owner, 'post', `/assignments/${ended.dest}/end`, {
        version: (await prisma.assignment.findUniqueOrThrow({ where: { id: ended.dest } })).version,
        endDate: d(-1),
        endReasonCategory: 'COMPLETED',
        reason: 'Synthetic end',
      }),
      200,
    );
    await duty(ended.source, d(15));
    // An ended destination cannot receive future duties: the preview lists the blocker.
    const blocked = await preview(owner, ended.source, ended.dest, d(5));
    expect(blocked).toMatchObject({
      canMove: false,
      previewToken: null,
      blockers: [{ code: 'OUTSIDE_DESTINATION' }],
    });
  });

  it('9: permissions: preview and move need schedules.manage over both assignments; refusals are audited', async () => {
    const w = await world();
    const otherProgram = await s.program(owner, `Synthetic Other ${s.letters()}`);
    const cross = await world({ destProgram: otherProgram });
    await duty(w.source, d(15));
    await duty(cross.source, d(15));
    const role = await customRole(
      app,
      'Program scheduler',
      ['workforce.read', 'schedules.read', 'schedules.manage', 'schedules.publish'],
      ['PROGRAM'],
    );
    const manager = await scopedActor(app, 'Synthetic Manager', role, 'PROGRAM', cross.program);
    // Destination outside the manager's scope: refused (preview and move), audited.
    s.problem(await previewCall(manager, cross.source, cross.dest, d(10)), 403, 'FORBIDDEN');
    s.problem(
      await move(manager, cross.source, {
        version: 1,
        toAssignmentId: cross.dest,
        fromDate: d(10),
        previewToken: STALE_MOVE_TOKEN,
        reason: 'Synthetic',
      }),
      403,
      'FORBIDDEN',
    );
    expect(
      await prisma.auditEvent.count({
        where: { action: 'access.denied', subjectId: cross.source, outcome: 'DENIED' },
      }),
    ).toBeGreaterThanOrEqual(2);
    // Source outside the scope (another program, invisible): 404.
    s.problem(await previewCall(manager, w.source, w.dest, d(10)), 404, 'NOT_FOUND');
    // A reader cannot preview (route guard).
    const readerRole = await customRole(app, 'Reader', ['schedules.read'], ['PROGRAM']);
    const reader = await scopedActor(app, 'Synthetic Reader', readerRole, 'PROGRAM', w.program);
    s.problem(await previewCall(reader, w.source, w.dest, d(10)), 403, 'FORBIDDEN');
    // In scope: the program manager previews and moves.
    const inScope = await world();
    await duty(inScope.source, d(16));
    const m2 = await scopedActor(app, 'Synthetic Manager 2', role, 'PROGRAM', inScope.program);
    const p = await preview(m2, inScope.source, inScope.dest, d(10));
    s.ok(await move(m2, inScope.source, bodyOf(p)), 200);
  });

  it('10: a manager cannot preview or move their own duties (R6), and a token is bound to its caller', async () => {
    const w = await world();
    await duty(w.source, d(15));
    // A manager linked to the Person: the duties are their own.
    const user = await createTestUser(app, { displayName: 'Synthetic Self Scheduler' });
    await grantRole(app, user.id, 'ADMIN');
    await links.link(owner, user.id, w.person);
    const self: Actor = { user, session: await signIn(app, user) };
    s.problem(await previewCall(self, w.source, w.dest, d(10)), 403, 'FORBIDDEN');
    s.problem(
      await move(self, w.source, {
        version: 1,
        toAssignmentId: w.dest,
        fromDate: d(10),
        previewToken: STALE_MOVE_TOKEN,
        reason: 'Synthetic',
      }),
      403,
      'FORBIDDEN',
    );
    expect(
      await prisma.auditEvent.count({
        where: { action: 'access.denied', actorUserId: user.id, subjectId: w.source },
      }),
    ).toBe(2);
    // Another manager's token is not valid for this caller: stale, nothing changed.
    const p = await preview(owner, w.source, w.dest, d(10));
    s.problem(await move(admin, w.source, bodyOf(p)), 409, 'MOVE_PREVIEW_STALE');
    expect((await live(w.dest)).length).toBe(0);
    s.ok(await move(admin, w.source, bodyOf(await preview(admin, w.source, w.dest, d(10)))), 200);
  });

  it('11: age protection: a minor’s assignments are hidden (404) from a manager without minors access', async () => {
    const w = await world({ minor: true });
    await duty(w.source, d(15));
    const role = await customRole(
      app,
      'Scheduler (no minors)',
      ['workforce.read', 'schedules.read', 'schedules.manage'],
      ['PROGRAM'],
    );
    const manager = await scopedActor(app, 'Synthetic Manager', role, 'PROGRAM', w.program);
    s.problem(await previewCall(manager, w.source, w.dest, d(10)), 404, 'NOT_FOUND');
    s.problem(
      await move(manager, w.source, {
        version: 1,
        toAssignmentId: w.dest,
        fromDate: d(10),
        previewToken: STALE_MOVE_TOKEN,
        reason: 'Synthetic',
      }),
      404,
      'NOT_FOUND',
    );
    expect((await live(w.dest)).length).toBe(0);
    // The Owner (read_minors) can.
    const p = await preview(owner, w.source, w.dest, d(10));
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
  });

  // -------------------------------------------------------------------------
  // 12–13: blockers
  // -------------------------------------------------------------------------

  it('12: a duty with a live coverage request blocks the move (P34B-8): no token, refused, nothing changed', async () => {
    const w = await world();
    const o = await duty(w.source, d(18));
    await publish(w.program, d(18), d(18));
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
        reasonCategory: 'OTHER',
        localStartTime: '09:00',
        localEndTime: '10:00',
      }),
      201,
    );
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p).toMatchObject({
      canMove: false,
      previewToken: null,
      blockers: [{ code: 'COVERAGE_REQUEST', occurrenceIds: [o.id] }],
    });
    const before = await fingerprint();
    const refused = s.problem(await move(owner, w.source, bodyOf(p)), 409, 'CONFLICT');
    expect(refused.detail).toMatch(/coverage requests/);
    expect(await fingerprint()).toBe(before);
  });

  it('13: started duties on or after the date are not moved and are listed; the cut-off is today', async () => {
    const w = await world();
    const started = await s.duty(owner, {
      assignmentId: w.source,
      localDate: d(-1),
      localStartTime: '09:00',
      localEndTime: '10:00',
      backfill: true,
    });
    const later = await duty(w.source, d(5));
    const p = await preview(owner, w.source, w.dest, d(-1));
    expect(p.duties.map((x) => x.occurrenceId)).toEqual([later.id]);
    expect(p.notMoved).toEqual([{ occurrenceId: started.id, localDate: d(-1), reason: 'STARTED' }]);
    expect(p.templateCutoff).toBe(today);
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
    expect(await row(started.id)).toMatchObject({ assignmentId: w.source, status: 'DRAFT' });
  });

  // -------------------------------------------------------------------------
  // 14–15: eligibility and overlaps (what stays a draft, and why)
  // -------------------------------------------------------------------------

  it('14: overlaps: a moved duty that would overlap without authorization stays a draft, as previewed', async () => {
    const w = await world();
    const otherProgram = await s.program(owner, `Synthetic Hifdh ${s.letters()}`);
    const third = (
      await s.assignment(owner, w.engagement, {
        positionId: teacher,
        programId: otherProgram,
        startDate: d(-30),
      })
    ).id;
    const a = await duty(w.source, d(22), '09:00', '10:00');
    await duty(third, d(22), '09:30', '10:30');
    // Authorize the source pair only (the destination pair is not authorized).
    s.ok(
      await s.call(owner, 'post', '/schedules/overlap-authorizations', {
        personId: w.person,
        assignmentAId: w.source,
        assignmentBId: third,
        kind: 'TEMPORARY',
        validFrom: d(22),
        validTo: d(22),
        compatibilityStatement: 'Synthetic: the two duties share one room.',
        reason: 'Synthetic overlap approval',
      }),
      201,
    );
    await publish(w.program, d(22), d(22));
    await publish(otherProgram, d(22), d(22));
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p.duties).toEqual([
      expect.objectContaining({
        occurrenceId: a.id,
        outcome: 'DRAFT',
        heldReasons: ['OVERLAP_UNAUTHORIZED'],
      }),
    ]);
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    expect(await row(res.moved[0]?.to as string)).toMatchObject({
      status: 'DRAFT',
      publishedRevision: null,
    });
  });

  // -------------------------------------------------------------------------
  // 15–17: the stale-preview check
  // -------------------------------------------------------------------------

  it('15: a template changed after the preview makes it stale; nothing is changed; a new preview works', async () => {
    const w = await world();
    await duty(w.source, d(15));
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [3],
      startDate: d(2),
      endDate: d(80),
      localStartTime: '12:00',
      localEndTime: '13:00',
    });
    const p = await preview(owner, w.source, w.dest, d(10));
    s.ok(
      await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
        version: t.template.version,
        label: 'Synthetic renamed',
        reason: 'Synthetic edit',
      }),
      200,
    );
    const before = await fingerprint();
    const key = randomUUID();
    s.problem(await move(owner, w.source, bodyOf(p), key), 409, 'MOVE_PREVIEW_STALE');
    expect(await fingerprint()).toBe(before);
    // A refusal is not stored against the key: the same key with a fresh preview succeeds.
    const fresh = await preview(owner, w.source, w.dest, d(10));
    expect(fresh.previewToken).not.toBe(p.previewToken);
    expect(fresh.templates[0]?.label).toBe('Synthetic renamed');
    s.ok(await move(owner, w.source, bodyOf(fresh)), 200);
  });

  it('16: a publication of a moved duty after the preview makes it stale', async () => {
    const w = await world();
    await duty(w.source, d(16));
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p.duties[0]?.published).toBe(false);
    await publish(w.program, d(16), d(16));
    const before = await fingerprint();
    s.problem(await move(owner, w.source, bodyOf(p)), 409, 'MOVE_PREVIEW_STALE');
    expect(await fingerprint()).toBe(before);
    const fresh = await preview(owner, w.source, w.dest, d(10));
    expect(fresh.duties[0]).toMatchObject({ published: true, outcome: 'PUBLISHED' });
  });

  describe('17: deterministic barriers: changes committed while the move waits for its locks', () => {
    /** Holds `lockSql` in a raw transaction, starts the move, waits until it is blocked by this
     * client, runs `change` on the same client, commits, and returns the move's answer. */
    async function moveAround(
      c: pg.Client,
      lockSql: string,
      params: unknown[],
      send: () => Promise<request.Response>,
      change: () => Promise<unknown>,
    ) {
      await c.query('BEGIN');
      await c.query(lockSql, params);
      const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      const pending = send().then((res) => res);
      for (;;) {
        const r = await c.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))`,
          [pid],
        );
        if (Number(r.rows[0]?.n) > 0) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await change();
      await c.query('COMMIT');
      return pending;
    }

    it('a template changed while the move waits for its locks is caught under the locks', async () => {
      const c = await connectForRaces(scratch.url);
      try {
        const w = await world();
        await duty(w.source, d(15));
        const t = await s.template(owner, {
          assignmentId: w.source,
          weekdays: [1],
          startDate: d(2),
          endDate: d(70),
          localStartTime: '18:00',
          localEndTime: '19:00',
        });
        const p = await preview(owner, w.source, w.dest, d(10));
        const before = await fingerprint();
        // A concurrent schedule edit holds the shared access lock while it commits: the move
        // (exclusive) waits for it, then reads the edited template under its own locks.
        const res = await moveAround(
          c,
          'SELECT pg_advisory_xact_lock_shared($1::bigint)',
          [ACCESS_CONTROL_LOCK_KEY.toString()],
          () => move(owner, w.source, bodyOf(p)),
          () =>
            c.query(
              `UPDATE schedule_templates SET end_date = $2::date, version = version + 1
                WHERE id = $1`,
              [t.template.id, d(60)],
            ),
        );
        s.problem(res, 409, 'MOVE_PREVIEW_STALE');
        // Only the barrier's own change is visible; the move wrote nothing.
        const after = await fingerprint();
        expect(after?.split(':').slice(0, 4)).toEqual(before?.split(':').slice(0, 4));
        expect((await live(w.dest)).length).toBe(0);
        expect((await template(t.template.id)).status).toBe('DRAFT');
      } finally {
        await c.end();
      }
    });

    it('a duty published while the move waits for its locks is caught under the locks', async () => {
      const c = await connectForRaces(scratch.url);
      try {
        const w = await world();
        const o = await duty(w.source, d(17));
        const p = await preview(owner, w.source, w.dest, d(10));
        // A concurrent publication (shared access lock) commits while the move waits.
        const res = await moveAround(
          c,
          'SELECT pg_advisory_xact_lock_shared($1::bigint)',
          [ACCESS_CONTROL_LOCK_KEY.toString()],
          () => move(owner, w.source, bodyOf(p)),
          () => publishDuty(c, o.id),
        );
        s.problem(res, 409, 'MOVE_PREVIEW_STALE');
        expect(await row(o.id)).toMatchObject({ status: 'PUBLISHED', assignmentId: w.source });
        expect((await live(w.dest)).length).toBe(0);
      } finally {
        await c.end();
      }
    });

    it('control: a change elsewhere while the move waits does not make it stale', async () => {
      const c = await connectForRaces(scratch.url);
      try {
        const w = await world();
        const o = await duty(w.source, d(19));
        const elsewhere = await world();
        const x = await duty(elsewhere.source, d(19));
        const p = await preview(owner, w.source, w.dest, d(10));
        const res = await moveAround(
          c,
          'SELECT pg_advisory_xact_lock_shared($1::bigint)',
          [ACCESS_CONTROL_LOCK_KEY.toString()],
          () => move(owner, w.source, bodyOf(p)),
          () => publishDuty(c, x.id),
        );
        expect(o.id).not.toBe(x.id);
        s.ok(res, 200);
      } finally {
        await c.end();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 18–19: idempotency and atomicity
  // -------------------------------------------------------------------------

  it('18: a repeated request with the same key replays the stored result, even after its token is consumed', async () => {
    const w = await world();
    await duty(w.source, d(15));
    await s.template(owner, {
      assignmentId: w.source,
      weekdays: [5],
      startDate: d(20),
      endDate: d(60),
      localStartTime: '14:00',
      localEndTime: '15:00',
    });
    const p = await preview(owner, w.source, w.dest, d(10));
    const key = randomUUID();
    const [one, two] = await Promise.all([
      move(owner, w.source, bodyOf(p), key),
      move(owner, w.source, bodyOf(p), key),
    ]);
    s.ok(one, 200);
    s.ok(two, 200);
    expect(two.body).toEqual(one.body);
    expect([one, two].filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(1);
    const after = await fingerprint();
    const third = s.ok(await move(owner, w.source, bodyOf(p), key), 200);
    expect(third.headers['idempotency-replayed']).toBe('true');
    expect(third.body).toEqual(one.body);
    expect(await fingerprint()).toBe(after);
    // One move, one successor template, no duplicate duty.
    expect((await live(w.dest)).length).toBe(1);
    expect(await prisma.scheduleTemplate.count({ where: { assignmentId: w.dest } })).toBe(1);
    // The same key with a different body is refused.
    s.problem(
      await move(owner, w.source, bodyOf(p, { reason: 'Different' }), key),
      409,
      'CONFLICT',
    );
    // A new key with the consumed token is stale (the state changed).
    s.problem(await move(owner, w.source, bodyOf(p)), 409, 'MOVE_PREVIEW_STALE');
  });

  it('19: atomicity: a refusal after every write (acknowledgement missing) rolls the whole move back', async () => {
    const w = await world();
    const o = await duty(w.source, d(15));
    await publish(w.program, d(15), d(15));
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [2],
      startDate: d(2),
      endDate: d(50),
      localStartTime: '11:00',
      localEndTime: '12:00',
    });
    // The holder has no account: the publication's notice is undeliverable (P35-11).
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p.acknowledgementsRequired).toEqual([UNDELIVERABLE]);
    expect(p.undeliverable).toMatchObject({ count: 1, people: [{ personId: w.person }] });
    const before = await fingerprint();
    const refused = s.problem(
      await move(owner, w.source, bodyOf(p, { acknowledgeWarnings: [] })),
      409,
      'WARNINGS_UNACKNOWLEDGED',
    );
    expect(refused.publicationWarnings).toEqual([{ code: UNDELIVERABLE, subjectIds: [w.person] }]);
    expect(await fingerprint()).toBe(before);
    expect(await row(o.id)).toMatchObject({ status: 'PUBLISHED', assignmentId: w.source });
    const kept = await template(t.template.id);
    expect(kept.status).toBe('DRAFT');
    expect(kept.endDate?.toISOString().slice(0, 10)).toBe(d(50));
    expect(await prisma.scheduleTemplate.count({ where: { assignmentId: w.dest } })).toBe(0);
    // With the acknowledgement (the same preview is still valid): moved.
    s.ok(await move(owner, w.source, bodyOf(p)), 200);
  });

  // -------------------------------------------------------------------------
  // 20–21: My Schedule and notifications
  // -------------------------------------------------------------------------

  it('20–21: My Schedule shows published duties only; the move notifies; the preview does not', async () => {
    const w = await world();
    const holder = await employeeOf(w.person);
    const pub = await duty(w.source, d(25), '09:00', '10:00');
    const draft = await duty(w.source, d(26), '09:00', '10:00');
    await publish(w.program, d(25), d(25));
    await s.template(owner, {
      assignmentId: w.source,
      weekdays: [1, 2, 3, 4, 5],
      startDate: d(2),
      endDate: d(90),
      localStartTime: '17:00',
      localEndTime: '18:00',
    });
    const notices = () =>
      prisma.notification.findMany({
        where: { recipientPersonId: w.person },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    const noticesBefore = (await notices()).length;
    const p = await preview(owner, w.source, w.dest, d(10));
    expect((await notices()).length).toBe(noticesBefore);
    expect(p.acknowledgementsRequired).toEqual([]);
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p, { acknowledgeWarnings: undefined })), 200).body,
    );
    const kinds = (await notices()).slice(noticesBefore).map((n) => n.kind);
    expect(kinds.sort()).toEqual(['DUTY_CANCELLED', 'DUTY_PUBLISHED'].sort());
    const mine = myScheduleResponseSchema.parse(
      s.ok(await s.call(holder, 'get', `/me/schedule?from=${d(24)}&to=${d(30)}`), 200).body,
    );
    const pubSuccessor = res.moved.find((m) => m.from === pub.id)?.to;
    const draftSuccessor = res.moved.find((m) => m.from === draft.id)?.to;
    expect(mine.items.map((i) => i.occurrenceId)).toEqual([pubSuccessor]);
    expect(mine.items.map((i) => i.occurrenceId)).not.toContain(draftSuccessor);
    // The DRAFT successor template creates nothing the employee can see.
    expect(mine.items.every((i) => i.occurrenceId !== undefined)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 22: eligibility (enforcement active) and no duplicate materialization later (clock)
  // -------------------------------------------------------------------------

  it('22a: eligibility: a successor whose holder fails the destination’s BLOCKING requirement stays a draft, as previewed', async () => {
    const otherProgram = await s.program(owner, `Synthetic Elig ${s.letters()}`);
    const w = await world({ destProgram: otherProgram });
    const o = await duty(w.source, d(30));
    await publish(w.program, d(30), d(30));
    const type = (
      s.ok(
        await s.call(owner, 'post', '/organization/qualification-types', {
          name: `Synthetic move check ${s.letters()}`,
          requiresExpiry: false,
        }),
        201,
      ).body as { id: string }
    ).id;
    const req = s.ok(
      await s.call(owner, 'post', '/organization/eligibility-requirements', {
        qualificationTypeId: type,
        programId: otherProgram,
        startDate: d(-60),
        enforcement: 'BLOCKING',
      }),
      201,
    ).body as { id: string };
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
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p.eligibilityEnforcement).toBe('ACTIVE');
    expect(p.duties).toEqual([
      expect.objectContaining({
        occurrenceId: o.id,
        outcome: 'DRAFT',
        heldReasons: ['ELIGIBILITY_BLOCKING'],
      }),
    ]);
    expect(p.eligibility).toEqual([
      expect.objectContaining({
        occurrenceId: o.id,
        assignmentId: w.dest,
        requirementId: req.id,
        enforcement: 'BLOCKING',
        outcome: 'UNMET',
      }),
    ]);
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    expect(await row(res.moved[0]?.to as string)).toMatchObject({ status: 'DRAFT' });
    // The cancelled original was published (P35-11): its holder is told.
    expect(res.publicationId).not.toBeNull();
  });

  it('22b: no duplicate materialization: activating the successor later creates only never-materialized dates', async () => {
    const w = await world();
    const t = await s.template(owner, {
      assignmentId: w.source,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: d(1),
      localStartTime: '06:00',
      localEndTime: '06:30',
    });
    s.ok(
      await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
        version: t.template.version,
      }),
      200,
    );
    const mt = (await template(t.template.id)).materializedThrough?.toISOString().slice(0, 10);
    const p = await preview(owner, w.source, w.dest, d(10));
    expect(p.templates[0]?.successor).toEqual({
      startDate: addDays(mt as string, 1),
      endDate: null,
      workLocationCarried: false,
    });
    const res = moveFutureDutiesResponseSchema.parse(
      s.ok(await move(owner, w.source, bodyOf(p)), 200).body,
    );
    const successor = res.templates[0]?.to as string;
    // Forty days later the successor is activated: it materializes only after `mt`.
    clock.advance(40 * 86_400_000);
    const later = await actorWith(app, ['OWNER']);
    const activated = s.ok(
      await s.call(later, 'post', `/schedules/templates/${successor}/activate`, {
        version: (await template(successor)).version,
      }),
      200,
    ).body as { materialized: number };
    expect(activated.materialized).toBeGreaterThan(0);
    const dates = (
      await prisma.$queryRaw<{ local_date: Date; n: bigint }[]>`
        SELECT local_date, count(*) AS n FROM shift_occurrences
        WHERE person_id = ${w.person}::uuid AND status <> 'CANCELLED'
        GROUP BY local_date HAVING count(*) > 1`
    ).map((r) => r.local_date);
    expect(dates).toEqual([]);
    const fromSuccessor = await prisma.shiftOccurrence.findMany({
      where: { templateId: successor },
      select: { localDate: true },
      orderBy: { localDate: 'asc' },
    });
    expect(fromSuccessor[0]?.localDate.toISOString().slice(0, 10)).toBe(addDays(mt as string, 1));
    expect(await s.violations()).toEqual([]);
  });
});
