import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  bulkOccurrencesResponseSchema,
  materializeResponseSchema,
  occurrenceListResponseSchema,
  occurrenceRevisionsResponseSchema,
  problemDetailsSchema,
  SCHEDULE_HORIZON_DAYS,
  scheduleTemplateSchema,
  shiftOccurrenceSchema,
  templateChangeResponseSchema,
  templateListResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.1A: core scheduling against the real API and PostgreSQL 17, synthetic data
 * only. Templates and their lifecycle, materialization and the horizon, one-off and bulk
 * duties, overlap (I1), containment (I6), DST (S5), started duties (S24), revisions and
 * exceptions, audit, the refusal-only Phase 2 lifecycle guards (P3, G1–G8) and the database
 * backstops (append-only history, deferrable exclusion constraints, invariant view).
 */
describe('core scheduling (PostgreSQL)', () => {
  let app: INestApplication;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let program: string;
  let otherProgram: string;
  let position: string;
  const today = torontoToday();
  // Assignments start early enough that the fixed DST dates below always lie within them.
  const assignmentStart = addDays(today, -60) < '2026-01-01' ? addDays(today, -60) : '2026-01-01';

  /** A fresh adult with one open-ended assignment (isolated from every other test). */
  async function fresh(programId = program) {
    const person = await s.person(owner);
    const engagement = await s.engagement(owner, person, {
      kind: 'EMPLOYMENT',
      startDate: assignmentStart,
    });
    const assignment = await s.assignment(owner, engagement.id, {
      positionId: position,
      programId,
      startDate: assignmentStart,
    });
    return { person, engagement: engagement.id, assignment: assignment.id };
  }

  /** ISO weekday (1 = Monday … 7 = Sunday) of a calendar date. */
  const isoWeekday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
  /** The first date on or after `from` whose ISO weekday is (or is not) `weekday`. */
  const firstOn = (from: string, weekday: number, on = true) => {
    let d = from;
    while ((isoWeekday(d) === weekday) !== on) d = addDays(d, 1);
    return d;
  };

  const list = async (actor: Actor, query: string) =>
    occurrenceListResponseSchema.parse(
      s.ok(await s.call(actor, 'get', `/schedules/occurrences?${query}`), 200).body,
    );

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    program = await s.program(owner, `Synthetic Islamic School ${s.letters()}`);
    otherProgram = await s.program(owner, `Synthetic Weekend School ${s.letters()}`);
    position = await s.position(owner, `Teacher ${s.letters()}`);
  });

  afterAll(async () => {
    // Every invariant holds after the whole suite (ARCHITECTURE §9.4).
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  describe('templates', () => {
    it('creates a draft with a preview and no duties, then activates it (SA1)', async () => {
      const { assignment } = await fresh();
      const start = addDays(today, 1);
      const end = addDays(today, 70); // any 70 days hold exactly 10 Mondays
      const created = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1],
        startDate: start,
        endDate: end,
        localStartTime: '08:30',
        localEndTime: '15:30',
        label: 'Synthetic morning classes',
      });
      expect(created.template).toMatchObject({
        status: 'DRAFT',
        revision: 1,
        version: 1,
        programId: program,
        selfPrepared: false,
      });
      expect(created.preview.length).toBeGreaterThan(0);
      expect(created.preview.every((p) => p.problem === null)).toBe(true);
      expect(await s.prisma.shiftOccurrence.count({ where: { assignmentId: assignment } })).toBe(0);

      const activated = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${created.template.id}/activate`, {
            version: 1,
          }),
          200,
        ).body,
      );
      expect(activated.materialized).toBe(10);
      expect(activated.template.status).toBe('ACTIVE');
      expect(activated.template.materializedThrough).toBe(end);

      const duties = await list(owner, `from=${start}&to=${end}&assignmentId=${assignment}`);
      expect(duties.items).toHaveLength(10);
      for (const d of duties.items) {
        expect(d).toMatchObject({
          status: 'DRAFT',
          origin: 'TEMPLATE',
          templateId: created.template.id,
          revision: 1,
          publishedRevision: null,
          pending: true,
          view: 'working',
          localStartTime: '08:30',
          localEndTime: '15:30',
        });
        expect(new Date(`${d.localDate}T12:00:00Z`).getUTCDay()).toBe(1);
      }

      // Activating again is a stale/invalid transition.
      s.problem(
        await s.call(owner, 'post', `/schedules/templates/${created.template.id}/activate`, {
          version: activated.template.version,
        }),
        409,
        'CONFLICT',
      );
    });

    it('replays an idempotent create and refuses a reused key with another body', async () => {
      const { assignment } = await fresh();
      const body = {
        assignmentId: assignment,
        weekdays: [2, 4],
        startDate: addDays(today, 1),
        localStartTime: '09:00',
        localEndTime: '12:00',
      };
      const key = randomUUID();
      const first = s.ok(await s.call(owner, 'post', '/schedules/templates', body, key), 201);
      const again = s.ok(await s.call(owner, 'post', '/schedules/templates', body, key), 201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect((again.body as { template: { id: string } }).template.id).toBe(
        (first.body as { template: { id: string } }).template.id,
      );
      expect(await s.prisma.scheduleTemplate.count({ where: { assignmentId: assignment } })).toBe(
        1,
      );
      const reused = await s.call(
        owner,
        'post',
        '/schedules/templates',
        { ...body, localEndTime: '13:00' },
        key,
      );
      expect(reused.status).toBe(409);
    });

    it('materializes only to the 26-week horizon and extends idempotently (S3)', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [3],
        startDate: today,
        localStartTime: '18:00',
        localEndTime: '20:00',
      });
      const activated = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
            version: 1,
          }),
          200,
        ).body,
      );
      const horizon = addDays(today, SCHEDULE_HORIZON_DAYS);
      expect(activated.template.materializedThrough).toBe(horizon);
      const latest = await s.prisma.shiftOccurrence.aggregate({
        where: { templateId: t.template.id },
        _max: { localDate: true },
      });
      expect((latest._max.localDate?.toISOString().slice(0, 10) ?? '') <= horizon).toBe(true);

      s.problem(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/extend`, {
          through: addDays(horizon, 1),
        }),
        400,
        'VALIDATION_FAILED',
      );
      const again = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${t.template.id}/extend`, {
            through: horizon,
          }),
          200,
        ).body,
      );
      expect(again.materialized).toBe(0);
    });

    it('refuses an invalid rule, an over-24-hour duty and dates outside the assignment', async () => {
      const { assignment } = await fresh();
      const base = {
        assignmentId: assignment,
        weekdays: [1],
        startDate: addDays(today, 1),
        localStartTime: '09:00',
        localEndTime: '10:00',
      };
      s.problem(
        await s.call(owner, 'post', '/schedules/templates', { ...base, weekdays: [1, 1] }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/templates', {
          ...base,
          localEndTime: '09:30',
          endDayOffset: 1,
        }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/templates', { ...base, localEndTime: '08:00' }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/templates', {
          ...base,
          startDate: addDays(assignmentStart, -7),
        }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/templates', { ...base, surprise: true }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('regenerates future duties of an active template but leaves detached ones (SA4)', async () => {
      const { assignment } = await fresh();
      const start = addDays(today, 1);
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1, 3],
        startDate: start,
        endDate: addDays(today, 42),
        localStartTime: '08:00',
        localEndTime: '12:00',
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      const before = await list(
        owner,
        `from=${start}&to=${addDays(today, 42)}&templateId=${t.template.id}`,
      );
      const target = before.items[0];
      if (!target) throw new Error('no duty');
      // Detach one duty with an individual edit (recorded as an exception).
      const edited = shiftOccurrenceSchema.parse(
        s.ok(
          await s.call(owner, 'patch', `/schedules/occurrences/${target.id}`, {
            version: target.version,
            localStartTime: '09:00',
            reason: 'Synthetic later start',
          }),
          200,
        ).body,
      );
      expect(edited).toMatchObject({ detached: true, revision: 2, localStartTime: '09:00' });
      expect(
        await s.prisma.scheduleException.count({
          where: { occurrenceId: target.id, category: 'TIME_CHANGED' },
        }),
      ).toBe(1);

      const version = await s.version('template', t.template.id);
      const change = templateChangeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
            version,
            localEndTime: '13:00',
            reason: 'Synthetic longer mornings',
          }),
          200,
        ).body,
      );
      expect(change.changed).toBe(before.items.length - 1);
      expect(change.conflicts).toEqual([
        { occurrenceId: target.id, localDate: target.localDate, reason: 'DETACHED' },
      ]);
      const after = await list(
        owner,
        `from=${start}&to=${addDays(today, 42)}&templateId=${t.template.id}`,
      );
      for (const d of after.items) {
        if (d.id === target.id) expect(d).toMatchObject({ localEndTime: '12:00', revision: 2 });
        else expect(d).toMatchObject({ localEndTime: '13:00', revision: 2 });
      }

      // Weekday change: Wednesday duties leave the rule and are cancelled; Fridays are added.
      const v2 = await s.version('template', t.template.id);
      const weekdays = templateChangeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
            version: v2,
            weekdays: [1, 5],
            reason: 'Synthetic weekday change',
          }),
          200,
        ).body,
      );
      expect(weekdays.cancelled).toBeGreaterThan(0);
      expect(weekdays.created).toBeGreaterThan(0);
      const live = await list(
        owner,
        `from=${start}&to=${addDays(today, 42)}&templateId=${t.template.id}&status=DRAFT`,
      );
      for (const d of live.items) {
        if (d.id === target.id) continue;
        expect([1, 5]).toContain(new Date(`${d.localDate}T12:00:00Z`).getUTCDay());
      }
    });

    it('cancels a template duty as an exception and never re-creates it (SA5)', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [2],
        startDate: addDays(today, 1),
        endDate: addDays(today, 28),
        localStartTime: '10:00',
        localEndTime: '11:00',
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      const duty = await s.prisma.shiftOccurrence.findFirstOrThrow({
        where: { templateId: t.template.id },
        orderBy: { localDate: 'asc' },
      });
      const cancelled = shiftOccurrenceSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, {
            reasonCategory: 'SCHEDULE_CHANGE',
            version: duty.version,
            reason: 'Synthetic holiday',
          }),
          200,
        ).body,
      );
      expect(cancelled).toMatchObject({ status: 'CANCELLED', detached: true, revision: 2 });
      expect(
        await s.prisma.scheduleException.count({
          where: { occurrenceId: duty.id, category: 'CANCELLED_DATE' },
        }),
      ).toBe(1);
      s.problem(
        await s.call(owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: cancelled.version,
          reason: 'again',
        }),
        409,
        'CONFLICT',
      );
      // A template edit and an extension never bring the cancelled date back.
      const version = await s.version('template', t.template.id);
      s.ok(
        await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
          version,
          label: 'Synthetic renamed',
          reason: 'Synthetic rename',
        }),
        200,
      );
      expect(
        await s.prisma.shiftOccurrence.count({
          where: { templateId: t.template.id, localDate: duty.localDate },
        }),
      ).toBe(1);
      // An added date for the template is recorded as an ADDED_DATE exception.
      const added = await s.duty(owner, {
        assignmentId: assignment,
        templateId: t.template.id,
        localDate: firstOn(addDays(today, 3), 2, false),
        localStartTime: '15:00',
        localEndTime: '16:00',
      });
      expect(added).toMatchObject({ origin: 'ONE_OFF', label: 'Synthetic renamed' });
      expect(
        await s.prisma.scheduleException.count({
          where: { occurrenceId: added.id, category: 'ADDED_DATE' },
        }),
      ).toBe(1);
    });

    it('ends a template, cancelling later duties, and cancels one entered in error', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1, 2, 3, 4, 5],
        startDate: addDays(today, 1),
        endDate: addDays(today, 30),
        localStartTime: '08:00',
        localEndTime: '09:00',
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      const total = await s.prisma.shiftOccurrence.count({ where: { templateId: t.template.id } });
      const ended = templateChangeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${t.template.id}/end`, {
            version: await s.version('template', t.template.id),
            endDate: addDays(today, 14),
            reason: 'Synthetic term ends early',
          }),
          200,
        ).body,
      );
      expect(ended.template.status).toBe('ENDED');
      const remaining = await s.prisma.shiftOccurrence.count({
        where: { templateId: t.template.id, status: 'DRAFT' },
      });
      expect(ended.cancelled).toBe(total - remaining);
      expect(
        await s.prisma.shiftOccurrence.count({
          where: {
            templateId: t.template.id,
            status: 'DRAFT',
            localDate: { gt: new Date(`${addDays(today, 14)}T00:00:00Z`) },
          },
        }),
      ).toBe(0);
      // An ended template cannot be reactivated or extended.
      s.problem(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/extend`, {
          through: addDays(today, 60),
        }),
        409,
        'CONFLICT',
      );

      const draft = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [6],
        startDate: addDays(today, 1),
        localStartTime: '10:00',
        localEndTime: '11:00',
      });
      const cancelled = templateChangeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${draft.template.id}/cancel`, {
            version: 1,
            reason: 'Synthetic entered in error',
          }),
          200,
        ).body,
      );
      expect(cancelled.template.status).toBe('CANCELLED');
      s.problem(
        await s.call(owner, 'patch', `/schedules/templates/${draft.template.id}`, {
          version: cancelled.template.version,
          label: 'x',
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
      const templates = templateListResponseSchema.parse(
        s.ok(await s.call(owner, 'get', `/schedules/templates?assignmentId=${assignment}`), 200)
          .body,
      );
      expect(templates.items.map((x) => x.status).sort()).toEqual(['CANCELLED', 'ENDED']);
      const detail = scheduleTemplateSchema.parse(
        s.ok(await s.call(owner, 'get', `/schedules/templates/${t.template.id}`), 200).body,
      );
      expect(detail.revisions?.map((r) => r.revision)).toEqual([1, 2, 3]);
    });
  });

  describe('one-off duties', () => {
    it('refuses overlaps, allows adjacent duties and ignores cancelled ones (SA2, SA3)', async () => {
      const { assignment } = await fresh();
      const date = addDays(today, 5);
      const first = await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '12:00',
      });
      const overlap = s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: date,
          localStartTime: '11:00',
          localEndTime: '13:00',
          reason: 'overlap',
        }),
        409,
        'CONFLICT',
      );
      expect(overlap.scheduleOverlaps).toEqual([{ occurrenceId: first.id, localDate: date }]);
      // Adjacent ('[)' intervals): allowed.
      const adjacent = await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '12:00',
        localEndTime: '13:00',
      });
      // A cancelled duty no longer blocks its slot.
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${first.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: first.version,
          reason: 'Synthetic cancellation',
        }),
        200,
      );
      await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '10:00',
        localEndTime: '12:00',
      });
      // An edit into a neighbour's interval is refused.
      s.problem(
        await s.call(owner, 'patch', `/schedules/occurrences/${adjacent.id}`, {
          version: adjacent.version,
          localStartTime: '11:30',
          reason: 'overlap edit',
        }),
        409,
        'CONFLICT',
      );
      // Another assignment of the same person may overlap (multiple roles; overlap
      // authorization across assignments is Batch 3.3).
      const { assignment: other } = await fresh();
      await s.duty(owner, {
        assignmentId: other,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '12:00',
      });
    });

    it('handles overnight duties and attributes them to the start date (S4, S6)', async () => {
      const { assignment } = await fresh();
      const date = addDays(today, 8);
      const night = await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '22:00',
        localEndTime: '06:00',
        endDayOffset: 1,
      });
      expect(night.localDate).toBe(date);
      expect(new Date(night.endAt).getTime() - new Date(night.startAt).getTime()).toBe(
        8 * 3_600_000,
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: date,
          localStartTime: '22:00',
          localEndTime: '06:00',
          reason: 'needs offset',
        }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(date, 2),
          localStartTime: '08:00',
          localEndTime: '09:00',
          endDayOffset: 1,
          reason: 'too long',
        }),
        400,
        'VALIDATION_FAILED',
      );
      // The next day's early duty overlaps the overnight one.
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(date, 1),
          localStartTime: '05:00',
          localEndTime: '07:00',
          reason: 'overlaps the night',
        }),
        409,
        'CONFLICT',
      );
    });

    it('resolves DST gaps and folds and flags the duties (S5, SA9–SA11)', async () => {
      const { assignment } = await fresh();
      // 2027-03-14 02:00 does not exist in Toronto: 02:30 shifts to 03:30 EDT (07:30Z).
      const gap = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2027-03-14',
        localStartTime: '02:30',
        localEndTime: '05:00',
      });
      expect(gap.startAt).toBe('2027-03-14T07:30:00.000Z');
      expect(gap.endAt).toBe('2027-03-14T09:00:00.000Z');
      expect(gap.dstFlags).toContain('DST_SHIFTED');
      // 2027-11-07 01:30 happens twice: the first (EDT, 05:30Z) is used.
      const fold = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2027-11-07',
        localStartTime: '01:30',
        localEndTime: '03:00',
      });
      expect(fold.startAt).toBe('2027-11-07T05:30:00.000Z');
      expect(fold.endAt).toBe('2027-11-07T08:00:00.000Z');
      expect(fold.dstFlags).toContain('DST_AMBIGUOUS_RESOLVED');
      expect(fold.dstFlags).toContain('DST_DURATION_CHANGED');
      // An overnight duty across spring-forward is an hour shorter than its wall times.
      const night = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2027-03-13',
        localStartTime: '22:00',
        localEndTime: '01:00',
        endDayOffset: 1,
      });
      expect(new Date(night.endAt).getTime() - new Date(night.startAt).getTime()).toBe(
        3 * 3_600_000,
      );
      const night2 = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2027-03-14',
        localStartTime: '22:00',
        localEndTime: '06:00',
        endDayOffset: 1,
      });
      expect(night2.dstFlags).toEqual([]);
      const crossing = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2027-03-20',
        localStartTime: '22:00',
        localEndTime: '06:00',
        endDayOffset: 1,
      });
      expect(crossing.dstFlags).toEqual([]);
      const spring = await s.duty(owner, {
        assignmentId: assignment,
        localDate: '2028-03-11',
        localStartTime: '22:00',
        localEndTime: '06:00',
        endDayOffset: 1,
      });
      expect(spring.dstFlags).toContain('DST_DURATION_CHANGED');
      expect(new Date(spring.endAt).getTime() - new Date(spring.startAt).getTime()).toBe(
        7 * 3_600_000,
      );
    });

    it('creates bulk duties atomically, at most 200 at a time (S23)', async () => {
      const { assignment } = await fresh();
      const items = [1, 2, 3].map((n) => ({
        localDate: addDays(today, 10 + n),
        localStartTime: '09:00',
        localEndTime: '10:00',
      }));
      const created = bulkOccurrencesResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/schedules/occurrences/bulk', {
            assignmentId: assignment,
            items,
            reason: 'Synthetic bulk',
          }),
          201,
        ).body,
      );
      expect(created.created).toBe(3);
      const overlapping = await s.call(owner, 'post', '/schedules/occurrences/bulk', {
        assignmentId: assignment,
        items: [
          { localDate: addDays(today, 20), localStartTime: '09:00', localEndTime: '11:00' },
          { localDate: addDays(today, 20), localStartTime: '10:00', localEndTime: '12:00' },
        ],
        reason: 'Synthetic bulk',
      });
      s.problem(overlapping, 409, 'CONFLICT');
      expect(await s.prisma.shiftOccurrence.count({ where: { assignmentId: assignment } })).toBe(3);
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences/bulk', {
          assignmentId: assignment,
          items: Array.from({ length: 201 }, (_, n) => ({
            localDate: addDays(today, 30 + n),
            localStartTime: '09:00',
            localEndTime: '10:00',
          })),
          reason: 'Too many',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('refuses ordinary edits of a started duty; an organization exception is recorded (S24)', async () => {
      const { assignment } = await fresh();
      // D5: a historical duty is refused unless it is an explicit backfill.
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(today, -1),
          localStartTime: '09:00',
          localEndTime: '17:00',
          reason: 'Synthetic history',
        }),
        409,
        'OCCURRENCE_STARTED',
      );
      const started = await s.duty(owner, {
        assignmentId: assignment,
        localDate: addDays(today, -1),
        localStartTime: '09:00',
        localEndTime: '17:00',
        backfill: true,
      });
      expect(started.started).toBe(true);
      s.problem(
        await s.call(owner, 'patch', `/schedules/occurrences/${started.id}`, {
          version: started.version,
          localEndTime: '16:00',
          reason: 'Synthetic correction',
        }),
        409,
        'OCCURRENCE_STARTED',
      );
      s.problem(
        await s.call(owner, 'post', `/schedules/occurrences/${started.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: started.version,
          reason: 'Synthetic correction',
        }),
        409,
        'OCCURRENCE_STARTED',
      );
      const fixed = shiftOccurrenceSchema.parse(
        s.ok(
          await s.call(owner, 'patch', `/schedules/occurrences/${started.id}`, {
            version: started.version,
            localEndTime: '16:00',
            exception: true,
            reason: 'Synthetic correction after the fact',
          }),
          200,
        ).body,
      );
      expect(fixed.revision).toBe(2);
      const revisions = occurrenceRevisionsResponseSchema.parse(
        s.ok(await s.call(owner, 'get', `/schedules/occurrences/${started.id}/revisions`), 200)
          .body,
      );
      expect(revisions.items.map((r) => [r.revision, r.changeReason])).toEqual([
        [1, 'CORRECTION'],
        [2, 'EXCEPTION'],
      ]);
      expect(revisions.items[1]?.localEndTime).toBe('16:00');
      expect(revisions.items[0]?.localEndTime).toBe('17:00');
    });

    it('requires the date within the assignment and an active program work location', async () => {
      const { assignment } = await fresh();
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(assignmentStart, -1),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'before the assignment',
        }),
        400,
        'VALIDATION_FAILED',
      );
      const unlinked = await s.location(owner);
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(today, 3),
          localStartTime: '09:00',
          localEndTime: '10:00',
          workLocationId: unlinked,
          reason: 'unlinked site',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });
  });

  describe('reads', () => {
    it('lists by range with a stable cursor and refuses ranges over 93 days (S8)', async () => {
      const { assignment } = await fresh();
      const created = bulkOccurrencesResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/schedules/occurrences/bulk', {
            assignmentId: assignment,
            items: Array.from({ length: 7 }, (_, n) => ({
              localDate: addDays(today, 40 + n),
              localStartTime: '09:00',
              localEndTime: '10:00',
            })),
            reason: 'Synthetic list',
          }),
          201,
        ).body,
      );
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await list(
          owner,
          `from=${addDays(today, 40)}&to=${addDays(today, 50)}&assignmentId=${assignment}&limit=3${
            cursor ? `&cursor=${cursor}` : ''
          }`,
        );
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(created.occurrenceIds);
      s.problem(
        await s.call(owner, 'get', `/schedules/occurrences?from=${today}&to=${addDays(today, 94)}`),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'get', `/schedules/occurrences?from=${today}&to=${today}&cursor=bad`),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'get', '/schedules/occurrences/00000000-0000-7000-8000-000000000000'),
        404,
        'NOT_FOUND',
      );
    });
  });

  describe('refusal-only lifecycle guards (P3, G1–G8)', () => {
    async function withDuty() {
      const ctx = await fresh();
      const duty = await s.duty(owner, {
        assignmentId: ctx.assignment,
        localDate: addDays(today, 20),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      return { ...ctx, duty };
    }

    it('refuses ending an assignment before its scheduled duties (G1)', async () => {
      const { assignment, duty } = await withDuty();
      const refused = s.problem(
        await s.call(owner, 'post', `/assignments/${assignment}/end`, {
          version: await assignmentVersion(app, assignment),
          endDate: addDays(today, 10),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(refused.scheduleImpact).toEqual({
        change: 'END',
        occurrences: 1,
        templates: 0,
        earliestDate: duty.localDate,
        impactToken: refused.scheduleImpact?.impactToken,
      });
      // Batch 3.2 (R4): the Owner may resolve it, so the refusal carries the impact token.
      expect(refused.scheduleImpact?.impactToken).toEqual(expect.any(String));
      // Ending after the duty is fine; cancelling the duty unblocks the earlier end.
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, {
          reasonCategory: 'SCHEDULE_CHANGE',
          version: duty.version,
          reason: 'Synthetic cancellation',
        }),
        200,
      );
      s.ok(
        await s.call(owner, 'post', `/assignments/${assignment}/end`, {
          version: await assignmentVersion(app, assignment),
          endDate: addDays(today, 10),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
        }),
        200,
      );
    });

    it('refuses cancelling, transferring or narrowing an assignment with schedules (G2–G4)', async () => {
      const { assignment } = await withDuty();
      const cancel = s.problem(
        await s.call(owner, 'post', `/assignments/${assignment}/cancel`, {
          version: await assignmentVersion(app, assignment),
          reason: 'Synthetic cancel',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(cancel.scheduleImpact?.change).toBe('CANCEL');
      const transfer = s.problem(
        await s.call(owner, 'patch', `/assignments/${assignment}`, {
          version: await assignmentVersion(app, assignment),
          programId: otherProgram,
          reason: 'Synthetic transfer',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(transfer.scheduleImpact?.change).toBe('TRANSFER');
      const later = s.problem(
        await s.call(owner, 'patch', `/assignments/${assignment}`, {
          version: await assignmentVersion(app, assignment),
          startDate: addDays(today, 25),
          reason: 'Synthetic later start',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(later.scheduleImpact?.change).toBe('START_LATER');
    });

    it('refuses ending or cancelling an engagement with schedules, templates included (G5, G6)', async () => {
      const { assignment, engagement } = await fresh();
      await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1],
        startDate: addDays(today, 1),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const version = (await s.prisma.engagement.findUniqueOrThrow({ where: { id: engagement } }))
        .version;
      const end = s.problem(
        await s.call(owner, 'post', `/engagements/${engagement}/end`, {
          version,
          endDate: addDays(today, 5),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(end.scheduleImpact).toMatchObject({ change: 'END', occurrences: 0, templates: 1 });
      // Cancelling (entered in error) is possible only before any assignment started.
      const person = await s.person(owner);
      const upcoming = await s.engagement(owner, person, {
        kind: 'EMPLOYMENT',
        startDate: addDays(today, 5),
      });
      const future = await s.assignment(owner, upcoming.id, {
        positionId: position,
        programId: program,
        startDate: addDays(today, 5),
      });
      await s.duty(owner, {
        assignmentId: future.id,
        localDate: addDays(today, 6),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const cancel = s.problem(
        await s.call(owner, 'post', `/engagements/${upcoming.id}/cancel`, {
          version: upcoming.version,
          reason: 'Synthetic cancel',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(cancel.scheduleImpact).toMatchObject({ change: 'CANCEL', occurrences: 1 });
    });

    it('backstops a bypassed guard in the database at commit', async () => {
      const { assignment } = await withDuty();
      await expect(
        s.prisma.$executeRaw`UPDATE assignments SET end_date = ${new Date(
          `${addDays(today, 10)}T00:00:00Z`,
        )}, version = version + 1 WHERE id = ${assignment}::uuid`,
      ).rejects.toThrow(/schedule_impact/);
    });
  });

  describe('database backstops', () => {
    it('keeps revisions and exceptions append-only and never deletes duties or templates', async () => {
      const { assignment } = await fresh();
      const duty = await s.duty(owner, {
        assignmentId: assignment,
        localDate: addDays(today, 6),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      await expect(
        s.prisma
          .$executeRaw`UPDATE shift_occurrence_revisions SET label = 'x' WHERE occurrence_id = ${duty.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        s.prisma
          .$executeRaw`DELETE FROM shift_occurrence_revisions WHERE occurrence_id = ${duty.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        s.prisma.$executeRaw`DELETE FROM shift_occurrences WHERE id = ${duty.id}::uuid`,
      ).rejects.toThrow(/never deleted/);
      await expect(
        s.prisma.$executeRawUnsafe('TRUNCATE shift_occurrences CASCADE'),
      ).rejects.toThrow(/never deleted|append-only/);
      await expect(
        s.prisma.$executeRawUnsafe('TRUNCATE schedule_templates CASCADE'),
      ).rejects.toThrow(/never deleted|append-only/);
    });

    it('enforces the deferrable exclusion constraint (I1) when the service is bypassed', async () => {
      const { assignment } = await fresh();
      const date = addDays(today, 7);
      const a = await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const b = await s.duty(owner, {
        assignmentId: assignment,
        localDate: date,
        localStartTime: '11:00',
        localEndTime: '12:00',
      });
      await expect(
        s.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'SET CONSTRAINTS shift_occurrences_assignment_no_overlap IMMEDIATE',
          );
          await tx.$executeRaw`UPDATE shift_occurrences SET start_at = ${new Date(a.startAt)},
            end_at = ${new Date(a.endAt)}, local_start_time = '09:00', local_end_time = '10:00'
            WHERE id = ${b.id}::uuid`;
        }),
      ).rejects.toThrow(/shift_occurrences_assignment_no_overlap|23P01|exclusion/);
      const constraints = await s.prisma.$queryRaw<
        { conname: string; condeferrable: boolean; condeferred: boolean }[]
      >`SELECT conname, condeferrable, condeferred FROM pg_constraint
        WHERE contype = 'x' AND conrelid = 'shift_occurrences'::regclass ORDER BY conname`;
      expect(constraints).toEqual([
        {
          conname: 'shift_occurrences_assignment_no_overlap',
          condeferrable: true,
          condeferred: true,
        },
        {
          conname: 'shift_occurrences_published_no_overlap',
          condeferrable: true,
          condeferred: true,
        },
        {
          conname: 'shift_occurrences_slot_assignment_key',
          condeferrable: false,
          condeferred: false,
        },
        {
          conname: 'shift_occurrences_template_date_key',
          condeferrable: false,
          condeferred: false,
        },
      ]);
    });

    it('refuses a duty created outside its assignment at commit (I6)', async () => {
      const { assignment } = await fresh();
      const duty = await s.duty(owner, {
        assignmentId: assignment,
        localDate: addDays(today, 9),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      // Moving the assignment's start past the duty without the service guard.
      await expect(
        s.prisma.$executeRaw`UPDATE assignments SET start_date = ${new Date(
          `${addDays(today, 15)}T00:00:00Z`,
        )}, version = version + 1 WHERE id = ${assignment}::uuid`,
      ).rejects.toThrow(/schedule_impact/);
      // Rewriting a duty's working copy without a revision snapshot.
      await expect(
        s.prisma
          .$executeRaw`UPDATE shift_occurrences SET label = 'tampered' WHERE id = ${duty.id}::uuid`,
      ).rejects.toThrow(/schedule_revision/);
    });
  });

  describe('audit', () => {
    it('records every schedule change with its actor and a redacted revision note', async () => {
      const { assignment } = await fresh();
      const duty = await s.duty(owner, {
        assignmentId: assignment,
        localDate: addDays(today, 4),
        localStartTime: '09:00',
        localEndTime: '10:00',
        reason: 'Synthetic cover; door password: Gate-4821',
      });
      const events = await s.prisma.auditEvent.findMany({
        where: { subjectType: 'shift_occurrence', subjectId: duty.id },
      });
      expect(events.map((e) => [e.action, e.outcome])).toEqual([
        ['schedule.occurrence.created', 'SUCCESS'],
      ]);
      expect(events[0]?.actorUserId).toBe(owner.user.id);
      // Audit reasons are redacted when read (Batch 9); the revision note is redacted at rest.
      const revision = await s.prisma.shiftOccurrenceRevision.findFirstOrThrow({
        where: { occurrenceId: duty.id },
      });
      expect(revision.reasonNote).not.toContain('Gate-4821');
      expect(JSON.stringify(events[0]?.details)).not.toMatch(/09:00|Gate-4821/);
    });
  });

  it('rejects malformed problem bodies nowhere (contract smoke)', async () => {
    const res = await s.call(owner, 'get', '/schedules/occurrences?from=2026-13-01&to=2026-12-01');
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('VALIDATION_FAILED');
  });
  describe('owner review decisions (2026-11-09)', () => {
    it('D2: cancellation needs a structured category, recorded on the revision, exception and audit', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [3],
        startDate: addDays(today, 1),
        endDate: addDays(today, 21),
        localStartTime: '10:00',
        localEndTime: '11:00',
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      const duty = await s.prisma.shiftOccurrence.findFirstOrThrow({
        where: { templateId: t.template.id },
      });
      for (const body of [
        { version: duty.version, reason: 'Synthetic' },
        { version: duty.version, reason: 'Synthetic', reasonCategory: 'VACATION' },
      ]) {
        s.problem(
          await s.call(owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, body),
          400,
          'VALIDATION_FAILED',
        );
      }
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${duty.id}/cancel`, {
          version: duty.version,
          reasonCategory: 'ILLNESS',
          reason: 'Synthetic illness',
        }),
        200,
      );
      const revisions = occurrenceRevisionsResponseSchema.parse(
        s.ok(await s.call(owner, 'get', `/schedules/occurrences/${duty.id}/revisions`), 200).body,
      );
      expect(revisions.items.map((r) => r.cancellationCategory)).toEqual([null, 'ILLNESS']);
      const exception = await s.prisma.scheduleException.findFirstOrThrow({
        where: { occurrenceId: duty.id, category: 'CANCELLED_DATE' },
      });
      expect(exception.cancellationCategory).toBe('ILLNESS');
      const audit = await s.prisma.auditEvent.findFirstOrThrow({
        where: { subjectId: duty.id, action: 'schedule.occurrence.cancelled' },
      });
      expect(audit.details).toMatchObject({ cancellationCategory: 'ILLNESS' });
      // The database refuses a category on anything but a cancellation.
      await expect(
        s.prisma.$executeRaw`INSERT INTO shift_occurrence_revisions
          SELECT occurrence_id, 99, assignment_id, person_id, program_id, position_id,
                 work_location_id, template_id, origin, local_date, local_start_time,
                 local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached,
                 'DRAFT', self_prepared, 'EDITED', reason_note, actor_user_id, correlation_id,
                 recorded_at, 'OTHER'
          FROM shift_occurrence_revisions WHERE occurrence_id = ${duty.id}::uuid AND revision = 1`,
      ).rejects.toThrow(/cancellation_category_check/);
    });

    it('D5: historical duties need an explicit org-scope backfill; materialization skips started duties', async () => {
      const { assignment } = await fresh();
      const yesterday = addDays(today, -1);
      // Bulk: one historical item makes the whole request a backfill; refused without it.
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences/bulk', {
          assignmentId: assignment,
          items: [
            { localDate: yesterday, localStartTime: '09:00', localEndTime: '10:00' },
            { localDate: addDays(today, 5), localStartTime: '09:00', localEndTime: '10:00' },
          ],
          reason: 'Synthetic history',
        }),
        409,
        'OCCURRENCE_STARTED',
      );
      expect(await s.prisma.shiftOccurrence.count({ where: { assignmentId: assignment } })).toBe(0);
      const backfilled = bulkOccurrencesResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/schedules/occurrences/bulk', {
            assignmentId: assignment,
            items: [
              { localDate: yesterday, localStartTime: '09:00', localEndTime: '10:00' },
              { localDate: addDays(today, 5), localStartTime: '09:00', localEndTime: '10:00' },
            ],
            backfill: true,
            reason: 'Synthetic recorded history',
          }),
          201,
        ).body,
      );
      const revisions = await s.prisma.shiftOccurrenceRevision.findMany({
        where: { occurrenceId: { in: backfilled.occurrenceIds } },
        orderBy: { localDate: 'asc' },
      });
      expect(revisions.map((r) => r.changeReason)).toEqual(['CORRECTION', 'CREATED']);
      const audits = await s.prisma.auditEvent.findMany({
        where: {
          subjectId: { in: backfilled.occurrenceIds },
          action: 'schedule.occurrence.created',
        },
      });
      expect(audits.map((a) => (a.details as { backfill: boolean }).backfill).sort()).toEqual([
        false,
        true,
      ]);
      expect(audits.every((a) => a.reason === 'Synthetic recorded history')).toBe(true);
      // A template starting today never creates today's already-started duty.
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: today,
        endDate: addDays(today, 3),
        localStartTime: '00:00',
        localEndTime: '00:30',
      });
      const activated = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
            version: 1,
          }),
          200,
        ).body,
      );
      expect(activated.skipped.map((x) => x.localDate)).toEqual([today]);
      expect(activated.skipped[0]?.problem).toMatch(/already have started/);
      expect(activated.materialized).toBe(3);
    });

    it('I1: schedule impact details only for schedule readers of the assignment', async () => {
      const { assignment } = await fresh();
      await s.duty(owner, {
        assignmentId: assignment,
        localDate: addDays(today, 20),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const hr = await actorWithPermissions(
        app,
        ['workforce.read', 'workforce.manage', 'assignments.manage'],
        'Synthetic HR without schedules',
      );
      const body = {
        version: await assignmentVersion(app, assignment),
        endDate: addDays(today, 10),
        endReasonCategory: 'COMPLETED',
        reason: 'Synthetic end',
      };
      const hidden = s.problem(
        await s.call(hr, 'post', `/assignments/${assignment}/end`, body),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(hidden.scheduleImpact).toBeUndefined();
      expect(hidden.detail).not.toMatch(/\d{4}-\d{2}-\d{2}|duty\(ies\)|template\(s\)/);
      const shown = s.problem(
        await s.call(owner, 'post', `/assignments/${assignment}/end`, body),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(shown.scheduleImpact).toMatchObject({ change: 'END', occurrences: 1 });
    });

    it('I4: every duty location must be active for the program on its date', async () => {
      const site = await s.location(owner, `Synthetic Hall ${s.letters()}`);
      const link = s.ok(
        await s.call(owner, 'post', `/organization/programs/${program}/work-locations`, {
          workLocationId: site,
          startDate: assignmentStart,
        }),
        201,
      ).body as { id: string; version: number };
      const person = await s.person(owner);
      const e = await s.engagement(owner, person, {
        kind: 'EMPLOYMENT',
        startDate: assignmentStart,
      });
      const asg = await s.assignment(owner, e.id, {
        positionId: position,
        programId: program,
        workLocationId: site,
        startDate: assignmentStart,
      });
      const t = await s.template(owner, {
        assignmentId: asg.id,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: addDays(today, 1),
        endDate: addDays(today, 20),
        localStartTime: '12:00',
        localEndTime: '13:00',
      });
      expect(t.template.workLocationId).toBe(site);
      // Created while the location is still linked for that date (review L-b below).
      const early = await s.duty(owner, {
        assignmentId: asg.id,
        localDate: addDays(today, 16),
        localStartTime: '17:00',
        localEndTime: '18:00',
      });
      expect(early.workLocationId).toBe(site);
      // The link ends in 10 days: later dates have no valid location.
      const linkEnd = addDays(today, 10);
      s.ok(
        await s.call(owner, 'post', `/organization/program-work-locations/${link.id}/end`, {
          version: link.version,
          endDate: linkEnd,
          reason: 'Synthetic site closure',
        }),
        200,
      );
      const activated = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
            version: 1,
          }),
          200,
        ).body,
      );
      expect(activated.materialized).toBe(10);
      expect(activated.skipped).toHaveLength(10);
      expect(activated.skipped.every((x) => x.localDate > linkEnd)).toBe(true);
      expect(activated.skipped[0]?.problem).toMatch(/work location/);
      // Bulk and one-off duties defaulting to the assignment's or template's location.
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences/bulk', {
          assignmentId: asg.id,
          items: [
            { localDate: addDays(today, 15), localStartTime: '15:00', localEndTime: '16:00' },
          ],
          reason: 'Synthetic bulk',
        }),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: asg.id,
          templateId: t.template.id,
          localDate: addDays(today, 15),
          localStartTime: '15:00',
          localEndTime: '16:00',
          reason: 'Synthetic added date',
        }),
        400,
        'VALIDATION_FAILED',
      );
      // Review L-c: a bulk request may choose "no location" (or another location) for its items.
      s.ok(
        await s.call(owner, 'post', '/schedules/occurrences/bulk', {
          assignmentId: asg.id,
          workLocationId: null,
          items: [
            { localDate: addDays(today, 15), localStartTime: '13:00', localEndTime: '14:00' },
          ],
          reason: 'Synthetic bulk without location',
        }),
        201,
      );
      // Review L-b: rewriting a duty re-checks the location it keeps.
      s.problem(
        await s.call(owner, 'patch', `/schedules/occurrences/${early.id}`, {
          version: early.version,
          localEndTime: '18:30',
          reason: 'Synthetic longer duty',
        }),
        400,
        'VALIDATION_FAILED',
      );
      s.ok(
        await s.call(owner, 'patch', `/schedules/occurrences/${early.id}`, {
          version: early.version,
          localEndTime: '18:30',
          workLocationId: null,
          reason: 'Synthetic longer duty, site closed',
        }),
        200,
      );
      // Choosing "no location" explicitly is allowed.
      await s.duty(owner, {
        assignmentId: asg.id,
        localDate: addDays(today, 15),
        localStartTime: '15:00',
        localEndTime: '16:00',
        workLocationId: null,
      });
      // Before the link ends the default is fine.
      await s.duty(owner, {
        assignmentId: asg.id,
        localDate: addDays(today, 5),
        localStartTime: '15:00',
        localEndTime: '16:00',
      });
    });

    it('D1: the template-date key ignores cancelled duties; detached cancellations are never re-created', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [1, 3],
        startDate: addDays(today, 1),
        endDate: addDays(today, 28),
        localStartTime: '08:00',
        localEndTime: '09:00',
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      const wednesdays = (
        await s.prisma.shiftOccurrence.findMany({ where: { templateId: t.template.id } })
      ).filter((o) => o.localDate.getUTCDay() === 3);
      const individually = wednesdays[0];
      if (!individually) throw new Error('no Wednesday');
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${individually.id}/cancel`, {
          version: individually.version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic one-day closure',
        }),
        200,
      );
      // Drop Wednesdays (template change cancels them), then add them back.
      const patch = async (weekdays: number[]) =>
        templateChangeResponseSchema.parse(
          s.ok(
            await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
              version: await s.version('template', t.template.id),
              weekdays,
              reason: 'Synthetic rule change',
            }),
            200,
          ).body,
        );
      const dropped = await patch([1]);
      expect(dropped.cancelled).toBe(wednesdays.length - 1);
      const restored = await patch([1, 3]);
      expect(restored.created).toBe(wednesdays.length - 1);
      const rows = await s.prisma.shiftOccurrence.findMany({
        where: { templateId: t.template.id, occurrenceDate: individually.localDate },
      });
      // Only the individually cancelled (detached) duty exists for that date: never re-created.
      expect(rows.map((r) => [r.status, r.detached])).toEqual([['CANCELLED', true]]);
      // Every other Wednesday has exactly one live duty and one cancelled predecessor.
      for (const w of wednesdays.slice(1)) {
        const forDate = await s.prisma.shiftOccurrence.findMany({
          where: { templateId: t.template.id, occurrenceDate: w.localDate },
        });
        expect(forDate.map((r) => r.status).sort()).toEqual(['CANCELLED', 'DRAFT']);
      }
      // The database refuses a second live duty for one template date (immediate check).
      const live = await s.prisma.shiftOccurrence.findFirstOrThrow({
        where: { templateId: t.template.id, status: 'DRAFT' },
      });
      await expect(
        s.prisma.$executeRaw`INSERT INTO shift_occurrences (id, assignment_id, person_id,
            program_id, position_id, template_id, occurrence_date, origin, local_date,
            local_start_time, local_end_time, start_at, end_at, updated_at)
          SELECT gen_random_uuid(), assignment_id, person_id, program_id, position_id,
                 template_id, occurrence_date, origin, local_date, TIME '20:00', TIME '21:00',
                 start_at + interval '12 hours', end_at + interval '12 hours', now()
          FROM shift_occurrences WHERE id = ${live.id}::uuid`,
      ).rejects.toThrow(/shift_occurrences_template_date_key/);
    });

    it('D3 / review L-d: an added date belongs to a draft or active template, within its dates', async () => {
      const { assignment } = await fresh();
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [2],
        startDate: addDays(today, 1),
        endDate: addDays(today, 14),
        localStartTime: '08:00',
        localEndTime: '09:00',
      });
      const added = (localDate: string) =>
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          templateId: t.template.id,
          localDate,
          localStartTime: '18:00',
          localEndTime: '19:00',
          reason: 'Synthetic added date',
        });
      s.problem(await added(addDays(today, 20)), 400, 'VALIDATION_FAILED');
      s.ok(await added(firstOn(addDays(today, 3), 2, false)), 201);
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/end`, {
          version: await s.version('template', t.template.id),
          endDate: addDays(today, 7),
          reason: 'Synthetic early end',
        }),
        200,
      );
      s.problem(await added(addDays(today, 4)), 400, 'VALIDATION_FAILED');
    });

    it('D3: an added date lies outside the recurrence rule; scheduled or cancelled dates are not re-added', async () => {
      const { assignment } = await fresh();
      const start = addDays(today, 1);
      const end = addDays(today, 34);
      const t = await s.template(owner, {
        assignmentId: assignment,
        weekdays: [3],
        startDate: start,
        endDate: end,
        localStartTime: '08:00',
        localEndTime: '09:00',
      });
      const add = (localDate: string, template = t.template.id, at = '18:00') =>
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          templateId: template,
          localDate,
          localStartTime: at,
          localEndTime: `${String(Number(at.slice(0, 2)) + 1).padStart(2, '0')}:00`,
          reason: 'Synthetic added date',
        });
      const wed1 = firstOn(start, 3);
      const wed2 = addDays(wed1, 7);
      const wed3 = addDays(wed1, 14);
      const thu1 = addDays(wed1, 1);
      // (2) A rule date is refused even before materialization (draft template, no duties).
      const rule = s.problem(await add(wed1), 400, 'VALIDATION_FAILED');
      expect(JSON.stringify(rule.errors)).toMatch(/recurrence rule/);
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${t.template.id}/activate`, {
          version: 1,
        }),
        200,
      );
      // (1) A materialized, non-cancelled duty: 409 OCCURRENCE_ALREADY_SCHEDULED.
      s.problem(await add(wed1), 409, 'OCCURRENCE_ALREADY_SCHEDULED');
      // (4) Outside the rule and within the template's dates: allowed, recorded as ADDED_DATE.
      const added = shiftOccurrenceSchema.parse(s.ok(await add(thu1), 201).body);
      expect(
        await s.prisma.scheduleException.count({
          where: { occurrenceId: added.id, templateId: t.template.id, category: 'ADDED_DATE' },
        }),
      ).toBe(1);
      // (1) The added date now has a non-cancelled duty of the template.
      s.problem(await add(thu1, t.template.id, '20:00'), 409, 'OCCURRENCE_ALREADY_SCHEDULED');
      // (3) Once cancelled individually it is not restored by adding the date again.
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${added.id}/cancel`, {
          version: added.version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic cancellation',
        }),
        200,
      );
      s.problem(await add(thu1), 409, 'CONFLICT');
      // (3) An individually cancelled (detached) rule date is not restored either.
      const ruleDuty = await s.prisma.shiftOccurrence.findFirstOrThrow({
        where: { templateId: t.template.id, occurrenceDate: new Date(`${wed2}T00:00:00Z`) },
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${ruleDuty.id}/cancel`, {
          version: ruleDuty.version,
          reasonCategory: 'ABSENCE',
          reason: 'Synthetic absence',
        }),
        200,
      );
      expect((await add(wed2)).status).not.toBe(201);
      expect(
        await s.prisma.shiftOccurrence.count({
          where: { assignmentId: assignment, localDate: new Date(`${wed2}T00:00:00Z`) },
        }),
      ).toBe(1);
      // A date the template no longer produces (rule changed; regeneration cancelled it, not
      // detached) is outside the rule and may be added.
      s.ok(
        await s.call(owner, 'patch', `/schedules/templates/${t.template.id}`, {
          version: await s.version('template', t.template.id),
          weekdays: [5],
          reason: 'Synthetic rule change',
        }),
        200,
      );
      s.ok(await add(wed3), 201);
      // Outside the template's dates: 400.
      s.problem(await add(firstOn(addDays(end, 1), 3, false)), 400, 'VALIDATION_FAILED');
    });
  });
});
