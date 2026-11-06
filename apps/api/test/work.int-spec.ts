import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  assignmentEndResponseSchema,
  assignmentListResponseSchema,
  assignmentSchema,
  engagementEndResponseSchema,
  engagementListResponseSchema,
  engagementSchema,
  personDetailSchema,
  personHistoryResponseSchema,
  personListResponseSchema,
  programDetailSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.4: engagements and assignments, against the real API and PostgreSQL, with
 * synthetic data only. Acceptance scenarios A1–A6 and A20 (TEST-AND-ACCEPTANCE-PLAN), the
 * lifecycle rules, the database guards and the privacy boundary.
 */
describe('engagements and assignments (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let owner: Actor;
  let admin: Actor;
  let payroll: Actor;
  let employee: Actor;
  let hr: Actor;
  let safeguarding: Actor;
  let reader: Actor;
  // Synthetic structure (examples, not seeded).
  let school: string;
  let weekend: string;
  let masjid: string;
  let teacher: string;
  let weekendTeacher: string;
  let helper: string;
  let site: string;
  const today = torontoToday();
  const past = addDays(today, -60);

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    hr = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_protected', 'assignments.manage'],
      'Synthetic HR Officer',
    );
    safeguarding = await actorWithPermissions(
      app,
      ['workforce.read', 'workforce.manage', 'workforce.read_minors', 'assignments.manage'],
      'Synthetic Safeguarding Officer',
    );
    reader = await actorWithPermissions(app, ['workforce.read'], 'Synthetic Reader');
    school = await w.program(owner, `Synthetic Islamic School ${w.letters()}`);
    weekend = await w.program(owner, `Synthetic Weekend School ${w.letters()}`);
    masjid = await w.program(owner, `Synthetic Masjid ${w.letters()}`);
    teacher = await w.position(owner, `Teacher ${w.letters()}`);
    weekendTeacher = await w.position(owner, `Weekend Teacher ${w.letters()}`);
    helper = await w.position(owner, `Volunteer Helper ${w.letters()}`);
    site = await w.location(owner, `Synthetic Main Site ${w.letters()}`);
  });

  afterAll(async () => {
    await app.close();
  });

  const employer = async () =>
    (await prisma.legalEmployer.findFirstOrThrow({ where: { status: 'ACTIVE' } })).id;

  // -------------------------------------------------------------------------
  describe('acceptance scenarios', () => {
    it('A1/A2/A3: one Person, one employment, current assignments in two programs and positions', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, {
        kind: 'EMPLOYMENT',
        startDate: past,
        employmentCategory: 'FULL_TIME',
      });
      const a1 = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        workLocationId: site,
        startDate: past,
      });
      const a2 = await w.assignment(admin, e.id, {
        positionId: weekendTeacher,
        programId: weekend,
        startDate: past,
      });
      expect([a1.phase, a2.phase]).toEqual(['CURRENT', 'CURRENT']);
      expect([a1.engagementId, a2.engagementId]).toEqual([e.id, e.id]);
      expect(await prisma.engagement.count({ where: { personId: person } })).toBe(1);
      expect(await prisma.assignment.count({ where: { personId: person } })).toBe(2);
      // Listed once in the directory, with both assignments summarized.
      const dir = personListResponseSchema.parse(
        (await w.call(admin, 'get', `/people?programId=${school}`)).body,
      );
      const rows = dir.items.filter((i) => i.id === person);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.assignments.map((a) => a.program.id).sort()).toEqual(
        [school, weekend].sort(),
      );
      const both = personListResponseSchema.parse(
        (
          await w.call(
            admin,
            'get',
            `/people?engagementKind=EMPLOYMENT&positionId=${weekendTeacher}`,
          )
        ).body,
      );
      expect(both.items.filter((i) => i.id === person)).toHaveLength(1);
      // The profile carries the engagement with both assignments.
      const detail = personDetailSchema.parse(
        (await w.call(payroll, 'get', `/people/${person}`)).body,
      );
      expect(detail.engagements.map((x) => [x.id, x.assignments.length])).toEqual([[e.id, 2]]);
    });

    it('A4: employment and volunteering at once, without a warning; volunteers have no employer', async () => {
      const person = await w.person(owner);
      const paid = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const volunteer = await w.engagement(admin, person, { kind: 'VOLUNTEER', startDate: past });
      expect(paid.legalEmployer?.id).toBe(await employer());
      expect(volunteer).toMatchObject({
        legalEmployer: null,
        employmentCategory: null,
        phase: 'CURRENT',
      });
      await w.assignment(admin, volunteer.id, {
        positionId: helper,
        programId: masjid,
        startDate: past,
      });
      w.problem(
        await w.call(admin, 'post', `/people/${person}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: past,
          legalEmployerId: await employer(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/people/${person}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: past,
          employmentCategory: 'CASUAL',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('A5: supply work under employment, and under a separate temporary paid engagement', async () => {
      const person = await w.person(owner);
      const paid = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const regular = await w.assignment(admin, paid.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      const supply = await w.assignment(admin, paid.id, {
        kind: 'SUPPLY_POOL',
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      expect([regular.kind, supply.kind]).toEqual(['REGULAR', 'SUPPLY_POOL']);
      // EMPLOYMENT + TEMPORARY_PAID overlap without a warning.
      const temp = await w.engagement(admin, person, { kind: 'TEMPORARY_PAID', startDate: today });
      const tempSupply = await w.assignment(admin, temp.id, {
        kind: 'SUPPLY_POOL',
        positionId: teacher,
        programId: weekend,
        startDate: today,
      });
      expect(tempSupply.engagementId).toBe(temp.id);
      // No pay field exists anywhere.
      const columns = await prisma.$queryRaw<{ c: string }[]>`
        SELECT column_name AS c FROM information_schema.columns
        WHERE table_name IN ('engagements', 'assignments') AND column_name ~ '(rate|salary|pay|wage|hour)'`;
      expect(columns).toEqual([]);
    });

    it('A6: a concurrent same-kind engagement needs a justification, audited; replays never duplicate', async () => {
      const person = await w.person(owner);
      const first = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const body = { kind: 'EMPLOYMENT', startDate: today };
      const dup = w.problem(
        await w.call(admin, 'post', `/people/${person}/engagements`, body),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(dup).toMatchObject({ subject: 'engagement', hiddenCandidates: false });
      expect(dup.candidates?.map((c) => c.id)).toEqual([first.id]);
      expect(dup.duplicateConfirmationToken).toBeUndefined();
      // An identical engagement (same kind, employer and start) is flagged as such.
      const identical = w.problem(
        await w.call(admin, 'post', `/people/${person}/engagements`, {
          kind: 'EMPLOYMENT',
          startDate: past,
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(identical.candidates).toEqual([
        expect.objectContaining({ id: first.id, identical: true }),
      ]);
      // Confirmed with a justification, and replayed with the same key: one new record.
      const key = randomUUID();
      const confirm = {
        ...body,
        concurrentJustification: 'Two genuinely separate contracts (synthetic)',
      };
      const created = w.ok(
        await w.call(admin, 'post', `/people/${person}/engagements`, confirm, key),
        201,
      );
      const replay = w.ok(
        await w.call(admin, 'post', `/people/${person}/engagements`, confirm, key),
        201,
      );
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(created.body);
      expect(await prisma.engagement.count({ where: { personId: person } })).toBe(2);
      const id = engagementSchema.parse(created.body).id;
      const row = await prisma.engagement.findUniqueOrThrow({ where: { id } });
      expect(row.concurrentJustification).toBe('Two genuinely separate contracts (synthetic)');
      const events = await prisma.auditEvent.findMany({
        where: { subjectId: id },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((e) => e.action)).toEqual([
        'workforce.engagement.created',
        'workforce.engagement.concurrent_confirmed',
      ]);
      expect(events[1]?.reason).toBe('Two genuinely separate contracts (synthetic)');
      // A different kind never needs a justification.
      await w.engagement(admin, person, { kind: 'VOLUNTEER', startDate: past });
    });

    it('A20: paid engagements use the sole legal employer; unknown employers are refused; it cannot be deactivated', async () => {
      const person = await w.person(owner);
      const id = await employer();
      const explicit = await w.engagement(admin, person, {
        kind: 'TEMPORARY_PAID',
        startDate: past,
        legalEmployerId: id,
      });
      expect(explicit.legalEmployer?.id).toBe(id);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      await w.assignment(admin, e.id, { positionId: teacher, programId: school, startDate: past });
      await w.assignment(admin, e.id, { positionId: teacher, programId: masjid, startDate: past });
      expect(e.legalEmployer?.id).toBe(id);
      w.problem(
        await w.call(admin, 'post', `/people/${person}/engagements`, {
          kind: 'EMPLOYMENT',
          startDate: past,
          legalEmployerId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      expect(await prisma.legalEmployer.count()).toBe(1);
      await expect(
        prisma.$executeRaw`UPDATE legal_employers SET status = 'INACTIVE' WHERE id = ${id}::uuid`,
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe('engagement lifecycle', () => {
    it('validates kinds, dates, the Person and its state', async () => {
      const person = await w.person(owner);
      for (const body of [
        { kind: 'CONTRACTOR', startDate: past },
        { kind: 'EMPLOYMENT', startDate: '2026-02-30' },
        { kind: 'EMPLOYMENT', startDate: today, endDate: past },
        { kind: 'EMPLOYMENT', startDate: past, hourlyRate: 20 },
      ]) {
        w.problem(
          await w.call(admin, 'post', `/people/${person}/engagements`, body),
          400,
          'VALIDATION_FAILED',
        );
      }
      w.problem(
        await w.call(admin, 'post', `/people/${randomUUID()}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: past,
        }),
        404,
        'NOT_FOUND',
      );
      // An inactive Person gets no new engagements.
      const inactive = await w.person(owner);
      w.ok(
        await w.call(admin, 'post', `/people/${inactive}/deactivate`, {
          version: 1,
          reason: 'Left',
        }),
        200,
      );
      w.problem(
        await w.call(admin, 'post', `/people/${inactive}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: past,
        }),
        409,
        'CONFLICT',
      );
    });

    it('corrects dates with containment, versions and a reason', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const a = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        startDate: addDays(past, 10),
      });
      // Moving the start after the assignment's start is refused.
      w.problem(
        await w.call(admin, 'patch', `/engagements/${e.id}`, {
          version: 1,
          startDate: addDays(past, 20),
          reason: 'Typo',
        }),
        409,
        'CONFLICT',
      );
      const fixed = engagementSchema.parse(
        w.ok(
          await w.call(admin, 'patch', `/engagements/${e.id}`, {
            version: 1,
            startDate: addDays(past, 5),
            employmentCategory: 'PART_TIME',
            reason: 'Start date corrected',
          }),
          200,
        ).body,
      );
      expect(fixed).toMatchObject({
        startDate: addDays(past, 5),
        employmentCategory: 'PART_TIME',
        version: 2,
      });
      w.problem(
        await w.call(admin, 'patch', `/engagements/${e.id}`, {
          version: 1,
          startDate: past,
          reason: 'Stale',
        }),
        409,
        'CONFLICT',
      );
      // Bounding an engagement while an open-ended assignment exists is refused.
      w.problem(
        await w.call(admin, 'patch', `/engagements/${e.id}`, {
          version: 2,
          endDate: addDays(today, 30),
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
      expect(a.phase).toBe('CURRENT');
      // Corrections cannot change the kind or the employer.
      w.problem(
        await w.call(admin, 'patch', `/engagements/${e.id}`, {
          version: 2,
          kind: 'VOLUNTEER',
          reason: 'x',
        }),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('a correction that creates an unconfirmed same-kind overlap needs a justification', async () => {
      const person = await w.person(owner);
      await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: past,
        endDate: addDays(past, 10),
      });
      const later = await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: addDays(past, 20),
      });
      w.problem(
        await w.call(admin, 'patch', `/engagements/${later.id}`, {
          version: 1,
          startDate: addDays(past, 5),
          reason: 'x',
        }),
        409,
        'POSSIBLE_DUPLICATE',
      );
      w.ok(
        await w.call(admin, 'patch', `/engagements/${later.id}`, {
          version: 1,
          startDate: addDays(past, 5),
          reason: 'Overlap is real',
          concurrentJustification: 'Two volunteer roles (synthetic)',
        }),
        200,
      );
    });

    it('ending shortens running assignments in the same transaction and keeps history', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const open = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      const short = await w.assignment(admin, e.id, {
        positionId: weekendTeacher,
        programId: weekend,
        startDate: past,
        endDate: addDays(past, 3),
      });
      const upcoming = await w.assignment(admin, e.id, {
        positionId: helper,
        programId: masjid,
        startDate: addDays(today, 40),
      });
      // An assignment starting after the end date must be dealt with first.
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/end`, {
          version: 1,
          endDate: addDays(today, 10),
          endReasonCategory: 'RESIGNED',
          reason: 'Resigned (synthetic)',
        }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(admin, 'post', `/assignments/${upcoming.id}/cancel`, {
          version: 1,
          reason: 'Entered in error',
        }),
        200,
      );
      const res = engagementEndResponseSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/engagements/${e.id}/end`, {
            version: 1,
            endDate: addDays(today, 10),
            endReasonCategory: 'RESIGNED',
            reason: 'Resigned (synthetic)',
          }),
          200,
        ).body,
      );
      expect(res).toMatchObject({
        endedAssignmentIds: [open.id],
        endedSupervisionIds: [],
        engagement: {
          endDate: addDays(today, 10),
          endReasonCategory: 'RESIGNED',
          phase: 'CURRENT',
        },
      });
      const after = await prisma.assignment.findUniqueOrThrow({ where: { id: open.id } });
      expect(after.endReasonCategory).toBe('RESIGNED');
      expect((await prisma.assignment.findUniqueOrThrow({ where: { id: short.id } })).version).toBe(
        1,
      );
      // Extending through /end is refused; a correction extends it.
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/end`, {
          version: 2,
          endDate: addDays(today, 20),
          endReasonCategory: 'OTHER',
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
      const events = await prisma.auditEvent.findMany({
        where: { subjectId: { in: [e.id, open.id] } },
      });
      expect(events.map((x) => x.action)).toEqual(
        expect.arrayContaining(['workforce.engagement.ended', 'workforce.assignment.ended']),
      );
      await expect(prisma.engagement.delete({ where: { id: e.id } })).rejects.toThrow(
        /never deleted/,
      );
    });

    it('cancellation is refused once an assignment has started; upcoming ones are cancelled with it', async () => {
      const person = await w.person(owner);
      const started = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      await w.assignment(admin, started.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      w.problem(
        await w.call(admin, 'post', `/engagements/${started.id}/cancel`, {
          version: 1,
          reason: 'Mistake',
        }),
        409,
        'CONFLICT',
      );
      const future = await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: addDays(today, 30),
      });
      const fa = await w.assignment(admin, future.id, {
        positionId: helper,
        programId: masjid,
        startDate: addDays(today, 30),
      });
      const cancelled = engagementSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/engagements/${future.id}/cancel`, {
            version: 1,
            reason: 'Entered in error',
          }),
          200,
        ).body,
      );
      expect(cancelled).toMatchObject({ status: 'CANCELLED', phase: null });
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: fa.id } });
      expect(row.status).toBe('CANCELLED');
      expect(row.cancelledAt).not.toBeNull();
      // Kept, hidden from the default list, visible on request; and frozen.
      const list = engagementListResponseSchema.parse(
        (await w.call(admin, 'get', `/people/${person}/engagements`)).body,
      );
      expect(list.items.map((x) => x.id)).not.toContain(future.id);
      const all = engagementListResponseSchema.parse(
        (await w.call(admin, 'get', `/people/${person}/engagements?includeCancelled=true`)).body,
      );
      expect(all.items.map((x) => x.id)).toContain(future.id);
      w.problem(
        await w.call(admin, 'patch', `/engagements/${future.id}`, {
          version: 2,
          startDate: today,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
    });

    it('a Person with current or upcoming engagements cannot be deactivated', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: addDays(today, 5),
      });
      w.problem(
        await w.call(admin, 'post', `/people/${person}/deactivate`, { version: 1, reason: 'x' }),
        409,
        'CONFLICT',
      );
      await expect(
        prisma.$executeRaw`UPDATE persons SET status = 'INACTIVE' WHERE id = ${person}::uuid`,
      ).rejects.toThrow(/engagements/);
      w.ok(
        await w.call(admin, 'post', `/engagements/${e.id}/cancel`, {
          version: 1,
          reason: 'Not needed',
        }),
        200,
      );
      w.ok(
        await w.call(admin, 'post', `/people/${person}/deactivate`, { version: 1, reason: 'Left' }),
        200,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('assignment lifecycle', () => {
    it('validates references, containment and the engagement', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, {
        kind: 'EMPLOYMENT',
        startDate: past,
        endDate: addDays(today, 30),
      });
      const base = { positionId: teacher, programId: school, startDate: past };
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          programId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          positionId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          workLocationId: randomUUID(),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          programId: undefined,
        }),
        400,
        'VALIDATION_FAILED',
      );
      // Inactive references are refused.
      const closed = await w.program(owner);
      const p = programDetailSchema.parse(
        (await w.call(owner, 'get', `/organization/programs/${closed}`)).body,
      );
      w.ok(
        await w.call(owner, 'post', `/organization/programs/${closed}/deactivate`, {
          version: p.version,
          reason: 'Closed',
        }),
        200,
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          programId: closed,
        }),
        409,
        'CONFLICT',
      );
      // Outside the engagement: before its start, after its end, or open-ended under a bounded one.
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          startDate: addDays(past, -1),
          endDate: today,
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, {
          ...base,
          endDate: addDays(today, 31),
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, base),
        400,
        'VALIDATION_FAILED',
      );
      // The inclusive last day is allowed.
      await w.assignment(admin, e.id, { ...base, endDate: addDays(today, 30) });
      w.problem(
        await w.call(admin, 'post', `/engagements/${randomUUID()}/assignments`, base),
        404,
        'NOT_FOUND',
      );
    });

    it('allows overlaps; an exact duplicate needs a justification', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const first = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      // Same position in another program, another position in the same program: no warning.
      await w.assignment(admin, e.id, { positionId: teacher, programId: weekend, startDate: past });
      await w.assignment(admin, e.id, {
        positionId: weekendTeacher,
        programId: school,
        startDate: past,
      });
      const body = { positionId: teacher, programId: school, startDate: today };
      const dup = w.problem(
        await w.call(admin, 'post', `/engagements/${e.id}/assignments`, body),
        409,
        'POSSIBLE_DUPLICATE',
      );
      expect(dup).toMatchObject({
        subject: 'assignment',
        candidates: [expect.objectContaining({ id: first.id })],
      });
      const confirmed = await w.assignment(admin, e.id, {
        ...body,
        duplicateJustification: 'Two classes (synthetic)',
      });
      const events = await prisma.auditEvent.findMany({ where: { subjectId: confirmed.id } });
      expect(events.map((x) => x.action).sort()).toEqual([
        'workforce.assignment.created',
        'workforce.assignment.duplicate_confirmed',
      ]);
    });

    it('corrects, transfers between programs, ends and cancels, keeping history', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const a = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      const moved = assignmentSchema.parse(
        w.ok(
          await w.call(admin, 'patch', `/assignments/${a.id}`, {
            version: 1,
            programId: weekend,
            workLocationId: site,
            reason: 'Moved to the weekend program',
          }),
          200,
        ).body,
      );
      expect(moved).toMatchObject({
        program: { id: weekend },
        workLocation: { id: site },
        version: 2,
      });
      expect(
        await prisma.auditEvent.count({
          where: { subjectId: a.id, action: 'workforce.assignment.transferred' },
        }),
      ).toBe(1);
      w.problem(
        await w.call(admin, 'patch', `/assignments/${a.id}`, {
          version: 1,
          kind: 'SUPPLY_POOL',
          reason: 'Stale',
        }),
        409,
        'CONFLICT',
      );
      const ended = assignmentEndResponseSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/assignments/${a.id}/end`, {
            version: 2,
            endDate: addDays(today, -1),
            endReasonCategory: 'COMPLETED',
            reason: 'Term finished',
          }),
          200,
        ).body,
      );
      expect(ended).toMatchObject({
        assignment: { phase: 'ENDED', endReasonCategory: 'COMPLETED' },
        endedSupervisionIds: [],
      });
      const cancelled = assignmentSchema.parse(
        w.ok(
          await w.call(admin, 'post', `/assignments/${a.id}/cancel`, {
            version: 3,
            reason: 'Entered in error',
          }),
          200,
        ).body,
      );
      expect(cancelled).toMatchObject({ status: 'CANCELLED', phase: null });
      w.problem(
        await w.call(admin, 'post', `/assignments/${a.id}/cancel`, { version: 4, reason: 'Again' }),
        409,
        'CONFLICT',
      );
      const history = personHistoryResponseSchema.parse(
        (await w.call(admin, 'get', `/people/${person}/history?entityType=assignment`)).body,
      );
      expect(history.items.map((i) => i.changeKind)).toEqual([
        'cancelled',
        'ended',
        'transferred',
        'created',
      ]);
      expect(history.items[2]).toMatchObject({
        reason: 'Moved to the weekend program',
        actor: { id: admin.user.id },
        snapshot: { programId: weekend },
      });
      expect(history.items[3]?.snapshot).toMatchObject({ programId: school });
      // Direct SQL cannot rewrite the revision either.
      await expect(
        prisma.$executeRaw`UPDATE workforce_revisions SET change_kind = 'x' WHERE entity_id = ${a.id}::uuid`,
      ).rejects.toThrow(/append-only/);
    });

    it('lists by program, position, location, kind and phase; never hidden Persons', async () => {
      const program = await w.program(owner);
      const person = await w.person(owner);
      const minor = await w.person(owner, 'KNOWN_MINOR');
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const em = await w.engagement(safeguarding, minor, { kind: 'VOLUNTEER', startDate: past });
      await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: program,
        workLocationId: site,
        startDate: past,
      });
      await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: program,
        startDate: addDays(today, 5),
        kind: 'SUPPLY_POOL',
      });
      await w.assignment(admin, e.id, {
        positionId: helper,
        programId: program,
        startDate: past,
        endDate: addDays(today, -1),
      });
      await w.assignment(safeguarding, em.id, {
        positionId: helper,
        programId: program,
        startDate: past,
      });
      const list = async (actor: Actor, q: string) =>
        assignmentListResponseSchema.parse(
          (await w.call(actor, 'get', `/assignments?programId=${program}${q}`)).body,
        );
      expect((await list(admin, '')).total).toBe(1); // current; the minor's is hidden
      expect((await list(safeguarding, '')).total).toBe(2);
      expect((await list(admin, '&phase=upcoming')).items.map((i) => i.kind)).toEqual([
        'SUPPLY_POOL',
      ]);
      expect((await list(admin, '&phase=ended')).items.map((i) => i.position.id)).toEqual([helper]);
      expect((await list(admin, `&workLocationId=${site}`)).total).toBe(1);
      expect((await list(payroll, '&kind=REGULAR')).total).toBe(1);
      expect((await list(employee, '')).total).toBe(0);
      // supervisedByMe arrived with Batch 2.7 (supervision.int-spec.ts): malformed values are
      // still refused, never ignored.
      w.problem(
        await w.call(admin, 'get', '/assignments?supervisedByMe=yes'),
        400,
        'VALIDATION_FAILED',
      );
      // The minor's records are 404 for readers without read_minors.
      const minorAssignment = (await list(safeguarding, '')).items.find(
        (i) => i.person.id === minor,
      );
      w.problem(
        await w.call(admin, 'get', `/assignments/${minorAssignment?.id ?? ''}`),
        404,
        'NOT_FOUND',
      );
      w.problem(await w.call(admin, 'get', `/engagements/${em.id}`), 404, 'NOT_FOUND');
      w.problem(await w.call(admin, 'get', `/people/${minor}/engagements`), 404, 'NOT_FOUND');
      w.problem(
        await w.call(admin, 'post', `/engagements/${em.id}/assignments`, {
          positionId: helper,
          programId: program,
          startDate: past,
        }),
        404,
        'NOT_FOUND',
      );
    });

    it('a program, position or location in use cannot be deactivated (API and database)', async () => {
      const program = await w.program(owner);
      const position = await w.position(owner);
      const location = await w.location(owner);
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      await w.assignment(admin, e.id, {
        positionId: position,
        programId: program,
        workLocationId: location,
        startDate: past,
      });
      const usage = programDetailSchema.parse(
        (await w.call(owner, 'get', `/organization/programs/${program}`)).body,
      );
      expect(usage.usage.currentOrUpcomingAssignments).toBe(1);
      for (const [kind, id] of [
        ['programs', program],
        ['positions', position],
        ['work-locations', location],
      ] as const) {
        w.problem(
          await w.call(owner, 'post', `/organization/${kind}/${id}/deactivate`, {
            version: 1,
            reason: 'Closing',
          }),
          409,
          'CONFLICT',
        );
      }
      for (const table of ['programs', 'positions', 'work_locations']) {
        await expect(
          prisma.$executeRawUnsafe(
            `UPDATE ${table} SET status = 'INACTIVE' WHERE id = '${table === 'programs' ? program : table === 'positions' ? position : location}'`,
          ),
        ).rejects.toThrow(/assignments/);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('authorization and privacy', () => {
    it('Payroll, Employees and readers cannot change anything; hidden records are 404', async () => {
      const person = await w.person(owner);
      const e = await w.engagement(admin, person, { kind: 'EMPLOYMENT', startDate: past });
      const a = await w.assignment(admin, e.id, {
        positionId: teacher,
        programId: school,
        startDate: past,
      });
      for (const actor of [payroll, employee, reader]) {
        w.problem(
          await w.call(actor, 'post', `/people/${person}/engagements`, {
            kind: 'VOLUNTEER',
            startDate: past,
          }),
          403,
          'FORBIDDEN',
        );
        w.problem(
          await w.call(actor, 'patch', `/engagements/${e.id}`, {
            version: 1,
            startDate: past,
            reason: 'x',
          }),
          403,
          'FORBIDDEN',
        );
        w.problem(
          await w.call(actor, 'post', `/engagements/${e.id}/assignments`, {
            positionId: teacher,
            programId: school,
            startDate: past,
          }),
          403,
          'FORBIDDEN',
        );
        w.problem(
          await w.call(actor, 'post', `/assignments/${a.id}/cancel`, { version: 1, reason: 'x' }),
          403,
          'FORBIDDEN',
        );
      }
      // Payroll reads tier 1; the Employee (an unlinked account) sees nothing. Since Batch 2.5
      // /me/assignments exists and answers 404 for an account with no linked Person.
      w.ok(await w.call(payroll, 'get', `/engagements/${e.id}`), 200);
      w.problem(await w.call(employee, 'get', `/engagements/${e.id}`), 404, 'NOT_FOUND');
      w.problem(await w.call(employee, 'get', `/assignments/${a.id}`), 404, 'NOT_FOUND');
      w.problem(await w.call(employee, 'get', '/me/assignments'), 404, 'NOT_FOUND');
      // No protected contact data in work responses.
      const res = await w.call(hr, 'get', `/people/${person}/engagements`);
      expect(res.text).not.toMatch(/dateOfBirth|personalContacts|emergencyContacts/);
    });

    it('an Admin cannot manage a minor’s work; a read_minors holder can', async () => {
      const minor = await w.person(owner, 'UNKNOWN');
      w.problem(
        await w.call(admin, 'post', `/people/${minor}/engagements`, {
          kind: 'VOLUNTEER',
          startDate: past,
        }),
        404,
        'NOT_FOUND',
      );
      const e = await w.engagement(safeguarding, minor, { kind: 'VOLUNTEER', startDate: past });
      const a = await w.assignment(safeguarding, e.id, {
        positionId: helper,
        programId: masjid,
        startDate: past,
      });
      for (const [method, path, body] of [
        ['patch', `/engagements/${e.id}`, { version: 1, startDate: past, reason: 'x' }],
        [
          'post',
          `/engagements/${e.id}/end`,
          { version: 1, endDate: today, endReasonCategory: 'OTHER', reason: 'x' },
        ],
        ['patch', `/assignments/${a.id}`, { version: 1, kind: 'SUPPLY_POOL', reason: 'x' }],
        [
          'post',
          `/assignments/${a.id}/end`,
          { version: 1, endDate: today, endReasonCategory: 'OTHER', reason: 'x' },
        ],
      ] as const) {
        w.problem(await w.call(admin, method, path, body), 404, 'NOT_FOUND');
      }
      // Their history stays protected too.
      w.problem(await w.call(admin, 'get', `/people/${minor}/history`), 404, 'NOT_FOUND');
      const history = personHistoryResponseSchema.parse(
        (await w.call(safeguarding, 'get', `/people/${minor}/history`)).body,
      );
      expect(history.items.map((i) => i.entityType)).toEqual(
        expect.arrayContaining(['engagement', 'assignment']),
      );
    });

    it('history of a Person later reclassified keeps protected-era work revisions hidden', async () => {
      const person = await w.person(owner, 'KNOWN_MINOR');
      const e = await w.engagement(safeguarding, person, { kind: 'VOLUNTEER', startDate: past });
      await w.assignment(safeguarding, e.id, {
        positionId: helper,
        programId: masjid,
        startDate: past,
      });
      w.ok(
        await w.call(owner, 'post', `/people/${person}/age-classification`, {
          version: 1,
          ageCategory: 'KNOWN_ADULT',
          reason: 'Adult: document sighted',
        }),
        200,
      );
      const asAdmin = personHistoryResponseSchema.parse(
        (await w.call(admin, 'get', `/people/${person}/history`)).body,
      );
      expect(
        asAdmin.items.filter((i) => ['engagement', 'assignment'].includes(i.entityType)),
      ).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  describe('database guards (direct SQL)', () => {
    it('refuses employer/kind mismatches, bad dates, cancellation mismatches and orphan assignments', async () => {
      const person = await w.person(owner);
      const emp = await employer();
      const insert = (kind: string, employerId: string | null, extra = '') =>
        prisma.$executeRawUnsafe(
          `INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at ${extra ? ', ' + extra.split('=')[0] : ''})
           VALUES (gen_random_uuid(), '${person}', '${kind}', ${employerId ? `'${employerId}'` : 'NULL'}, DATE '${past}', now() ${extra ? ', ' + extra.split('=')[1] : ''})`,
        );
      await expect(insert('VOLUNTEER', emp)).rejects.toThrow(/kind_employer_check/);
      await expect(insert('EMPLOYMENT', null)).rejects.toThrow(/kind_employer_check/);
      await expect(insert('VOLUNTEER', null, "employment_category='FULL_TIME'")).rejects.toThrow(
        /kind_employer_check/,
      );
      await expect(insert('VOLUNTEER', null, "end_date=DATE '2000-01-01'")).rejects.toThrow(
        /dates_check/,
      );
      await expect(insert('VOLUNTEER', null, "status='CANCELLED'")).rejects.toThrow(/status_check/);
      await expect(insert('VOLUNTEER', null, "end_reason_category='RESIGNED'")).rejects.toThrow(
        /status_check/,
      );
      const e = await w.engagement(admin, person, {
        kind: 'VOLUNTEER',
        startDate: past,
        endDate: addDays(today, 30),
      });
      const other = await w.person(owner);
      // The composite key ties an assignment's Person to its engagement's Person.
      await expect(
        prisma.$executeRaw`INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, end_date, updated_at)
          VALUES (gen_random_uuid(), ${e.id}::uuid, ${other}::uuid, ${helper}::uuid, ${masjid}::uuid, ${past}::date, ${today}::date, now())`,
      ).rejects.toThrow(/assignments_engagement_person_fkey/);
      // Containment, both directions.
      await expect(
        prisma.$executeRaw`INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
          VALUES (gen_random_uuid(), ${e.id}::uuid, ${person}::uuid, ${helper}::uuid, ${masjid}::uuid, ${past}::date, now())`,
      ).rejects.toThrow(/within the engagement/);
      const a = await w.assignment(admin, e.id, {
        positionId: helper,
        programId: masjid,
        startDate: past,
        endDate: addDays(today, 30),
      });
      await expect(
        prisma.$executeRaw`UPDATE engagements SET end_date = ${addDays(today, 29)}::date WHERE id = ${e.id}::uuid`,
      ).rejects.toThrow(/contain/);
      await expect(
        prisma.$executeRaw`UPDATE engagements SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${e.id}::uuid`,
      ).rejects.toThrow(/contain/);
      await expect(
        prisma.$executeRaw`UPDATE engagements SET kind = 'EMPLOYMENT', legal_employer_id = ${emp}::uuid WHERE id = ${e.id}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        prisma.$executeRaw`DELETE FROM assignments WHERE id = ${a.id}::uuid`,
      ).rejects.toThrow(/never deleted/);
      await expect(prisma.$executeRaw`TRUNCATE engagements CASCADE`).rejects.toThrow();
      // A cancelled assignment is frozen.
      await prisma.$executeRaw`UPDATE assignments SET status = 'CANCELLED', cancelled_at = now() WHERE id = ${a.id}::uuid`;
      await expect(
        prisma.$executeRaw`UPDATE assignments SET status = 'ACTIVE', cancelled_at = NULL WHERE id = ${a.id}::uuid`,
      ).rejects.toThrow(/cancelled assignment/);
    });
  });
});
