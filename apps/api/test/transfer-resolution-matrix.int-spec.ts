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
import { customRole, scopedActor } from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Batch 3.8D, P38C-T5: the transfer-resolution regression matrix (Owner authorization of
 * 2026-11-17). Real API, PostgreSQL 17, its own scratch database, synthetic data only.
 *
 * P38C-T2 (which resolution applies to duties affected ONLY by the transfer when a request
 * carries both `transfer` and `uncovered`) was decided by the Owner on 2026-11-17: Option B.
 * Labels:
 *
 * - **[neutral]**: valid under either option. These shapes send only one of the two fields, or
 *   have no transfer-only duties, so the options did not differ. Unchanged by the decision.
 * - **[P38C-T2 = B]**: the approved behaviour. A4, A4b, B3 and C5 were rewritten from the
 *   pre-decision "T2-dependent" tests, which pinned the superseded behaviour (`uncovered` won
 *   for every duty).
 *
 * The coverage, slot, eligibility, notification and authorization cases of Option B are in
 * `transfer-resolution-option-b.int-spec.ts`.
 */
describe('transfer resolution matrix (P38C-T5; PostgreSQL, scratch database)', () => {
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
  const after = (date: string) => ({ gt: new Date(`${date}T00:00:00Z`) });

  async function world(opts: { start?: string; end?: string } = {}) {
    const from = await s.program(owner, `Synthetic From ${s.letters()}`);
    const to = await s.program(owner, `Synthetic To ${s.letters()}`);
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = (
      await s.assignment(owner, e.id, {
        positionId: teacher,
        programId: from,
        startDate: opts.start ?? d(-30),
        ...(opts.end ? { endDate: opts.end } : {}),
      })
    ).id;
    return { from, to, person, engagement: e.id, assignment };
  }

  /** Another Person's ACTIVE assignment in `programId` (a REASSIGN target). */
  async function colleague(programId: string) {
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = (
      await s.assignment(owner, e.id, { positionId: teacher, programId, startDate: d(-30) })
    ).id;
    return { person, assignment };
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

  /** `PATCH /assignments/:id` with a program transfer and any other corrected fields. */
  const patch = (actor: Actor, assignmentId: string, body: Record<string, unknown>, key?: string) =>
    s.call(
      actor,
      'patch',
      `/assignments/${assignmentId}`,
      { reason: 'Synthetic transfer', ...body },
      key,
    );

  /** The impact token from the `409 SCHEDULE_IMPACT` refusal of exactly this change. */
  async function impactToken(actor: Actor, assignmentId: string, change: Record<string, unknown>) {
    const problem = s.problem(
      await patch(actor, assignmentId, {
        ...change,
        version: await assignmentVersion(app, assignmentId),
      }),
      409,
      'SCHEDULE_IMPACT',
    );
    return problem.scheduleImpact?.impactToken as string;
  }

  /** The change with a resolution (fresh token unless given; the undeliverable ack by default). */
  async function resolve(
    actor: Actor,
    assignmentId: string,
    change: Record<string, unknown>,
    resolution: Record<string, unknown>,
    opts: { token?: string; key?: string; version?: number } = {},
  ) {
    return patch(
      actor,
      assignmentId,
      {
        ...change,
        version: opts.version ?? (await assignmentVersion(app, assignmentId)),
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: opts.token ?? (await impactToken(actor, assignmentId, change)),
          ...resolution,
        },
      },
      opts.key ?? randomUUID(),
    );
  }

  const MOVE = { transfer: { action: 'MOVE_WITH_ASSIGNMENT' } };
  const CANCEL = { uncovered: { action: 'CANCEL' } };
  const reassign = (toAssignmentId: string) => ({
    uncovered: { action: 'REASSIGN', toAssignmentId },
  });

  const copiesOf = (assignmentId: string, programId: string) =>
    prisma.scheduleTemplate.findMany({
      where: { assignmentId, programId, status: 'DRAFT' },
      orderBy: { startDate: 'asc' },
    });

  const live = (where: Record<string, unknown>) =>
    prisma.shiftOccurrence.findMany({
      where: { ...where, status: { not: 'CANCELLED' } },
      orderBy: { localDate: 'asc' },
    });

  /** Live duties of a Person that share a date and start time with another (must be none). */
  const duplicates = async (personId: string) =>
    prisma.$queryRaw<{ local_date: Date; n: bigint }[]>`
      SELECT local_date, local_start_time, count(*) AS n FROM shift_occurrences
      WHERE person_id = ${personId}::uuid AND status <> 'CANCELLED'
      GROUP BY local_date, local_start_time HAVING count(*) > 1`;

  const lastResolution = (assignmentId: string) =>
    prisma.$queryRaw<
      {
        counts: Record<string, number>;
        resolution: Record<string, unknown>;
        correlation_id: string;
      }[]
    >`
      SELECT counts, resolution, correlation_id FROM schedule_impact_resolutions
      WHERE ${assignmentId}::uuid = ANY(assignment_ids) ORDER BY created_at DESC LIMIT 1`;

  const fingerprint = async () =>
    (
      await prisma.$queryRaw<{ f: string }[]>`
        SELECT concat_ws(':',
          (SELECT count(*) FROM shift_occurrences), (SELECT sum(version) FROM shift_occurrences),
          (SELECT count(*) FROM shift_occurrence_revisions),
          (SELECT count(*) FROM schedule_templates), (SELECT sum(version) FROM schedule_templates),
          (SELECT count(*) FROM schedule_template_revisions),
          (SELECT sum(version) FROM assignments),
          (SELECT count(*) FROM schedule_impact_resolutions),
          (SELECT count(*) FROM schedule_publications), (SELECT count(*) FROM notifications),
          (SELECT count(*) FROM idempotency_keys)) AS f`
    )[0]?.f;

  async function publishDate(programId: string, date: string) {
    const preview = s.ok(
      await s.call(
        owner,
        'get',
        `/schedules/publications/preview?programId=${programId}&from=${date}&to=${date}`,
      ),
      200,
    ).body as { previewToken: string };
    s.ok(
      await s.call(
        owner,
        'post',
        '/schedules/publications',
        {
          programId,
          from: date,
          to: date,
          previewToken: preview.previewToken,
          acknowledgeWarnings: [UNDELIVERABLE],
        },
        randomUUID(),
      ),
      201,
    );
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('transferres');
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

  // -------------------------------------------------------------------------------------------
  // A. uncovered: REASSIGN on a transfer
  // -------------------------------------------------------------------------------------------
  describe('A: uncovered REASSIGN on a transfer', () => {
    it('A1 [neutral]: REASSIGN alone hands every future duty to the target in the old program; the copy keeps its approved dates; activation duplicates nothing', async () => {
      const w = await world();
      const target = await colleague(w.from);
      const source = await activeTemplate(w.assignment, {
        weekdays: [1, 3, 5],
        startDate: d(-7),
        localStartTime: '07:00',
        localEndTime: '08:00',
      });
      const future = await live({ templateId: source.id, localDate: after(today) });
      expect(future.length).toBeGreaterThan(50);
      s.ok(
        await resolve(owner, w.assignment, { programId: w.to }, reassign(target.assignment)),
        200,
      );
      // [neutral] The originals are cancelled (never deleted) and each has one successor on the
      // target, in the OLD program (a reassigned duty stays in its program, R4.3).
      for (const o of future) {
        expect(
          (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } })).status,
        ).toBe('CANCELLED');
      }
      const successors = await live({ succeedsOccurrenceId: { in: future.map((o) => o.id) } });
      expect(successors).toHaveLength(future.length);
      expect(
        successors.every(
          (o) =>
            o.assignmentId === target.assignment &&
            o.programId === w.from &&
            o.origin === 'SUCCESSION' &&
            o.templateId === null,
        ),
      ).toBe(true);
      // [neutral] Nothing moved into the new program.
      expect(await live({ assignmentId: w.assignment, programId: w.to })).toEqual([]);
      // [neutral] The template is ended at today and copied as a draft from tomorrow (P32-13:
      // not shifted, because no duty was moved).
      expect(
        await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: source.id } }),
      ).toMatchObject({ status: 'ENDED' });
      const [copy, ...more] = await copiesOf(w.assignment, w.to);
      expect(more).toEqual([]);
      expect(iso(copy?.startDate)).toBe(d(1));
      expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
        templatesEnded: 1,
        templatesCopied: 1,
      });
      // [neutral] Activating the copy schedules the transferred person in the new program on
      // the same dates, once each; the target keeps the old program's duties. No Person has a
      // duplicate (they are different people in different programs).
      const activated = s.ok(
        await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
          version: copy?.version,
        }),
        200,
      ).body as { materialized: number };
      expect(activated.materialized).toBe(future.length);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await duplicates(target.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('A2 [neutral]: a REASSIGN target in the new program, or the transferred assignment itself is refused; nothing changes', async () => {
      const w = await world();
      await activeTemplate(w.assignment, {
        weekdays: [2],
        startDate: d(-7),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const inNew = await colleague(w.to);
      const before = await fingerprint();
      for (const target of [inNew.assignment, w.assignment]) {
        const res = await resolve(owner, w.assignment, { programId: w.to }, reassign(target));
        s.problem(res, 400, 'VALIDATION_FAILED');
        expect(res.text).toMatch(/scheduleResolution\.uncovered\.toAssignmentId/);
      }
      expect(await fingerprint()).toBe(before);
      expect(
        (await prisma.assignment.findUniqueOrThrow({ where: { id: w.assignment } })).programId,
      ).toBe(w.from);
    });

    it('A3 [neutral]: a REASSIGN target with an overlapping duty is refused as a whole (409); nothing changes', async () => {
      const w = await world();
      const target = await colleague(w.from);
      const source = await activeTemplate(w.assignment, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(-7),
        endDate: d(20),
        localStartTime: '11:00',
        localEndTime: '12:00',
      });
      // The target already works at that time on one of the dates.
      await s.duty(owner, {
        assignmentId: target.assignment,
        localDate: d(15),
        localStartTime: '11:30',
        localEndTime: '12:30',
      });
      const before = await fingerprint();
      const res = await resolve(
        owner,
        w.assignment,
        { programId: w.to },
        reassign(target.assignment),
      );
      expect(res.status).toBe(409);
      expect(await fingerprint()).toBe(before);
      expect(
        await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: source.id } }),
      ).toMatchObject({ status: 'ACTIVE', version: source.version });
      expect(await copiesOf(w.assignment, w.to)).toEqual([]);
    });

    it('A4 [P38C-T2 = B]: a single transfer with both transfer and uncovered: uncovered would resolve no duty, so it is refused (never silently ignored); nothing changes', async () => {
      const w = await world();
      const target = await colleague(w.from);
      await activeTemplate(w.assignment, {
        weekdays: [2, 4],
        startDate: d(-7),
        localStartTime: '13:00',
        localEndTime: '14:00',
      });
      const before = await fingerprint();
      const res = await resolve(
        owner,
        w.assignment,
        { programId: w.to },
        { ...MOVE, ...reassign(target.assignment) },
      );
      s.problem(res, 400, 'VALIDATION_FAILED');
      expect(res.text).toMatch(/scheduleResolution\.uncovered/);
      expect(res.text).toMatch(/not used/);
      expect(await fingerprint()).toBe(before);
      // [neutral] The same transfer with MOVE alone succeeds and moves every duty once.
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE), 200);
      expect(await live({ assignmentId: target.assignment })).toEqual([]);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('A4b [P38C-T2 = B]: transfer and END with MOVE and uncovered REASSIGN: duties up to the end move; those after it go to the target in the old program; nothing is duplicated', async () => {
      const w = await world();
      const target = await colleague(w.from);
      const source = await activeTemplate(w.assignment, {
        weekdays: [2, 4],
        startDate: d(-7),
        localStartTime: '13:00',
        localEndTime: '14:00',
      });
      const future = await live({ templateId: source.id, localDate: after(today) });
      const within = future.filter((o) => (iso(o.localDate) as string) <= d(60));
      const outside = future.filter((o) => (iso(o.localDate) as string) > d(60));
      expect(within.length).toBeGreaterThan(5);
      expect(outside.length).toBeGreaterThan(5);
      s.ok(
        await resolve(
          owner,
          w.assignment,
          { programId: w.to, endDate: d(60) },
          { ...MOVE, ...reassign(target.assignment) },
        ),
        200,
      );
      const moved = await live({ succeedsOccurrenceId: { in: within.map((o) => o.id) } });
      expect(moved).toHaveLength(within.length);
      expect(moved.every((o) => o.assignmentId === w.assignment && o.programId === w.to)).toBe(
        true,
      );
      const reassigned = await live({ succeedsOccurrenceId: { in: outside.map((o) => o.id) } });
      expect(reassigned).toHaveLength(outside.length);
      expect(
        reassigned.every((o) => o.assignmentId === target.assignment && o.programId === w.from),
      ).toBe(true);
      // The moved duties reach the end: the copy has nothing left (demoted to END).
      expect(await copiesOf(w.assignment, w.to)).toEqual([]);
      expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
        templatesEnded: 1,
        templatesCopied: 0,
      });
      // Cancellation categories: a program change for the moved duties, the end for the rest.
      const categories = await prisma.$queryRaw<{ c: string; n: bigint }[]>`
        SELECT r.cancellation_category::text AS c, count(*) AS n
        FROM shift_occurrence_revisions r
        WHERE r.occurrence_id = ANY(${future.map((o) => o.id)}::uuid[])
          AND r.cancellation_category IS NOT NULL
        GROUP BY 1 ORDER BY 1`;
      expect(categories).toEqual([
        { c: 'ASSIGNMENT_ENDED', n: BigInt(outside.length) },
        { c: 'PROGRAM_CHANGE', n: BigInt(within.length) },
      ]);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await duplicates(target.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // B. A transfer combined with a later start (one PATCH: programId and startDate)
  // -------------------------------------------------------------------------------------------
  describe('B: transfer with START_LATER', () => {
    const setup = async () => {
      const w = await world({ start: d(1) });
      const source = await activeTemplate(w.assignment, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(1),
        localStartTime: '15:00',
        localEndTime: '15:30',
      });
      // One duty before the new start is published (history must survive).
      const first = (await live({ templateId: source.id }))[0];
      await publishDate(w.from, iso(first?.localDate) as string);
      return { ...w, source, change: { programId: w.to, startDate: d(10) } };
    };

    it('B1 [neutral]: MOVE alone cannot resolve duties before the new start (they leave the assignment): uncovered is required; nothing changes', async () => {
      const w = await setup();
      const before = await fingerprint();
      const res = await resolve(owner, w.assignment, w.change, MOVE);
      s.problem(res, 400, 'VALIDATION_FAILED');
      expect(res.text).toMatch(/scheduleResolution\.uncovered/);
      expect(await fingerprint()).toBe(before);
    });

    it('B2 [neutral]: uncovered CANCEL alone: every duty is cancelled; the copy starts at the new start; history and the published revision are kept; activation creates each later date once', async () => {
      const w = await setup();
      const all = await live({ templateId: w.source.id });
      const published = all.filter((o) => o.publishedRevision !== null);
      expect(published).toHaveLength(1);
      const revisionsBefore = await prisma.shiftOccurrenceRevision.findMany({
        where: { occurrenceId: published[0]?.id },
        orderBy: { revision: 'asc' },
      });
      s.ok(await resolve(owner, w.assignment, w.change, CANCEL), 200);
      const a = await prisma.assignment.findUniqueOrThrow({ where: { id: w.assignment } });
      expect(a.programId).toBe(w.to);
      expect(iso(a.startDate)).toBe(d(10));
      expect(await live({ templateId: w.source.id })).toEqual([]);
      // Published history is unchanged: earlier revisions intact, one published cancellation.
      const revisionsAfter = await prisma.shiftOccurrenceRevision.findMany({
        where: { occurrenceId: published[0]?.id },
        orderBy: { revision: 'asc' },
      });
      expect(revisionsAfter.slice(0, revisionsBefore.length)).toEqual(revisionsBefore);
      const cancelled = await prisma.shiftOccurrence.findUniqueOrThrow({
        where: { id: published[0]?.id },
      });
      expect(cancelled).toMatchObject({
        status: 'CANCELLED',
        publishedRevision: cancelled.revision,
        publishedLive: false,
      });
      // The source started after today: cancelled, and copied from the new start (never earlier).
      expect(
        await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: w.source.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      const [copy, ...more] = await copiesOf(w.assignment, w.to);
      expect(more).toEqual([]);
      expect(iso(copy?.startDate)).toBe(d(10));
      const activated = s.ok(
        await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
          version: copy?.version,
        }),
        200,
      ).body as { materialized: number };
      expect(activated.materialized).toBe(
        all.filter((o) => (iso(o.localDate) as string) >= d(10)).length,
      );
      const created = await live({ templateId: copy?.id });
      expect(created.every((o) => (iso(o.localDate) as string) >= d(10))).toBe(true);
      expect(created.every((o) => o.programId === w.to && o.publishedRevision === null)).toBe(true);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('B3 [P38C-T2 = B]: MOVE and uncovered CANCEL together: duties before the new start are cancelled; those on or after it move once; the copy starts after the last materialized date', async () => {
      const w = await setup();
      const all = await live({ templateId: w.source.id });
      const kept = all.filter((o) => (iso(o.localDate) as string) >= d(10));
      const dropped = all.filter((o) => (iso(o.localDate) as string) < d(10));
      expect(kept.length).toBeGreaterThan(100);
      s.ok(await resolve(owner, w.assignment, w.change, { ...MOVE, ...CANCEL }), 200);
      // [neutral] Every original is cancelled.
      expect(await live({ templateId: w.source.id })).toEqual([]);
      // Duties on or after the new start moved to the new program, once each.
      const moved = await live({ assignmentId: w.assignment });
      expect(moved.map((o) => iso(o.localDate))).toEqual(kept.map((o) => iso(o.localDate)));
      expect(moved.every((o) => o.programId === w.to && o.origin === 'SUCCESSION')).toBe(true);
      expect(await live({ succeedsOccurrenceId: { in: dropped.map((o) => o.id) } })).toEqual([]);
      const [copy] = await copiesOf(w.assignment, w.to);
      expect(iso(copy?.startDate)).toBe(addDays(iso(w.source.materializedThrough) as string, 1));
      // Activating the copy creates nothing that already exists.
      expect(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
            version: copy?.version,
          }),
          200,
        ).body,
      ).toMatchObject({ materialized: 0 });
      // [neutral] Never before the new start; no duplicates.
      expect((iso(copy?.startDate) as string) >= d(10)).toBe(true);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // C. A transfer combined with an end date (one PATCH: programId and endDate)
  // -------------------------------------------------------------------------------------------
  describe('C: transfer with END', () => {
    const setup = async (label: string) => {
      const w = await world();
      const source = await activeTemplate(w.assignment, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(-7),
        localStartTime: '16:00',
        localEndTime: '16:30',
        label,
      });
      return { ...w, source, mt: iso(source.materializedThrough) as string };
    };

    it('C1 [neutral]: END after the last materialized date: every future duty is transfer-only; MOVE alone moves them once, and the copy covers only the never-materialized tail', async () => {
      const w = await setup('Synthetic C1');
      const end = addDays(w.mt, 40);
      const future = await live({ templateId: w.source.id, localDate: after(today) });
      s.ok(await resolve(owner, w.assignment, { programId: w.to, endDate: end }, MOVE), 200);
      const moved = await live({ assignmentId: w.assignment, programId: w.to });
      expect(moved.filter((o) => (iso(o.localDate) as string) > today)).toHaveLength(future.length);
      const [copy, ...more] = await copiesOf(w.assignment, w.to);
      expect(more).toEqual([]);
      expect(iso(copy?.startDate)).toBe(addDays(w.mt, 1));
      expect(iso(copy?.endDate)).toBe(end);
      expect(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
            version: copy?.version,
          }),
          200,
        ).body,
      ).toMatchObject({ materialized: 0 });
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('C2 [neutral]: END equal to the last materialized date: the duties move; nothing is left to copy (END, not END_AND_COPY)', async () => {
      const w = await setup('Synthetic C2');
      s.ok(await resolve(owner, w.assignment, { programId: w.to, endDate: w.mt }, MOVE), 200);
      expect(await copiesOf(w.assignment, w.to)).toEqual([]);
      expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
        templatesEnded: 1,
        templatesCopied: 0,
      });
      const moved = await live({ assignmentId: w.assignment, programId: w.to });
      expect(moved.length).toBeGreaterThan(100);
      expect(moved.every((o) => (iso(o.localDate) as string) <= w.mt)).toBe(true);
      expect(await duplicates(w.person)).toEqual([]);
    });

    it('C3 [neutral]: END before the last materialized date: MOVE alone is refused (the duties after the end need uncovered); nothing changes', async () => {
      const w = await setup('Synthetic C3');
      const before = await fingerprint();
      const res = await resolve(owner, w.assignment, { programId: w.to, endDate: d(60) }, MOVE);
      s.problem(res, 400, 'VALIDATION_FAILED');
      expect(res.text).toMatch(/scheduleResolution\.uncovered/);
      expect(await fingerprint()).toBe(before);
    });

    it('C4 [neutral]: END before the last materialized date with uncovered CANCEL alone: every future duty is cancelled; the copy runs from tomorrow to the end and recreates each date once', async () => {
      const w = await setup('Synthetic C4');
      const future = await live({ templateId: w.source.id, localDate: after(today) });
      const within = future.filter((o) => (iso(o.localDate) as string) <= d(60));
      s.ok(await resolve(owner, w.assignment, { programId: w.to, endDate: d(60) }, CANCEL), 200);
      expect(await live({ templateId: w.source.id, localDate: after(today) })).toEqual([]);
      const [copy] = await copiesOf(w.assignment, w.to);
      expect([iso(copy?.startDate), iso(copy?.endDate)]).toEqual([d(1), d(60)]);
      const activated = s.ok(
        await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
          version: copy?.version,
        }),
        200,
      ).body as { materialized: number };
      expect(activated.materialized).toBe(within.length);
      expect(await live({ assignmentId: w.assignment, localDate: after(d(60)) })).toEqual([]);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('C5 [P38C-T2 = B]: END before the last materialized date with MOVE and uncovered CANCEL: duties up to the end move once; those after it are cancelled; no copy is left', async () => {
      const w = await setup('Synthetic C5');
      const future = await live({ templateId: w.source.id, localDate: after(today) });
      const within = future.filter((o) => (iso(o.localDate) as string) <= d(60));
      s.ok(
        await resolve(
          owner,
          w.assignment,
          { programId: w.to, endDate: d(60) },
          {
            ...MOVE,
            ...CANCEL,
          },
        ),
        200,
      );
      // [neutral] Nothing after the end remains.
      expect(await live({ assignmentId: w.assignment, localDate: after(d(60)) })).toEqual([]);
      const moved = await live({ assignmentId: w.assignment, localDate: after(today) });
      expect(moved.map((o) => iso(o.localDate))).toEqual(within.map((o) => iso(o.localDate)));
      expect(moved.every((o) => o.programId === w.to)).toBe(true);
      expect(await copiesOf(w.assignment, w.to)).toEqual([]);
      expect(await duplicates(w.person)).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('C6 [neutral]: templates with no remaining occurrence, or with dates outside the new assignment dates, end or are cancelled without a copy', async () => {
      const w = await world();
      // Fully in the past by tomorrow: ends with nothing to copy.
      const past = await activeTemplate(w.assignment, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(-7),
        endDate: d(0),
        localStartTime: '17:00',
        localEndTime: '17:30',
      });
      // A draft entirely after the new end date.
      const outside = await s.template(owner, {
        assignmentId: w.assignment,
        weekdays: [3],
        startDate: d(100),
        localStartTime: '18:00',
        localEndTime: '19:00',
      });
      s.ok(await resolve(owner, w.assignment, { programId: w.to, endDate: d(90) }, CANCEL), 200);
      expect(await copiesOf(w.assignment, w.to)).toEqual([]);
      expect(
        (await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: outside.template.id } }))
          .status,
      ).toBe('CANCELLED');
      expect(
        (await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: past.id } })).status,
      ).toBe('ENDED');
      expect((await lastResolution(w.assignment))[0]?.counts).toMatchObject({
        templatesCopied: 0,
      });
      expect(await s.violations()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // D. Preview and token integrity (unchanged by 3.8C; must stay unchanged)
  // -------------------------------------------------------------------------------------------
  describe('D: preview and token integrity', () => {
    it('D1 [neutral]: the preview is read-only, counts every unstarted duty and template, and its token is the refusal token', async () => {
      const w = await world();
      const source = await activeTemplate(w.assignment, {
        weekdays: [1, 4],
        startDate: d(-7),
        localStartTime: '19:00',
        localEndTime: '20:00',
      });
      const unstarted = await prisma.shiftOccurrence.count({
        where: {
          templateId: source.id,
          status: { not: 'CANCELLED' },
          startAt: { gt: new Date(clock.now()) },
        },
      });
      const before = await fingerprint();
      const read = async () =>
        s.ok(
          await s.call(
            owner,
            'get',
            `/assignments/${w.assignment}/schedule-impact?change=TRANSFER&toProgramId=${w.to}`,
          ),
          200,
        ).body as { counts: Record<string, number>; impactToken: string; detailed: boolean };
      const one = await read();
      const two = await read();
      expect(await fingerprint()).toBe(before);
      expect(one).toEqual(two);
      expect(one.detailed).toBe(true);
      expect(one.counts).toMatchObject({ uncovered: unstarted, templates: 1, slotDuties: 0 });
      expect(one.impactToken).toBe(await impactToken(owner, w.assignment, { programId: w.to }));
    });

    it('D2 [neutral]: the token is bound to the change: another destination or an added end date is SCHEDULE_IMPACT_CHANGED; nothing changes', async () => {
      const w = await world();
      const other = await s.program(owner, `Synthetic Other ${s.letters()}`);
      await activeTemplate(w.assignment, {
        weekdays: [5],
        startDate: d(-7),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const token = await impactToken(owner, w.assignment, { programId: w.to });
      const before = await fingerprint();
      s.problem(
        await resolve(owner, w.assignment, { programId: other }, MOVE, { token }),
        409,
        'SCHEDULE_IMPACT_CHANGED',
      );
      s.problem(
        await resolve(owner, w.assignment, { programId: w.to, endDate: d(300) }, MOVE, { token }),
        409,
        'SCHEDULE_IMPACT_CHANGED',
      );
      expect(await fingerprint()).toBe(before);
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE, { token }), 200);
    });

    it('D3 [neutral]: a mismatched assignment version is refused before anything is written', async () => {
      const w = await world();
      await activeTemplate(w.assignment, {
        weekdays: [6],
        startDate: d(-7),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const version = await assignmentVersion(app, w.assignment);
      const before = await fingerprint();
      const res = await resolve(owner, w.assignment, { programId: w.to }, MOVE, {
        version: version + 1,
      });
      s.problem(res, 409, 'CONFLICT');
      expect(await fingerprint()).toBe(before);
    });

    it('D4 [neutral]: a duty added after the preview makes the token stale (with a fresh one); nothing changes; the fresh token succeeds', async () => {
      const w = await world();
      await activeTemplate(w.assignment, {
        weekdays: [7],
        startDate: d(-7),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const token = await impactToken(owner, w.assignment, { programId: w.to });
      await s.duty(owner, {
        assignmentId: w.assignment,
        localDate: d(3),
        localStartTime: '21:00',
        localEndTime: '22:00',
      });
      const before = await fingerprint();
      const stale = s.problem(
        await resolve(owner, w.assignment, { programId: w.to }, MOVE, { token }),
        409,
        'SCHEDULE_IMPACT_CHANGED',
      );
      const fresh = stale.scheduleImpact?.impactToken as string;
      expect(fresh).toBeTruthy();
      expect(fresh).not.toBe(token);
      expect(await fingerprint()).toBe(before);
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE, { token: fresh }), 200);
    });

    it('D5 [neutral]: a duty edited while the transfer waits for its lock (deterministic barrier) makes the token stale; nothing is written', async () => {
      const c: pg.Client = await connectForRaces(scratch.url);
      try {
        const w = await world();
        const source = await activeTemplate(w.assignment, {
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          startDate: d(-7),
          endDate: d(30),
          localStartTime: '05:00',
          localEndTime: '05:30',
        });
        const victim = (await live({ templateId: source.id, localDate: after(d(5)) }))[0];
        const token = await impactToken(owner, w.assignment, { programId: w.to });
        const version = await assignmentVersion(app, w.assignment);
        await c.query('BEGIN');
        await c.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [
          ACCESS_CONTROL_LOCK_KEY.toString(),
        ]);
        const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        const pending: Promise<request.Response> = resolve(
          owner,
          w.assignment,
          { programId: w.to },
          MOVE,
          { token, version },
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
        await c.query(
          // A concurrent change of the duty's version (its revision snapshot is unchanged).
          `UPDATE shift_occurrences SET version = version + 1 WHERE id = $1`,
          [victim?.id],
        );
        await c.query('COMMIT');
        s.problem(await pending, 409, 'SCHEDULE_IMPACT_CHANGED');
        expect(await live({ assignmentId: w.assignment, programId: w.to })).toEqual([]);
        expect(await copiesOf(w.assignment, w.to)).toEqual([]);
        expect(
          (await prisma.assignment.findUniqueOrThrow({ where: { id: w.assignment } })).programId,
        ).toBe(w.from);
      } finally {
        await c.end();
      }
    });

    it('D6 [neutral]: idempotency: the same key replays the stored result; the same key with another body is refused; nothing more is written', async () => {
      const w = await world();
      await activeTemplate(w.assignment, {
        weekdays: [3],
        startDate: d(-7),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const key = randomUUID();
      const token = await impactToken(owner, w.assignment, { programId: w.to });
      const version = await assignmentVersion(app, w.assignment);
      const one = s.ok(
        await resolve(owner, w.assignment, { programId: w.to }, MOVE, { token, key, version }),
        200,
      );
      const written = await fingerprint();
      const two = s.ok(
        await resolve(owner, w.assignment, { programId: w.to }, MOVE, { token, key, version }),
        200,
      );
      expect(two.headers['idempotency-replayed']).toBe('true');
      expect(two.body).toEqual(one.body);
      const other = await resolve(owner, w.assignment, { programId: w.to }, CANCEL, {
        token,
        key,
        version,
      });
      expect(other.status).toBeGreaterThanOrEqual(400);
      expect(other.headers['idempotency-replayed']).toBeUndefined();
      expect(await fingerprint()).toBe(written);
    });

    it('D7 [neutral]: publication: a published duty’s cancellation and successor are published in one IMPACT_RESOLUTION publication; a draft stays a draft', async () => {
      const w = await world();
      const published = await s.duty(owner, {
        assignmentId: w.assignment,
        localDate: d(4),
        localStartTime: '20:00',
        localEndTime: '21:00',
      });
      await publishDate(w.from, d(4));
      const draft = await s.duty(owner, {
        assignmentId: w.assignment,
        localDate: d(5),
        localStartTime: '20:00',
        localEndTime: '21:00',
      });
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE), 200);
      const [pubSucc] = await live({ succeedsOccurrenceId: published.id });
      const [draftSucc] = await live({ succeedsOccurrenceId: draft.id });
      expect(pubSucc).toMatchObject({ programId: w.to, publishedLive: true });
      expect(pubSucc?.publishedRevision).toBe(pubSucc?.revision);
      expect(draftSucc).toMatchObject({ programId: w.to, publishedRevision: null });
      const pubOriginal = await prisma.shiftOccurrence.findUniqueOrThrow({
        where: { id: published.id },
      });
      expect(pubOriginal).toMatchObject({
        status: 'CANCELLED',
        publishedRevision: pubOriginal.revision,
        publishedLive: false,
      });
      expect(
        await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: draft.id } }),
      ).toMatchObject({ status: 'CANCELLED', publishedRevision: null });
      const res = (await lastResolution(w.assignment))[0];
      const publication = await prisma.$queryRaw<{ kind: string; n: bigint }[]>`
        SELECT p.kind::text AS kind, count(i.*) AS n FROM schedule_publications p
        JOIN schedule_publication_items i ON i.publication_id = p.id
        WHERE p.id = (SELECT publication_id FROM schedule_impact_resolutions
                      WHERE correlation_id = ${res?.correlation_id} LIMIT 1)
        GROUP BY p.kind`;
      expect(publication).toEqual([{ kind: 'IMPACT_RESOLUTION', n: 2n }]);
      expect(await s.violations()).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  // E. Activating a transferred draft template
  // -------------------------------------------------------------------------------------------
  describe('E: activation of a transfer copy', () => {
    it('E1 [neutral]: the copy keeps a two-week recurrence and its wall times; activation creates the same dates once, as drafts, and publishes nothing', async () => {
      const w = await world();
      const source = await activeTemplate(w.assignment, {
        weekdays: [2, 5],
        intervalWeeks: 2,
        startDate: d(-7),
        localStartTime: '22:00',
        localEndTime: '23:00',
      });
      const originals = await live({ templateId: source.id, localDate: after(today) });
      const dates = originals.map((o) => iso(o.localDate));
      // The 26-week window crosses at least one DST transition in America/Toronto.
      expect(new Set(originals.map((o) => o.startAt.getUTCHours())).size).toBe(2);
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, CANCEL), 200);
      const [copy] = await copiesOf(w.assignment, w.to);
      expect(copy).toMatchObject({
        intervalWeeks: 2,
        weekdays: [2, 5],
        anchorDate: source.anchorDate,
        localStartTime: source.localStartTime,
        localEndTime: source.localEndTime,
      });
      const publications = await prisma.schedulePublication.count();
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${copy?.id}/activate`, {
          version: copy?.version,
        }),
        200,
      );
      const created = await live({ templateId: copy?.id });
      expect(created.map((o) => iso(o.localDate))).toEqual(dates);
      // Same wall time and the same instant per date, on both sides of the DST transition.
      expect(created.map((o) => o.startAt.toISOString())).toEqual(
        originals.map((o) => o.startAt.toISOString()),
      );
      expect(created.every((o) => o.publishedRevision === null && o.programId === w.to)).toBe(true);
      expect(await prisma.schedulePublication.count()).toBe(publications);
      expect(await duplicates(w.person)).toEqual([]);
    });

    it('E2 [neutral]: provenance: the copy’s CREATED revision and the source’s revision share the resolution’s correlation id and reason', async () => {
      const w = await world();
      const source = await activeTemplate(w.assignment, {
        weekdays: [4],
        startDate: d(-7),
        localStartTime: '23:00',
        localEndTime: '23:30',
      });
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE), 200);
      const [copy] = await copiesOf(w.assignment, w.to);
      const res = (await lastResolution(w.assignment))[0];
      const [created] = await prisma.scheduleTemplateRevision.findMany({
        where: { templateId: copy?.id },
      });
      const ended = await prisma.scheduleTemplateRevision.findFirstOrThrow({
        where: { templateId: source.id },
        orderBy: { revision: 'desc' },
      });
      expect(created).toMatchObject({ changeReason: 'CREATED', reasonNote: 'Synthetic transfer' });
      expect(created?.correlationId).toBeTruthy();
      expect(created?.correlationId).toBe(ended.correlationId);
      expect(created?.correlationId).toBe(res?.correlation_id);
      expect(res?.resolution.templates).toEqual([{ id: source.id, action: 'END_AND_COPY' }]);
    });

    it('E3 [neutral]: authorization: a manager scoped to the old program cannot activate the copy; one scoped to the new program can', async () => {
      const w = await world();
      await activeTemplate(w.assignment, {
        weekdays: [1],
        startDate: d(-7),
        localStartTime: '04:00',
        localEndTime: '04:30',
      });
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, CANCEL), 200);
      const [copy] = await copiesOf(w.assignment, w.to);
      const role = await customRole(
        app,
        'Scheduler',
        ['workforce.read', 'schedules.read', 'schedules.manage'],
        ['PROGRAM'],
      );
      const oldManager = await scopedActor(app, 'Synthetic Old', role, 'PROGRAM', w.from);
      const newManager = await scopedActor(app, 'Synthetic New', role, 'PROGRAM', w.to);
      const activate = (actor: Actor) =>
        s.call(actor, 'post', `/schedules/templates/${copy?.id}/activate`, {
          version: copy?.version,
        });
      const refused = await activate(oldManager);
      expect([403, 404]).toContain(refused.status);
      expect(await live({ templateId: copy?.id })).toEqual([]);
      s.ok(await activate(newManager), 200);
      expect((await live({ templateId: copy?.id })).length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------------------------
  // A (eligibility): enforcement is activated in this scratch database only (one-way), so this
  // block runs after every test above. The real system's enforcement is not touched.
  // -------------------------------------------------------------------------------------------
  describe('A5: REASSIGN eligibility with enforcement active (scratch database only)', () => {
    it('A5 [neutral]: an ineligible REASSIGN target is NOT_ELIGIBLE and nothing changes; an eligible target succeeds', async () => {
      const admin = await actorWith(app, ['ADMIN']);
      const w = await world();
      const eligible = await colleague(w.from);
      const ineligible = await colleague(w.from);
      await activeTemplate(w.assignment, {
        weekdays: [2],
        startDate: d(-7),
        endDate: d(40),
        localStartTime: '12:00',
        localEndTime: '13:00',
      });
      const typeId = (
        s.ok(
          await s.call(owner, 'post', '/organization/qualification-types', {
            name: `Synthetic check ${s.letters()}`,
            requiresExpiry: false,
          }),
          201,
        ).body as { id: string }
      ).id;
      // The holder and the eligible target hold a verified, dated qualification.
      for (const person of [w.person, eligible.person]) {
        const q = s.ok(
          await s.call(admin, 'post', `/people/${person}/qualifications`, {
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
      }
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
        await resolve(owner, w.assignment, { programId: w.to }, reassign(ineligible.assignment)),
        422,
        'NOT_ELIGIBLE',
      );
      expect(await fingerprint()).toBe(before);
      s.ok(
        await resolve(owner, w.assignment, { programId: w.to }, reassign(eligible.assignment)),
        200,
      );
      expect((await live({ assignmentId: eligible.assignment })).length).toBeGreaterThan(0);
      expect(await live({ assignmentId: ineligible.assignment })).toEqual([]);
      expect(await s.violations()).toEqual([]);
    });

    it('A6 [neutral]: MOVE into a program whose BLOCKING requirement the holder fails: the published original’s cancellation is published; its successor stays a draft', async () => {
      const w = await world();
      const published = await s.duty(owner, {
        assignmentId: w.assignment,
        localDate: d(6),
        localStartTime: '14:00',
        localEndTime: '15:00',
      });
      await publishDate(w.from, d(6));
      const typeId = (
        s.ok(
          await s.call(owner, 'post', '/organization/qualification-types', {
            name: `Synthetic check ${s.letters()}`,
            requiresExpiry: false,
          }),
          201,
        ).body as { id: string }
      ).id;
      // Only the destination program requires it; enforcement is already active (A5).
      s.ok(
        await s.call(owner, 'post', '/organization/eligibility-requirements', {
          qualificationTypeId: typeId,
          programId: w.to,
          startDate: d(-60),
          enforcement: 'BLOCKING',
        }),
        201,
      );
      s.ok(await resolve(owner, w.assignment, { programId: w.to }, MOVE), 200);
      const original = await prisma.shiftOccurrence.findUniqueOrThrow({
        where: { id: published.id },
      });
      expect(original).toMatchObject({
        status: 'CANCELLED',
        publishedRevision: original.revision,
      });
      const [successor] = await live({ succeedsOccurrenceId: published.id });
      expect(successor).toMatchObject({
        programId: w.to,
        publishedRevision: null,
        publishedLive: false,
      });
      expect(await s.violations()).toEqual([]);
    });
  });
});
