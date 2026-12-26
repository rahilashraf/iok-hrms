import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { UNDELIVERABLE } from './support/notifications.js';
import { connectForRaces } from './support/schedule-sql.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Batch 3.8C correction P38C-T1 (Owner authorization of 2026-11-17): a program transfer's
 * DRAFT template copy (R4.5, `applyTemplates`) starts after the source template's last
 * materialized date, so activating it can never recreate duties that the transfer moved,
 * that started, or that were cancelled. Real API, PostgreSQL 17, its own scratch database and a
 * manual clock (moved in the last two tests). Synthetic data only.
 */
describe('program transfer: template copy boundaries (P38C-T1; PostgreSQL, scratch database)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let teacher: string;
  const clock = new ManualClock(Date.now());
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  const iso = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : null);

  async function world(opts: { end?: string } = {}) {
    const from = await s.program(owner, `Synthetic From ${s.letters()}`);
    const to = await s.program(owner, `Synthetic To ${s.letters()}`);
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId: from,
        startDate: d(-30),
        ...(opts.end ? { endDate: opts.end } : {}),
      })
    ).id;
    return { from, to, person, assignment };
  }

  async function activeTemplate(assignmentId: string, body: Record<string, unknown>) {
    const t = await s.template(owner, { assignmentId, ...body });
    s.ok(
      await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
        version: t.template.version,
      }),
      200,
    );
    return prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: t.template.id } });
  }

  const patch = (
    actor: Actor,
    assignmentId: string,
    toProgram: string,
    extra: Record<string, unknown>,
    key?: string,
  ) =>
    s.call(
      actor,
      'patch',
      `/assignments/${assignmentId}`,
      { programId: toProgram, reason: 'Synthetic transfer', ...extra },
      key,
    );

  async function impactToken(actor: Actor, assignmentId: string, toProgram: string) {
    const problem = s.problem(
      await patch(actor, assignmentId, toProgram, {
        version: await assignmentVersion(app, assignmentId),
      }),
      409,
      'SCHEDULE_IMPACT',
    );
    return problem.scheduleImpact?.impactToken as string;
  }

  const resolve = async (
    actor: Actor,
    assignmentId: string,
    toProgram: string,
    opts: { token?: string; ack?: boolean; key?: string } = {},
  ) =>
    patch(
      actor,
      assignmentId,
      toProgram,
      {
        version: await assignmentVersion(app, assignmentId),
        scheduleResolution: {
          ...(opts.ack === false ? {} : { acknowledgeWarnings: [UNDELIVERABLE] }),
          impactToken: opts.token ?? (await impactToken(actor, assignmentId, toProgram)),
          transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
        },
      },
      opts.key ?? randomUUID(),
    );

  const copiesOf = (assignmentId: string, programId: string) =>
    prisma.scheduleTemplate.findMany({
      where: { assignmentId, programId, status: 'DRAFT' },
      orderBy: { startDate: 'asc' },
    });

  /** Live duties of a Person that share a date and start time with another (must be none). */
  const duplicates = async (personId: string) =>
    prisma.$queryRaw<{ local_date: Date; n: bigint }[]>`
      SELECT local_date, local_start_time, count(*) AS n FROM shift_occurrences
      WHERE person_id = ${personId}::uuid AND status <> 'CANCELLED'
      GROUP BY local_date, local_start_time HAVING count(*) > 1`;

  const lastResolution = (assignmentId: string) =>
    prisma.$queryRaw<{ counts: Record<string, number> }[]>`
      SELECT counts FROM schedule_impact_resolutions
      WHERE ${assignmentId}::uuid = ANY(assignment_ids) ORDER BY created_at DESC LIMIT 1`;

  const fingerprint = async () =>
    (
      await prisma.$queryRaw<{ f: string }[]>`
        SELECT concat_ws(':',
          (SELECT count(*) FROM shift_occurrences), (SELECT sum(version) FROM shift_occurrences),
          (SELECT count(*) FROM schedule_templates), (SELECT sum(version) FROM schedule_templates),
          (SELECT count(*) FROM schedule_template_revisions),
          (SELECT sum(version) FROM assignments),
          (SELECT count(*) FROM schedule_impact_resolutions),
          (SELECT count(*) FROM schedule_publications), (SELECT count(*) FROM notifications)) AS f`
    )[0]?.f;

  beforeAll(async () => {
    scratch = await createScratchDatabase('transfercopy');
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
    owner = await actorWith(app, ['OWNER']);
    teacher = await s.position(owner, `Teacher ${s.letters()}`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  it('1: with materialized future duties, the copy starts after the last materialized date; the duties move once', async () => {
    const w = await world();
    const source = await activeTemplate(w.assignment, {
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: d(-7),
      localStartTime: '07:00',
      localEndTime: '07:30',
      label: 'Synthetic daily',
    });
    const mt = iso(source.materializedThrough) as string;
    const materialized = await prisma.shiftOccurrence.count({
      where: { templateId: source.id, status: { not: 'CANCELLED' } },
    });
    expect(materialized).toBeGreaterThan(150);
    s.ok(await resolve(owner, w.assignment, w.to), 200);
    const ended = await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: source.id } });
    expect(ended).toMatchObject({ status: 'ENDED' });
    expect(iso(ended.endDate)).toBe(today);
    const [copy, ...more] = await copiesOf(w.assignment, w.to);
    expect(more).toEqual([]);
    expect(copy).toMatchObject({
      status: 'DRAFT',
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervalWeeks: 1,
      label: 'Synthetic daily',
      materializedThrough: null,
    });
    expect(iso(copy?.startDate)).toBe(addDays(mt, 1));
    expect(copy?.endDate).toBeNull();
    expect(copy?.anchorDate).toEqual(source.anchorDate);
    expect(copy?.localStartTime).toEqual(source.localStartTime);
    // The materialized future duties moved once, as one-off successors in the new program.
    const moved = await prisma.shiftOccurrence.findMany({
      where: { assignmentId: w.assignment, programId: w.to, status: { not: 'CANCELLED' } },
    });
    expect(moved).toHaveLength(materialized);
    expect(moved.every((o) => o.origin === 'SUCCESSION' && o.templateId === null)).toBe(true);
    expect(await prisma.shiftOccurrence.count({ where: { templateId: copy?.id } })).toBe(0);
    expect(await duplicates(w.person)).toEqual([]);
    expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
      templatesEnded: 1,
      templatesCopied: 1,
    });
    // Activating the copy now creates nothing: every date up to the horizon already exists.
    const activated = s.ok(
      await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
        version: copy?.version,
      }),
      200,
    ).body as { materialized: number };
    expect(activated.materialized).toBe(0);
    expect(await duplicates(w.person)).toEqual([]);
    expect(await s.violations()).toEqual([]);
  });

  it('2: several templates: materialized, fully materialized, and drafts are each handled; nothing legitimate is dropped', async () => {
    const w = await world();
    const daily = await activeTemplate(w.assignment, {
      weekdays: [1, 2, 3, 4, 5],
      startDate: d(-7),
      localStartTime: '08:00',
      localEndTime: '08:30',
    });
    // Ends before the horizon: every remaining date is already a duty, so no copy is made.
    const short = await activeTemplate(w.assignment, {
      weekdays: [6],
      startDate: d(-7),
      endDate: d(60),
      localStartTime: '10:00',
      localEndTime: '11:00',
    });
    // Drafts were never materialized: their copies keep their full dates.
    const draft = await s.template(owner, {
      assignmentId: w.assignment,
      weekdays: [7],
      startDate: d(30),
      endDate: d(90),
      localStartTime: '12:00',
      localEndTime: '13:00',
    });
    const later = await s.template(owner, {
      assignmentId: w.assignment,
      weekdays: [3],
      startDate: d(250),
      localStartTime: '14:00',
      localEndTime: '15:00',
    });
    s.ok(await resolve(owner, w.assignment, w.to), 200);
    const copies = await copiesOf(w.assignment, w.to);
    const byStart = copies.map((c) => [iso(c.startDate), iso(c.endDate), c.weekdays]);
    expect(byStart).toEqual(
      [
        [addDays(iso(daily.materializedThrough) as string, 1), null, [1, 2, 3, 4, 5]],
        [d(30), d(90), [7]],
        [d(250), null, [3]],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect(
      await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: short.id } }),
    ).toMatchObject({ status: 'ENDED' });
    expect(
      (await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: draft.template.id } }))
        .status,
    ).toBe('CANCELLED');
    expect(
      (await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: later.template.id } }))
        .status,
    ).toBe('CANCELLED');
    // The counts say what happened: the fully materialized template was ended, not copied.
    expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
      templatesEnded: 2,
      templatesCancelled: 2,
      templatesCopied: 3,
    });
    // The short template's Saturdays that had not started moved as duties (none dropped). A
    // transfer moves every duty that has not started at the transfer instant (the app clock),
    // including one later today, so the expected dates come from start times, not from "dates
    // after today" (that undercounted when the suite ran on a Saturday before 10:00 Toronto time).
    const notStarted = await prisma.$queryRaw<{ local_date: Date }[]>`
      SELECT local_date FROM shift_occurrences
      WHERE template_id = ${short.id}::uuid
        AND least(start_at, coalesce(published_start_at, start_at)) > ${clock.now()}::timestamptz
      ORDER BY local_date`;
    expect(notStarted.length).toBeGreaterThan(0);
    const movedSaturdays = await prisma.$queryRaw<{ local_date: Date }[]>`
      SELECT local_date FROM shift_occurrences
      WHERE assignment_id = ${w.assignment}::uuid AND program_id = ${w.to}::uuid
        AND status <> 'CANCELLED' AND local_start_time = '10:00'::time
      ORDER BY local_date`;
    expect(movedSaturdays.map((r) => iso(r.local_date))).toEqual(
      notStarted.map((r) => iso(r.local_date)),
    );
    expect(await duplicates(w.person)).toEqual([]);
    expect(await s.violations()).toEqual([]);
  });

  it('3: assignment date boundaries: the copy stays within the assignment, and none is made when nothing remains', async () => {
    // Ends within the horizon: the template is fully materialized; no copy.
    const a = await world({ end: d(120) });
    await activeTemplate(a.assignment, {
      weekdays: [2, 4],
      startDate: d(-7),
      endDate: d(120),
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    s.ok(await resolve(owner, a.assignment, a.to), 200);
    expect(await copiesOf(a.assignment, a.to)).toEqual([]);
    expect((await lastResolution(a.assignment))[0]?.counts).toMatchObject({
      templatesEnded: 1,
      templatesCopied: 0,
    });
    // Ends after the horizon: the copy covers only the never-materialized tail, to the end.
    const b = await world({ end: d(260) });
    const src = await activeTemplate(b.assignment, {
      weekdays: [2, 4],
      startDate: d(-7),
      endDate: d(260),
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    s.ok(await resolve(owner, b.assignment, b.to), 200);
    const [copy] = await copiesOf(b.assignment, b.to);
    expect(iso(copy?.startDate)).toBe(addDays(iso(src.materializedThrough) as string, 1));
    expect(iso(copy?.endDate)).toBe(d(260));
    expect(await s.violations()).toEqual([]);
  });

  it('4: rollback: a refusal after the template writes (acknowledgement missing) changes nothing', async () => {
    const w = await world();
    const source = await activeTemplate(w.assignment, {
      weekdays: [1, 3, 5],
      startDate: d(-7),
      localStartTime: '16:00',
      localEndTime: '17:00',
    });
    // Publish a moved duty's original so the resolution publishes (the holder has no account).
    const first = await prisma.shiftOccurrence.findFirstOrThrow({
      where: { templateId: source.id },
      orderBy: { localDate: 'asc' },
    });
    const date = iso(first.localDate) as string;
    const preview = s.ok(
      await s.call(
        owner,
        'get',
        `/schedules/publications/preview?programId=${w.from}&from=${date}&to=${date}`,
      ),
      200,
    ).body as { previewToken: string };
    s.ok(
      await s.call(
        owner,
        'post',
        '/schedules/publications',
        {
          programId: w.from,
          from: date,
          to: date,
          previewToken: preview.previewToken,
          acknowledgeWarnings: [UNDELIVERABLE],
        },
        randomUUID(),
      ),
      201,
    );
    const before = await fingerprint();
    s.problem(
      await resolve(owner, w.assignment, w.to, { ack: false }),
      409,
      'WARNINGS_UNACKNOWLEDGED',
    );
    expect(await fingerprint()).toBe(before);
    expect(
      await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: source.id } }),
    ).toMatchObject({ status: 'ACTIVE', version: source.version });
    expect(await copiesOf(w.assignment, w.to)).toEqual([]);
    expect(
      (await prisma.assignment.findUniqueOrThrow({ where: { id: w.assignment } })).programId,
    ).toBe(w.from);
  });

  it('4b: a transfer resolved without moving the duties (uncovered: CANCEL) keeps the approved copy dates (P32-13): nothing is dropped or duplicated', async () => {
    const w = await world();
    const source = await activeTemplate(w.assignment, {
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: d(-7),
      localStartTime: '03:00',
      localEndTime: '03:30',
    });
    // Dates after today only: the copy starts tomorrow (review N2: independent of the hour).
    const materialized = await prisma.shiftOccurrence.count({
      where: {
        templateId: source.id,
        status: { not: 'CANCELLED' },
        localDate: { gt: new Date(`${today}T00:00:00Z`) },
      },
    });
    s.ok(
      await patch(
        owner,
        w.assignment,
        w.to,
        {
          version: await assignmentVersion(app, w.assignment),
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: await impactToken(owner, w.assignment, w.to),
            uncovered: { action: 'CANCEL' },
          },
        },
        randomUUID(),
      ),
      200,
    );
    // The future duties were cancelled, not moved; the copy starts tomorrow, as approved.
    expect(
      await prisma.shiftOccurrence.count({
        where: { templateId: source.id, status: { not: 'CANCELLED' } },
      }),
    ).toBe(0);
    const [copy] = await copiesOf(w.assignment, w.to);
    expect(iso(copy?.startDate)).toBe(d(1));
    // Activating it schedules the recurrence in the new program again, once per date.
    const activated = s.ok(
      await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
        version: copy?.version,
      }),
      200,
    ).body as { materialized: number };
    expect(activated.materialized).toBe(materialized);
    expect(await duplicates(w.person)).toEqual([]);
    expect(await s.violations()).toEqual([]);
  });

  it('4c (P38C-T2 = B): transfer and uncovered on a single transfer: uncovered would resolve no duty, so the request is refused and nothing changes', async () => {
    const w = await world();
    await activeTemplate(w.assignment, {
      weekdays: [2, 4, 6],
      startDate: d(-7),
      localStartTime: '02:00',
      localEndTime: '02:30',
    });
    const before = await fingerprint();
    const res = await patch(
      owner,
      w.assignment,
      w.to,
      {
        version: await assignmentVersion(app, w.assignment),
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: await impactToken(owner, w.assignment, w.to),
          transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
          uncovered: { action: 'CANCEL' },
        },
      },
      randomUUID(),
    );
    s.problem(res, 400, 'VALIDATION_FAILED');
    expect(res.text).toMatch(/scheduleResolution\.uncovered/);
    expect(await fingerprint()).toBe(before);
    expect(await copiesOf(w.assignment, w.to)).toEqual([]);
  });

  it('5: idempotency: the same key replays the stored result and creates no second copy', async () => {
    const w = await world();
    await activeTemplate(w.assignment, {
      weekdays: [2],
      startDate: d(-7),
      localStartTime: '18:00',
      localEndTime: '19:00',
    });
    const key = randomUUID();
    const token = await impactToken(owner, w.assignment, w.to);
    const version = await assignmentVersion(app, w.assignment);
    const body = {
      version,
      scheduleResolution: {
        acknowledgeWarnings: [UNDELIVERABLE],
        impactToken: token,
        transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
      },
    };
    const one = s.ok(await patch(owner, w.assignment, w.to, body, key), 200);
    const after = await fingerprint();
    const two = s.ok(await patch(owner, w.assignment, w.to, body, key), 200);
    expect(two.headers['idempotency-replayed']).toBe('true');
    expect(two.body).toEqual(one.body);
    expect(await fingerprint()).toBe(after);
    expect(await copiesOf(w.assignment, w.to)).toHaveLength(1);
  });

  describe('6: concurrency', () => {
    async function around(
      c: pg.Client,
      send: () => Promise<request.Response>,
      change: () => Promise<unknown>,
    ) {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [
        ACCESS_CONTROL_LOCK_KEY.toString(),
      ]);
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

    it('a template changed while the transfer waits for its locks makes the impact token stale; nothing is written; a fresh transfer succeeds', async () => {
      const c = await connectForRaces(scratch.url);
      try {
        const w = await world();
        const source = await activeTemplate(w.assignment, {
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          startDate: d(-7),
          endDate: d(220),
          localStartTime: '05:00',
          localEndTime: '05:30',
        });
        const token = await impactToken(owner, w.assignment, w.to);
        const version = await assignmentVersion(app, w.assignment);
        const res = await around(
          c,
          async () =>
            patch(
              owner,
              w.assignment,
              w.to,
              {
                version,
                scheduleResolution: {
                  acknowledgeWarnings: [UNDELIVERABLE],
                  impactToken: token,
                  transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
                },
              },
              randomUUID(),
            ),
          // A concurrent schedule change commits under the shared lock (the template's label and
          // version; its materialized dates are unchanged).
          () =>
            c.query(
              `UPDATE schedule_templates SET label = 'Synthetic concurrent edit',
                 version = version + 1 WHERE id = $1`,
              [source.id],
            ),
        );
        s.problem(res, 409, 'SCHEDULE_IMPACT_CHANGED');
        expect(await copiesOf(w.assignment, w.to)).toEqual([]);
        expect(
          (await prisma.assignment.findUniqueOrThrow({ where: { id: w.assignment } })).programId,
        ).toBe(w.from);
        // With a fresh token the transfer succeeds, and the copy starts after the current mt.
        s.ok(await resolve(owner, w.assignment, w.to), 200);
        const [copy] = await copiesOf(w.assignment, w.to);
        expect(iso(copy?.startDate)).toBe(addDays(iso(source.materializedThrough) as string, 1));
        expect(copy?.label).toBe('Synthetic concurrent edit');
        expect(await duplicates(w.person)).toEqual([]);
      } finally {
        await c.end();
      }
    });

    it('a transfer racing the activation of a draft template never duplicates duties, whichever wins', async () => {
      for (let lap = 0; lap < 4; lap += 1) {
        const w = await world();
        const t = await s.template(owner, {
          assignmentId: w.assignment,
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          startDate: d(2),
          localStartTime: '04:00',
          localEndTime: '04:30',
        });
        const token = await impactToken(owner, w.assignment, w.to);
        const version = await assignmentVersion(app, w.assignment);
        const [transfer, activation] = await Promise.all([
          patch(
            owner,
            w.assignment,
            w.to,
            {
              version,
              scheduleResolution: {
                acknowledgeWarnings: [UNDELIVERABLE],
                impactToken: token,
                transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
              },
            },
            randomUUID(),
          ),
          s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
            version: t.template.version,
          }),
        ]);
        // Exactly one ordering happened; the other request was refused or saw the result.
        expect([200, 409]).toContain(transfer.status);
        expect([200, 409]).toContain(activation.status);
        if (transfer.status === 409) {
          // Activation won: transfer again with a fresh token.
          expect(activation.status).toBe(200);
          s.ok(await resolve(owner, w.assignment, w.to), 200);
          const src = await prisma.scheduleTemplate.findUniqueOrThrow({
            where: { id: t.template.id },
          });
          const [copy] = await copiesOf(w.assignment, w.to);
          // It started after today, so the transfer cancels it (and copies the remainder).
          expect(src.status).toBe('CANCELLED');
          expect(src.materializedThrough).not.toBeNull();
          expect((iso(copy?.startDate) as string) > (iso(src.materializedThrough) ?? '')).toBe(
            true,
          );
        } else {
          // Transfer won: the draft was cancelled and copied; the activation was refused.
          expect(activation.status).toBe(409);
          const [copy] = await copiesOf(w.assignment, w.to);
          expect(iso(copy?.startDate)).toBe(d(2));
        }
        expect(await duplicates(w.person)).toEqual([]);
        expect(await s.violations()).toEqual([]);
      }
    });
  });

  it('7 (clock advanced): DST and exceptions: copies activated later create only never-materialized dates, at the same wall times', async () => {
    const w = await world();
    const daily = await activeTemplate(w.assignment, {
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: d(-7),
      localStartTime: '06:00',
      localEndTime: '06:30',
    });
    const sunday = await activeTemplate(w.assignment, {
      weekdays: [7],
      startDate: d(-7),
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    // An exception: one materialized date is cancelled before the transfer.
    const excepted = await prisma.shiftOccurrence.findFirstOrThrow({
      where: { templateId: daily.id },
      orderBy: { localDate: 'desc' },
    });
    s.ok(
      await s.call(owner, 'post', `/schedules/occurrences/${excepted.id}/cancel`, {
        reasonCategory: 'SCHEDULE_CHANGE',
        version: excepted.version,
        reason: 'Synthetic exception',
      }),
      200,
    );
    const mt = iso(daily.materializedThrough) as string;
    expect(iso(sunday.materializedThrough)).toBe(mt);
    s.ok(await resolve(owner, w.assignment, w.to), 200);
    const copies = await copiesOf(w.assignment, w.to);
    expect(copies).toHaveLength(2);
    expect(copies.every((c) => iso(c.startDate) === addDays(mt, 1))).toBe(true);
    // The next DST transition after the copies start (the local-noon offset changes).
    const offset = (date: string) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        timeZoneName: 'shortOffset',
      })
        .formatToParts(new Date(`${date}T17:00:00Z`))
        .find((x) => x.type === 'timeZoneName')?.value;
    let n = 1;
    while (offset(addDays(mt, n)) === offset(addDays(mt, n - 1))) n += 1;
    const transition = addDays(mt, n);
    // Move the clock so the activation window contains the transition.
    const target = addDays(transition, -30);
    const advance = Math.max(
      1,
      Math.round(
        (Date.parse(`${target}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000,
      ),
    );
    clock.advance(advance * 86_400_000);
    const later = await actorWith(app, ['OWNER']);
    for (const copy of copies) {
      s.ok(
        await s.call(later, 'post', `/schedules/templates/${copy.id}/activate`, {
          version: copy.version,
        }),
        200,
      );
    }
    const created = await prisma.shiftOccurrence.findMany({
      where: { templateId: { in: copies.map((c) => c.id) } },
      orderBy: { localDate: 'asc' },
    });
    expect(created.length).toBeGreaterThan(0);
    // Only never-materialized dates; the cancelled exception is not recreated.
    expect(created.every((o) => (iso(o.localDate) as string) > mt)).toBe(true);
    expect(created.some((o) => iso(o.localDate) === iso(excepted.localDate))).toBe(false);
    expect(await duplicates(w.person)).toEqual([]);
    // Wall times are kept on both sides of the transition; the instants differ by the offset.
    const sundays = created.filter((o) => o.localStartTime.toISOString().slice(11, 16) === '09:00');
    const before = sundays.filter((o) => (iso(o.localDate) as string) < transition);
    const after = sundays.filter((o) => (iso(o.localDate) as string) >= transition);
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    expect(before.at(-1)?.startAt.getUTCHours()).not.toBe(after[0]?.startAt.getUTCHours());
    expect(await s.violations()).toEqual([]);
  });

  it('8 (clock set to a known hour): a duty later the same day that has not started moves with the transfer; one that already ran that day stays', async () => {
    // Deterministic on any day and at any hour. The app clock is set to 12:00 Toronto time on
    // the previous local date, between a duty that ran at 11:00 and one that starts at 13:00
    // that day. The instant is in the real past on purpose: the database guard falls back to
    // its own time when the app clock is ahead of it (assignment_transition_cut), and duties left
    // in the old program must really have started by then.
    const offset = (date: string) => {
      const name = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        timeZoneName: 'shortOffset',
      })
        .formatToParts(new Date(`${date}T12:00:00Z`))
        .find((x) => x.type === 'timeZoneName')?.value;
      const m = /^GMT([+-]\d+)$/.exec(name ?? '');
      if (!m) throw new Error(`unexpected Toronto offset ${name}`);
      return Number(m[1]);
    };
    const target = addDays(
      new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date()),
      -1,
    );
    // Earlier tests moved the clock forward; ManualClock.advance also accepts a negative step.
    const setTo = (hhmm: string) =>
      clock.advance(
        Date.parse(`${target}T${hhmm}:00Z`) - offset(target) * 3_600_000 - clock.nowMs(),
      );
    const torontoTime = () =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(clock.now());
    // 10:00: both of the day's duties are still in the future when the templates are activated.
    setTo('10:00');
    expect(torontoTime()).toBe('10:00');
    // Sessions created at another clock time are not reused.
    owner = await actorWith(app, ['OWNER']);
    const weekday = new Date(`${target}T12:00:00Z`).getUTCDay() || 7;
    const w = await world();
    const ran = await activeTemplate(w.assignment, {
      weekdays: [weekday],
      startDate: addDays(target, -7),
      localStartTime: '11:00',
      localEndTime: '11:30',
    });
    const later = await activeTemplate(w.assignment, {
      weekdays: [weekday],
      startDate: addDays(target, -7),
      localStartTime: '13:00',
      localEndTime: '14:00',
    });
    // 12:00: the 11:00 duty has run; the 13:00 duty has not started.
    setTo('12:00');
    expect(torontoTime()).toBe('12:00');
    owner = await actorWith(app, ['OWNER']);
    const onTarget = (templateId: string) =>
      prisma.$queryRaw<{ id: string; program_id: string; status: string }[]>`
        SELECT id, program_id, status::text AS status FROM shift_occurrences
        WHERE template_id = ${templateId}::uuid AND local_date = ${target}::date`;
    const [ranBefore] = await onTarget(ran.id);
    expect(ranBefore?.program_id).toBe(w.from);
    expect(await onTarget(later.id)).toHaveLength(1);
    s.ok(await resolve(owner, w.assignment, w.to), 200);
    const liveOnTarget = (start: string, programId: string) =>
      prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM shift_occurrences
        WHERE assignment_id = ${w.assignment}::uuid AND program_id = ${programId}::uuid
          AND local_date = ${target}::date AND local_start_time = ${start}::time
          AND status <> 'CANCELLED'`;
    // The 13:00 duty that day had not started: it is now a live duty in the new program, once.
    expect(Number((await liveOnTarget('13:00', w.to))[0]?.n)).toBe(1);
    expect(Number((await liveOnTarget('13:00', w.from))[0]?.n)).toBe(0);
    // The 11:00 duty already ran: it is not moved and keeps its program and status.
    expect(Number((await liveOnTarget('11:00', w.to))[0]?.n)).toBe(0);
    expect((await onTarget(ran.id)).find((r) => r.id === ranBefore?.id)).toEqual(ranBefore);
    expect(await duplicates(w.person)).toEqual([]);
    expect(await s.violations()).toEqual([]);
  });
});
