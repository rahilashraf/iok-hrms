import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  bulkOccurrencesResponseSchema,
  coverageAssignmentSchema,
  coverageRequirementSchema,
  eligibilityRequirementSchema,
  expectedSegmentsResponseSchema,
  materializeResponseSchema,
  myScheduleResponseSchema,
  notificationListResponseSchema,
  occurrenceListResponseSchema,
  overlapAuthorizationSchema,
  overlapListResponseSchema,
  publicationPreviewSchema,
  publicationSchema,
  scheduleImpactPreviewSchema,
  scheduleTemplateSchema,
  shiftOccurrenceSchema,
  templateChangeResponseSchema,
  timetableResponseSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Clock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { resolveWallTime } from '../src/scheduling/wall-time.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { linkClient } from './support/link.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { reviewInSequence, withPreviewToken } from './support/publication.js';
import { attempt, barrier, connectForRaces, jitter } from './support/schedule-sql.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { createScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';
import { nextEmployeeId } from './support/employee-ids.js';

/**
 * Phase 3 acceptance (Batch 3.8): targeted tests for the acceptance scenarios whose evidence
 * was only partial (TEST-AND-ACCEPTANCE-PLAN §3, §8, §9; latest revision of each SA). Real API
 * and PostgreSQL 17, synthetic data only. Each test title starts with its SA id.
 */

/** A clock tests can set (forward or back); the app reads it for "now" and "today". */
class SettableClock extends Clock {
  private current = Date.now();

  now(): Date {
    return new Date(this.current);
  }

  set(ms: number): void {
    this.current = ms;
  }
}

const ZONE = 'America/Toronto';
const instant = (date: string, time: string) => resolveWallTime(date, time, ZONE).instant;

describe('Phase 3 acceptance gaps (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let t: ReturnType<typeof timetableClient>;
  let links: ReturnType<typeof linkClient>;
  let w: ScopedWorld;
  let owner: Actor;
  let admin: Actor;
  let program: string;
  let position: string;
  let reader: Actor; // PROGRAM `program`: schedules.read only (published views)
  let clockActor: Actor; // ORGANIZATION schedules.* + workforce.read (no MFA-requiring role)
  const clock = new SettableClock();
  let clockApp: INestApplication | undefined;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  const config = () =>
    testConfig({
      LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
      LOGIN_RATE_LIMIT_PER_IP: '10000',
      RATE_LIMIT_MAX: '100000',
    });

  /** A full-entropy, letters-only suffix (never trips the duplicate-person rule). */
  const uniq = () =>
    randomUUID()
      .replace(/-/g, '')
      .slice(0, 16)
      .replace(/[0-9a-f]/g, (c) => String.fromCharCode(103 + (Number.parseInt(c, 16) % 20)));

  async function person(ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT') {
    const res = s.ok(
      await s.call(owner, 'post', '/people', {
        employeeId: nextEmployeeId(),
        legalGivenNames: `Synthetic ${uniq()}`,
        legalFamilyName: `Gap ${uniq()}`,
        ageCategory,
      }),
      201,
    );
    return (res.body as { id: string }).id;
  }

  /** A fresh adult with one assignment (open-ended unless `endDate`). */
  async function fresh(
    opts: {
      programId?: string;
      endDate?: string;
      kind?: 'SUPPLY_POOL';
      engagement?: string;
      startDate?: string;
    } = {},
  ) {
    const p = await person();
    const startDate = opts.startDate ?? '2026-01-01';
    const e = await s.engagement(owner, p, {
      kind: opts.engagement ?? 'EMPLOYMENT',
      startDate,
    });
    const a = await s.assignment(owner, e.id, {
      positionId: position,
      programId: opts.programId ?? program,
      startDate,
      ...(opts.endDate ? { endDate: opts.endDate } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
    });
    return { person: p, engagement: e.id, assignment: a.id };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00', extra = {}) =>
    s.duty(owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
      ...extra,
    });

  const publish = (actor: Actor, programId: string, from: string, to = from, extra = {}) =>
    withPreviewToken(s, actor, ackUndeliverable({ programId, from, to, ...extra })).then((body) =>
      s.call(actor, 'post', '/schedules/publications', body, randomUUID()),
    );
  const published = async (actor: Actor, programId: string, from: string, to = from, extra = {}) =>
    publicationSchema.parse(s.ok(await publish(actor, programId, from, to, extra), 201).body);

  const preview = async (actor: Actor, programId: string, from: string, to = from) =>
    publicationPreviewSchema.parse(
      s.ok(
        await s.call(
          actor,
          'get',
          `/schedules/publications/preview?programId=${programId}&from=${from}&to=${to}`,
        ),
        200,
      ).body,
    );

  const occurrence = async (actor: Actor, id: string) =>
    shiftOccurrenceSchema.parse(
      s.ok(await s.call(actor, 'get', `/schedules/occurrences/${id}`), 200).body,
    );

  /** Every visible duty id in the range (all pages). */
  const listed = async (actor: Actor, from: string, to: string, extra = '') => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = occurrenceListResponseSchema.parse(
        s.ok(
          await s.call(
            actor,
            'get',
            `/schedules/occurrences?from=${from}&to=${to}&limit=500${extra}${cursor ? `&cursor=${cursor}` : ''}`,
          ),
          200,
        ).body,
      );
      ids.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor);
    return ids;
  };

  const notices = (personId: string) =>
    prisma.notification.findMany({
      where: { recipientPersonId: personId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

  /** A signed-in EMPLOYEE account linked to the Person through the real API. */
  async function employeeOf(personId: string): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Employee' });
    await grantRole(app, user.id, 'EMPLOYEE');
    await links.link(owner, user.id, personId);
    return { user, session: await signIn(app, user) };
  }

  const activate = async (actor: Actor, templateId: string, version = 1, a = app) =>
    materializeResponseSchema.parse(
      scheduleClient(a).ok(
        await scheduleClient(a).call(actor, 'post', `/schedules/templates/${templateId}/activate`, {
          version,
        }),
        200,
      ).body,
    );

  /**
   * The clock app (same database) at a Toronto wall time, with `clockActor` signed in there.
   * Grants and sessions are read against the app clock; sign-in happens at the new time.
   */
  async function at(date: string, time: string) {
    clock.set(instant(date, time));
    clockApp ??= await startApp(config(), { clock });
    const c = scheduleClient(clockApp);
    const actor: Actor = {
      user: clockActor.user,
      session: await signIn(clockApp, clockActor.user),
    };
    return { c, actor };
  }

  /** Coverage helpers (requests and coverage through the real API). */
  const coverageRequest = async (occurrenceId: string, body: Record<string, unknown> = {}) =>
    coverageRequirementSchema.parse(
      s.ok(
        await s.call(
          owner,
          'post',
          `/schedules/occurrences/${occurrenceId}/coverage-requirements`,
          {
            reasonCategory: 'TRAINING',
            ...body,
          },
        ),
        201,
      ).body,
    );
  const cover = async (requirementId: string, body: Record<string, unknown>) =>
    coverageAssignmentSchema.parse(
      s.ok(
        await s.call(
          owner,
          'post',
          `/schedules/coverage-requirements/${requirementId}/assignments`,
          { payArrangement: 'SEPARATELY_PAID', ...body },
        ),
        201,
      ).body,
    );

  /** A program with a holder H (EMPLOYMENT) and a supply substitute S (TEMPORARY_PAID). */
  async function coverWorld() {
    const programId = await s.program(owner, `Synthetic Gap Cover ${uniq()}`);
    const holder = await fresh({ programId });
    const sub = await fresh({ programId, engagement: 'TEMPORARY_PAID', kind: 'SUPPLY_POOL' });
    return { program: programId, holder, sub };
  }

  const segments = async (actor: Actor, personId: string, from: string, to = from) =>
    expectedSegmentsResponseSchema.parse(
      s.ok(
        await s.call(
          actor,
          'get',
          `/schedules/expected-segments?personId=${personId}&from=${from}&to=${to}`,
        ),
        200,
      ).body,
    );

  beforeAll(async () => {
    app = await startApp(config());
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    t = timetableClient(app);
    links = linkClient(app, s);
    w = await buildScopedWorld(app, today);
    owner = w.actors.owner;
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Gap Admin');
    program = await s.program(owner, `Synthetic Gap School ${uniq()}`);
    position = await s.position(owner, `Teacher ${uniq()}`);
    const readerRole = await customRole(app, 'Gap reader', ['schedules.read'], ['PROGRAM']);
    reader = await scopedActor(app, 'Synthetic Gap Reader', readerRole, 'PROGRAM', program);
    clockActor = await actorWithPermissions(
      app,
      ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
      'Synthetic Clock Scheduler',
    );
  }, 120_000);

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await clockApp?.close();
    await app.close();
  });

  // -------------------------------------------------------------------------
  // Recurrence, containment and time (SA3, SA4, SA6–SA8, SA12–SA14)
  // -------------------------------------------------------------------------

  describe('recurrence, containment and time', () => {
    it('SA3: extending twice over genuinely new dates creates them once; the second extend writes nothing', async () => {
      const a = await fresh();
      const tpl = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(1),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const activated = await activate(owner, tpl.template.id);
      expect(activated.template.materializedThrough).toBe(d(182));
      const before = await prisma.shiftOccurrence.count({ where: { templateId: tpl.template.id } });
      // A week later (clock app), the horizon has moved 7 days: 7 new dates exist.
      const { c, actor } = await at(d(7), '12:00');
      const through = addDays(d(7), 182);
      const first = materializeResponseSchema.parse(
        c.ok(
          await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/extend`, {
            through,
          }),
          200,
        ).body,
      );
      expect(first.materialized).toBe(7);
      expect(first.template.materializedThrough).toBe(through);
      const afterFirst = await prisma.shiftOccurrence.count({
        where: { templateId: tpl.template.id },
      });
      expect(afterFirst).toBe(before + 7);
      const revisions = await prisma.shiftOccurrenceRevision.count({
        where: { occurrence: { templateId: tpl.template.id } },
      });
      const version = await s.version('template', tpl.template.id);
      const second = materializeResponseSchema.parse(
        c.ok(
          await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/extend`, {
            through,
          }),
          200,
        ).body,
      );
      expect(second.materialized).toBe(0);
      expect(second.skipped).toEqual([]);
      expect(await prisma.shiftOccurrence.count({ where: { templateId: tpl.template.id } })).toBe(
        afterFirst,
      );
      expect(
        await prisma.shiftOccurrenceRevision.count({
          where: { occurrence: { templateId: tpl.template.id } },
        }),
      ).toBe(revisions);
      expect(await s.version('template', tpl.template.id)).toBe(version);
      // No duplicate template date exists.
      const dupes = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM (
          SELECT occurrence_date FROM shift_occurrences
          WHERE template_id = ${tpl.template.id}::uuid AND status <> 'CANCELLED'
          GROUP BY occurrence_date HAVING count(*) > 1) x`;
      expect(dupes[0]?.n).toBe(0);
    });

    it('SA4: a template ending after an end-dated assignment, or open-ended on it, is refused; a direct-SQL duty after the end is refused at commit', async () => {
      const end = d(30);
      const a = await fresh({ endDate: end });
      const base = {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5],
        startDate: d(1),
        localStartTime: '09:00',
        localEndTime: '10:00',
      };
      const before = await prisma.scheduleTemplate.count({ where: { assignmentId: a.assignment } });
      const after = s.problem(
        await s.call(owner, 'post', '/schedules/templates', { ...base, endDate: d(31) }),
        400,
        'VALIDATION_FAILED',
      );
      expect(JSON.stringify(after)).toContain('endDate');
      const open = s.problem(
        await s.call(owner, 'post', '/schedules/templates', base),
        400,
        'VALIDATION_FAILED',
      );
      expect(JSON.stringify(open)).toContain('endDate');
      expect(await prisma.scheduleTemplate.count({ where: { assignmentId: a.assignment } })).toBe(
        before,
      );
      // Control: ending on the assignment's last day is accepted.
      await s.template(owner, { ...base, endDate: end });

      // Direct SQL: a draft duty dated after the assignment's last day (revision snapshot
      // included, so only the containment check can refuse it).
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      await expect(
        prisma.$transaction(async (tx) => {
          const id = randomUUID();
          await tx.$executeRaw`
            INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
              origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
            VALUES (${id}::uuid, ${a.assignment}::uuid, ${a.person}::uuid, ${row.programId}::uuid,
              ${row.positionId}::uuid, 'ONE_OFF', ${d(31)}::date, '09:00', '10:00',
              ${new Date(instant(d(31), '09:00'))}, ${new Date(instant(d(31), '10:00'))}, now())`;
          await tx.$executeRaw`
            INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
              person_id, program_id, position_id, work_location_id, template_id, origin,
              local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
              dst_flags, label, detached, status, self_prepared, change_reason)
            SELECT id, revision, assignment_id, person_id, program_id, position_id,
                   work_location_id, template_id, origin, local_date, local_start_time,
                   local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached,
                   status, self_prepared, 'CREATED'
            FROM shift_occurrences WHERE id = ${id}::uuid`;
        }),
      ).rejects.toThrow(/schedule_containment/);
      expect(await prisma.shiftOccurrence.count({ where: { assignmentId: a.assignment } })).toBe(0);
    });

    it('SA6: ending a template with later published duties stages pending cancellations; earlier published history is unchanged; a started later duty refuses the end', async () => {
      const a = await fresh();
      const tpl = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(1),
        endDate: d(12),
        localStartTime: '07:00',
        localEndTime: '07:30',
      });
      await activate(owner, tpl.template.id);
      await published(owner, program, d(1), d(12));
      const rows = await prisma.shiftOccurrence.findMany({
        where: { templateId: tpl.template.id },
        orderBy: { localDate: 'asc' },
      });
      expect(rows).toHaveLength(12);
      expect(rows.every((r) => r.status === 'PUBLISHED' && r.publishedRevision === 2)).toBe(true);
      const revCount = async (id: string) =>
        prisma.shiftOccurrenceRevision.count({ where: { occurrenceId: id } });
      const earlier = rows.filter((r) => r.localDate.toISOString().slice(0, 10) <= d(6));
      const later = rows.filter((r) => r.localDate.toISOString().slice(0, 10) > d(6));
      const earlierBefore = await Promise.all(
        earlier.map(async (r) => ({ id: r.id, row: r, revisions: await revCount(r.id) })),
      );

      // At noon on d(10), d(7)–d(10) have started: ending at d(6) is refused, nothing written.
      const { c, actor } = await at(d(10), '12:00');
      const refused = c.problem(
        await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/end`, {
          version: await s.version('template', tpl.template.id),
          endDate: d(6),
          reason: 'Synthetic early end',
        }),
        409,
        'CONFLICT',
      );
      expect(refused.detail).toMatch(/started/);
      expect(
        await prisma.shiftOccurrence.count({
          where: { templateId: tpl.template.id, status: 'CANCELLED' },
        }),
      ).toBe(0);

      const ended = templateChangeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${tpl.template.id}/end`, {
            version: await s.version('template', tpl.template.id),
            endDate: d(6),
            reason: 'Synthetic early end',
          }),
          200,
        ).body,
      );
      expect(ended.cancelled).toBe(6);
      for (const r of later) {
        const now = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: r.id } });
        // A pending cancellation: a new draft revision; the published revision stays live.
        expect(now).toMatchObject({
          status: 'CANCELLED',
          publishedRevision: 2,
          publishedLive: true,
          revision: 3,
        });
        const last = await prisma.shiftOccurrenceRevision.findUniqueOrThrow({
          where: { occurrenceId_revision: { occurrenceId: r.id, revision: 3 } },
        });
        expect(last).toMatchObject({ status: 'CANCELLED', changeReason: 'TEMPLATE_CHANGED' });
        // Readers keep seeing the published duty until the cancellation is published.
        expect(await occurrence(reader, r.id)).toMatchObject({
          status: 'PUBLISHED',
          view: 'published',
          revision: 2,
        });
      }
      for (const e of earlierBefore) {
        expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: e.id } })).toEqual(
          e.row,
        );
        expect(await revCount(e.id)).toBe(e.revisions);
      }
      const pv = await preview(owner, program, d(1), d(12));
      expect(pv.cancelled.map((i) => i.subjectId).sort()).toEqual(later.map((r) => r.id).sort());
      expect(
        [...pv.added, ...pv.changed].filter((i) => rows.some((r) => r.id === i.subjectId)),
      ).toEqual([]);
    });

    it('SA7: bulk creation of 30 labelled duties with distinct times gives 30 identifiable one-off duties', async () => {
      const a = await fresh();
      const date = d(12);
      const hhmm = (m: number) =>
        `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      const items = Array.from({ length: 30 }, (_, n) => ({
        localDate: date,
        localStartTime: hhmm(5 * 60 + n * 20),
        localEndTime: hhmm(5 * 60 + n * 20 + 10),
        label: `Salah ${n + 1}`,
      }));
      const created = bulkOccurrencesResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/schedules/occurrences/bulk', {
            assignmentId: a.assignment,
            items,
            reason: 'Synthetic Salah duties',
          }),
          201,
        ).body,
      );
      expect(created.created).toBe(30);
      expect(new Set(created.occurrenceIds).size).toBe(30);
      const seen = await Promise.all(created.occurrenceIds.map((id) => occurrence(owner, id)));
      const byLabel = new Map(seen.map((o) => [o.label, o]));
      expect(byLabel.size).toBe(30);
      for (const item of items) {
        expect(byLabel.get(item.label)).toMatchObject({
          origin: 'ONE_OFF',
          templateId: null,
          slotId: null,
          assignmentId: a.assignment,
          localDate: date,
          localStartTime: item.localStartTime,
          localEndTime: item.localEndTime,
          status: 'DRAFT',
          revision: 1,
        });
      }
      const instants = new Set(seen.map((o) => o.startAt));
      expect(instants.size).toBe(30);
    });

    it('SA8: the horizon warning appears within 4 weeks of materializedThrough only; a batch of reads writes nothing', async () => {
      const a = await fresh();
      const open = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [3],
        startDate: d(1),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const activated = await activate(owner, open.template.id);
      expect(activated.template.materializedThrough).toBe(d(182));
      expect(activated.template.horizonWarning).toBe(false);
      const ending = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [4],
        startDate: d(1),
        endDate: d(60),
        localStartTime: '06:00',
        localEndTime: '06:30',
      });
      const endingActive = await activate(owner, ending.template.id);
      expect(endingActive.template.materializedThrough).toBe(d(60));

      const warn = async (c: ReturnType<typeof scheduleClient>, actor: Actor, id: string) =>
        scheduleTemplateSchema.parse(
          c.ok(await c.call(actor, 'get', `/schedules/templates/${id}`), 200).body,
        ).horizonWarning;
      // 29 days before materializedThrough: no warning; 28 days: warning.
      let at29 = await at(d(153), '12:00');
      expect(await warn(at29.c, at29.actor, open.template.id)).toBe(false);
      const at28 = await at(d(154), '12:00');
      expect(await warn(at28.c, at28.actor, open.template.id)).toBe(true);
      // A template materialized through its own end date never warns.
      at29 = await at(d(40), '12:00');
      expect(await warn(at29.c, at29.actor, ending.template.id)).toBe(false);
      // An ENDED template never warns, even near its horizon.
      s.ok(
        await s.call(owner, 'post', `/schedules/templates/${open.template.id}/end`, {
          version: await s.version('template', open.template.id),
          endDate: d(180),
          reason: 'Synthetic end',
        }),
        200,
      );
      const late = await at(d(170), '12:00');
      expect(await warn(late.c, late.actor, open.template.id)).toBe(false);

      // No read writes data: row counts, versions and the audit trail are unchanged.
      const x = await duty(a.assignment, d(5), '10:00', '11:00');
      const footprint = async () =>
        prisma.$queryRaw<Record<string, string>[]>`
          SELECT
            (SELECT count(*) || ':' || coalesce(sum(version), 0) FROM shift_occurrences)::text AS o,
            (SELECT count(*) FROM shift_occurrence_revisions)::text AS orv,
            (SELECT count(*) || ':' || coalesce(sum(version), 0) FROM schedule_templates)::text AS t,
            (SELECT count(*) FROM schedule_template_revisions)::text AS trv,
            (SELECT count(*) FROM schedule_exceptions)::text AS ex,
            (SELECT count(*) FROM schedule_publications)::text AS pub,
            (SELECT count(*) FROM schedule_publication_items)::text AS pubi,
            (SELECT count(*) || ':' || coalesce(sum(version), 0) FROM responsibility_slots)::text AS sl,
            (SELECT count(*) || ':' || coalesce(sum(version), 0) FROM coverage_requirements)::text AS cq,
            (SELECT count(*) || ':' || coalesce(sum(version), 0) FROM coverage_assignments)::text AS ca,
            (SELECT count(*) || ':' || count(read_at) FROM notifications)::text AS n,
            (SELECT count(*) FROM overlap_authorizations)::text AS oa,
            (SELECT count(*) FROM schedule_impact_resolutions)::text AS ir,
            (SELECT count(*) FROM audit_events WHERE action <> 'access.denied')::text AS audit`;
      const deniedIds = async () =>
        (
          await prisma.auditEvent.findMany({
            where: { action: 'access.denied' },
            select: { id: true },
          })
        ).map((e) => e.id);
      const deniedBefore = new Set(await deniedIds());
      const before = await footprint();
      const reads = [
        `/schedules/templates?assignmentId=${a.assignment}`,
        `/schedules/templates/${open.template.id}`,
        `/schedules/occurrences?from=${d(0)}&to=${d(30)}&assignmentId=${a.assignment}`,
        `/schedules/occurrences/${x.id}`,
        `/schedules/occurrences/${x.id}/revisions`,
        `/schedules/publications/preview?programId=${program}&from=${d(0)}&to=${d(30)}`,
        `/schedules/publications?programId=${program}`,
        '/schedules/publications/awaiting-other-publisher',
        `/schedules/overlaps?from=${d(0)}&to=${d(30)}`,
        `/schedules/expected-segments?personId=${a.person}&from=${d(0)}&to=${d(30)}`,
        `/schedules/series/timetable?programId=${program}&from=${d(0)}&to=${d(30)}`,
        `/assignments/${a.assignment}/schedule-impact?change=END&date=${d(3)}`,
      ];
      const readerStatuses: Record<string, number> = {};
      for (const path of reads) {
        s.ok(await s.call(owner, 'get', path), 200);
        s.ok(await s.call(owner, 'get', path), 200);
        const res = await s.call(reader, 'get', path);
        expect(res.status).toBeLessThan(500);
        readerStatuses[path.split('?')[0] ?? path] = res.status;
      }
      expect(await footprint()).toEqual(before);
      // The only rows a read may add are the security log of a refused read (403), by the reader.
      const newDenied = (await deniedIds()).filter((id) => !deniedBefore.has(id));
      const refused = Object.values(readerStatuses).filter((x) => x === 403).length;
      expect(newDenied).toHaveLength(refused);
      if (newDenied.length > 0) {
        const rows = await prisma.auditEvent.findMany({ where: { id: { in: newDenied } } });
        expect(new Set(rows.map((r) => r.actorUserId))).toEqual(new Set([reader.user.id]));
      }
      process.stdout.write(`SA8 reader statuses: ${JSON.stringify(readerStatuses)}\n`);
    }, 60_000);

    it('SA12: an overnight duty starting on the assignment’s last day is allowed; one starting the day after is refused (API and database)', async () => {
      const last = d(20);
      const a = await fresh({ endDate: last });
      const ok = await duty(a.assignment, last, '22:00', '06:00', { endDayOffset: 1 });
      expect(ok).toMatchObject({ localDate: last, endDayOffset: 1 });
      expect(new Date(ok.endAt).getTime()).toBeGreaterThan(instant(addDays(last, 1), '05:00'));
      s.problem(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: a.assignment,
          localDate: addDays(last, 1),
          localStartTime: '22:00',
          localEndTime: '06:00',
          endDayOffset: 1,
          reason: 'Synthetic after the end',
        }),
        400,
        'VALIDATION_FAILED',
      );
      expect(await prisma.shiftOccurrence.count({ where: { assignmentId: a.assignment } })).toBe(1);
      // Direct SQL backstop: the same overnight duty dated the day after is refused at commit.
      const row = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      const next = addDays(last, 1);
      await expect(
        prisma.$transaction(async (tx) => {
          const id = randomUUID();
          await tx.$executeRaw`
            INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
              origin, local_date, local_start_time, local_end_time, end_day_offset, start_at,
              end_at, updated_at)
            VALUES (${id}::uuid, ${a.assignment}::uuid, ${a.person}::uuid, ${row.programId}::uuid,
              ${row.positionId}::uuid, 'ONE_OFF', ${next}::date, '22:00', '06:00', 1,
              ${new Date(instant(next, '22:00'))}, ${new Date(instant(addDays(next, 1), '06:00'))},
              now())`;
          await tx.$executeRaw`
            INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id,
              person_id, program_id, position_id, work_location_id, template_id, origin,
              local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
              dst_flags, label, detached, status, self_prepared, change_reason)
            SELECT id, revision, assignment_id, person_id, program_id, position_id,
                   work_location_id, template_id, origin, local_date, local_start_time,
                   local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached,
                   status, self_prepared, 'CREATED'
            FROM shift_occurrences WHERE id = ${id}::uuid`;
        }),
      ).rejects.toThrow(/schedule_containment/);
    });

    it('SA13: create, patch and bulk with startAt, endAt or utcOffset are refused (400) and write nothing', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(9));
      const counts = async () => ({
        duties: await prisma.shiftOccurrence.count({ where: { assignmentId: a.assignment } }),
        revisions: await prisma.shiftOccurrenceRevision.count({
          where: { assignmentId: a.assignment },
        }),
        version: await s.version('occurrence', x.id),
      });
      const before = await counts();
      const base = {
        assignmentId: a.assignment,
        localDate: d(10),
        localStartTime: '09:00',
        localEndTime: '10:00',
        reason: 'Synthetic offset attempt',
      };
      const injected = [
        { startAt: '2030-01-01T05:00:00.000Z' },
        { endAt: '2030-01-01T06:00:00.000Z' },
        { utcOffset: '-03:00' },
        { startAt: '2030-01-01T05:00:00.000Z', endAt: '2030-01-01T06:00:00.000Z' },
      ];
      for (const extra of injected) {
        s.problem(
          await s.call(owner, 'post', '/schedules/occurrences', { ...base, ...extra }),
          400,
          'VALIDATION_FAILED',
        );
        s.problem(
          await s.call(owner, 'patch', `/schedules/occurrences/${x.id}`, {
            version: x.version,
            localStartTime: '09:30',
            reason: 'Synthetic offset attempt',
            ...extra,
          }),
          400,
          'VALIDATION_FAILED',
        );
        s.problem(
          await s.call(owner, 'post', '/schedules/occurrences/bulk', {
            assignmentId: a.assignment,
            items: [
              { localDate: d(11), localStartTime: '09:00', localEndTime: '10:00' },
              { localDate: d(12), localStartTime: '09:00', localEndTime: '10:00', ...extra },
            ],
            reason: 'Synthetic offset attempt',
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      expect(await counts()).toEqual(before);
      expect(await occurrence(owner, x.id)).toMatchObject({
        localStartTime: '09:00',
        startAt: new Date(instant(d(9), '09:00')).toISOString(),
      });
    });

    it('SA14: "today" and started rules at 23:59 and 00:00 Toronto, on ordinary and DST-change nights (injected clock)', async () => {
      const a = await fresh();
      // Spring change 2027-03-14 02:00; autumn change 2027-11-07 02:00 (America/Toronto).
      const nights = ['2027-03-13', '2027-03-14', '2027-06-01', '2027-11-06', '2027-11-07'];
      for (const night of nights) {
        const next = addDays(night, 1);
        // 23:59 on `night`.
        let { c, actor } = await at(night, '23:59');
        // A duty that started at 23:40 today is history (D5): refused without a backfill.
        c.problem(
          await c.call(actor, 'post', '/schedules/occurrences', {
            assignmentId: a.assignment,
            localDate: night,
            localStartTime: '23:40',
            localEndTime: '23:50',
            reason: 'Synthetic late duty',
          }),
          409,
          'OCCURRENCE_STARTED',
        );
        // One starting at midnight (tomorrow) is still in the future.
        const midnight = shiftOccurrenceSchema.parse(
          c.ok(
            await c.call(actor, 'post', '/schedules/occurrences', {
              assignmentId: a.assignment,
              localDate: next,
              localStartTime: '00:00',
              localEndTime: '00:20',
              reason: 'Synthetic midnight duty',
            }),
            201,
          ).body,
        );
        expect(midnight.started).toBe(false);
        // Activation materializes from today: today's 23:00 duty has started (skipped), tomorrow's is created.
        const tpl = await c.template(actor, {
          assignmentId: a.assignment,
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          startDate: night,
          endDate: next,
          localStartTime: '23:00',
          localEndTime: '23:30',
        });
        const act = await activate(actor, tpl.template.id, 1, clockApp);
        expect(act.materialized).toBe(1);
        expect(act.skipped.map((x) => x.localDate)).toEqual([night]);
        // The 26-week extend limit counts from today.
        c.problem(
          await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/extend`, {
            through: addDays(night, 183),
          }),
          400,
          'VALIDATION_FAILED',
        );
        c.ok(
          await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/extend`, {
            through: addDays(night, 182),
          }),
          200,
        );

        // 00:00 on `next`: a new day.
        ({ c, actor } = await at(next, '00:00'));
        const nowStarted = shiftOccurrenceSchema.parse(
          c.ok(await c.call(actor, 'get', `/schedules/occurrences/${midnight.id}`), 200).body,
        );
        expect(nowStarted.started).toBe(true);
        c.problem(
          await c.call(actor, 'patch', `/schedules/occurrences/${midnight.id}`, {
            version: nowStarted.version,
            localEndTime: '00:25',
            reason: 'Synthetic edit',
          }),
          409,
          'OCCURRENCE_STARTED',
        );
        c.ok(
          await c.call(actor, 'post', '/schedules/occurrences', {
            assignmentId: a.assignment,
            localDate: next,
            localStartTime: '00:30',
            localEndTime: '00:40',
            reason: 'Synthetic later duty',
          }),
          201,
        );
        // Activation now starts at the new today: yesterday is not even considered.
        const tpl2 = await c.template(actor, {
          assignmentId: a.assignment,
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          startDate: night,
          endDate: next,
          localStartTime: '23:35',
          localEndTime: '23:45',
        });
        const act2 = await activate(actor, tpl2.template.id, 1, clockApp);
        expect(act2.materialized).toBe(1);
        expect(act2.skipped).toEqual([]);
        expect(act2.template.materializedThrough).toBe(next);
        c.ok(
          await c.call(actor, 'post', `/schedules/templates/${tpl.template.id}/extend`, {
            through: addDays(night, 183),
          }),
          200,
        );
      }
    }, 120_000);
  });

  // -------------------------------------------------------------------------
  // Publication and history (SA15, SA18, SA21, SA31, SA33, SA50–SA52, SA79)
  // -------------------------------------------------------------------------

  describe('publication, visibility and history', () => {
    it('SA15, SA31, SA33, SA50: one Person in School, Weekend and Masjid: each reader sees only their reach, drafts never; the Person sees all three', async () => {
      const date = d(3);
      const schedulerRole = await customRole(
        app,
        'Gap program scheduler',
        ['schedules.read', 'schedules.manage', 'workforce.read'],
        ['PROGRAM'],
      );
      const schedulers = {
        school: await scopedActor(app, 'Gap School', schedulerRole, 'PROGRAM', w.programs.school),
        weekend: await scopedActor(
          app,
          'Gap Weekend',
          schedulerRole,
          'PROGRAM',
          w.programs.weekend,
        ),
        masjid: await scopedActor(app, 'Gap Masjid', schedulerRole, 'PROGRAM', w.programs.masjid),
      };
      const readerRole = await customRole(
        app,
        'Gap weekend reader',
        ['schedules.read'],
        ['PROGRAM'],
      );
      const weekendReader = await scopedActor(
        app,
        'Gap Weekend Reader',
        readerRole,
        'PROGRAM',
        w.programs.weekend,
      );
      const supervising = await customRole(
        app,
        'Gap supervisor schedule reader',
        ['schedules.read', 'workforce.read'],
        ['ASSIGNED_PEOPLE'],
      );
      const supervisor = w.actors.supervisorS;
      await grantRole(app, supervisor.user.id, { id: supervising }, 'ASSIGNED_PEOPLE', {
        scopeId: w.people.S,
      });
      const tAccount = await employeeOf(w.people.T);

      const ids = {
        school: (await duty(w.assignments.tSchool, date, '08:00', '09:00')).id,
        weekend: (await duty(w.assignments.tWeekend, date, '10:00', '11:00')).id,
        masjid: (await duty(w.assignments.tMasjid, date, '12:00', '13:00')).id,
      };
      const all = Object.values(ids);
      const mine = async (actor: Actor) =>
        (await listed(actor, date, date)).filter((id) => all.includes(id)).sort();
      // Drafts: invisible to the supervisor, the read-only reader and the Person.
      expect(await mine(supervisor)).toEqual([]);
      expect(await mine(weekendReader)).toEqual([]);
      for (const id of all) {
        s.problem(
          await s.call(supervisor, 'get', `/schedules/occurrences/${id}`),
          404,
          'NOT_FOUND',
        );
      }
      const draftMine = myScheduleResponseSchema.parse(
        s.ok(await s.call(tAccount, 'get', `/me/schedule?from=${date}&to=${date}`), 200).body,
      );
      expect(draftMine.items).toEqual([]);

      for (const p of [w.programs.school, w.programs.weekend, w.programs.masjid]) {
        await published(owner, p, date);
      }
      // Each program scheduler lists only their program's duty.
      expect(await mine(schedulers.school)).toEqual([ids.school]);
      expect(await mine(schedulers.weekend)).toEqual([ids.weekend]);
      expect(await mine(schedulers.masjid)).toEqual([ids.masjid]);
      // SA15/SA33: the ASSIGNED_PEOPLE supervisor of T's Weekend assignment now sees that duty
      // (published view) and nothing else; the others are exactly 404 (SA50).
      expect(await mine(supervisor)).toEqual([ids.weekend]);
      expect(await occurrence(supervisor, ids.weekend)).toMatchObject({
        view: 'published',
        status: 'PUBLISHED',
        assignmentId: w.assignments.tWeekend,
      });
      for (const id of [ids.school, ids.masjid]) {
        const res = await s.call(supervisor, 'get', `/schedules/occurrences/${id}`);
        expect(res.status).toBe(404);
        const rev = await s.call(supervisor, 'get', `/schedules/occurrences/${id}/revisions`);
        expect(rev.status).toBe(404);
      }
      // SA50: the read-only PROGRAM reader sees only its program's published duty.
      expect(await mine(weekendReader)).toEqual([ids.weekend]);
      expect(await occurrence(weekendReader, ids.weekend)).toMatchObject({ view: 'published' });
      for (const id of [ids.school, ids.masjid]) {
        expect((await s.call(weekendReader, 'get', `/schedules/occurrences/${id}`)).status).toBe(
          404,
        );
      }
      // SA31: one Person (T) holds all three; their own schedule shows all three together.
      const rows = await prisma.shiftOccurrence.findMany({ where: { id: { in: all } } });
      expect(new Set(rows.map((r) => r.personId))).toEqual(new Set([w.people.T]));
      const together = myScheduleResponseSchema.parse(
        s.ok(await s.call(tAccount, 'get', `/me/schedule?from=${date}&to=${date}`), 200).body,
      );
      expect(together.items.map((i) => i.occurrenceId).sort()).toEqual([...all].sort());
      expect(new Set(together.items.map((i) => i.programId))).toEqual(
        new Set([w.programs.school, w.programs.weekend, w.programs.masjid]),
      );
      expect(together.items.every((i) => i.role === 'ORIGINAL')).toBe(true);
    }, 60_000);

    it('SA18, SA51: a refused publication with one blocked item writes no publication, revision or notification; the refusal is audited', async () => {
      const a = await fresh();
      const b = await fresh();
      const date = d(15);
      const own = await duty(a.assignment, date);
      const other = await duty(b.assignment, date);
      const linked = await actorWith(app, ['ADMIN'], 'Synthetic Involved Admin');
      await prisma.user.update({ where: { id: linked.user.id }, data: { personId: a.person } });
      const snapshot = async () => ({
        publications: await prisma.schedulePublication.count(),
        items: await prisma.schedulePublicationItem.count(),
        notices: await prisma.notification.count({
          where: { recipientPersonId: { in: [a.person, b.person] } },
        }),
        revisions: await prisma.shiftOccurrenceRevision.count({
          where: { occurrenceId: { in: [own.id, other.id] } },
        }),
        rows: await prisma.shiftOccurrence.findMany({
          where: { id: { in: [own.id, other.id] } },
          orderBy: { id: 'asc' },
        }),
      });
      try {
        const before = await snapshot();
        const deniedBefore = await prisma.auditEvent.count({
          where: { action: 'schedule.publication.blocked', actorUserId: linked.user.id },
        });
        const body = s.problem(await publish(linked, program, date), 422, 'PUBLICATION_BLOCKED');
        expect(body.publicationProblems).toEqual([
          { code: 'SELF_INVOLVED', subjectType: 'OCCURRENCE', subjectId: own.id },
        ]);
        const after = await snapshot();
        expect(after).toEqual(before);
        expect(after.rows.map((r) => r.publishedRevision)).toEqual([null, null]);
        // SA51: the refusal is audited (DENIED, with the problem code).
        const audits = await prisma.auditEvent.findMany({
          where: { action: 'schedule.publication.blocked', actorUserId: linked.user.id },
        });
        expect(audits).toHaveLength(deniedBefore + 1);
        expect(audits.at(-1)).toMatchObject({
          outcome: 'DENIED',
          subjectId: program,
          details: expect.objectContaining({ problems: ['SELF_INVOLVED'], count: 1 }) as unknown,
        });
      } finally {
        await prisma.user.update({ where: { id: linked.user.id }, data: { personId: null } });
      }
    });

    it('SA51: own impact resolution and own coverage release are refused and audited', async () => {
      const w2 = await coverWorld();
      const date = d(16);
      const o = await duty(w2.holder.assignment, date);
      await published(owner, w2.program, date);
      const linked = await actorWith(app, ['ADMIN'], 'Synthetic Involved Admin');
      await prisma.user.update({
        where: { id: linked.user.id },
        data: { personId: w2.holder.person },
      });
      try {
        // Own coverage release (R6): the holder never releases their own duty.
        s.problem(
          await s.call(linked, 'post', `/schedules/occurrences/${o.id}/coverage-requirements`, {
            reasonCategory: 'TRAINING',
            releaseState: 'RELEASED',
          }),
          403,
          'FORBIDDEN',
        );
        const coverDenied = await prisma.auditEvent.findMany({
          where: { action: 'access.denied', actorUserId: linked.user.id },
        });
        expect(coverDenied.map((e) => e.details)).toContainEqual(
          expect.objectContaining({ where: 'coverage:release_own', reason: 'own_schedule' }),
        );
        expect(await prisma.coverageRequirement.count({ where: { occurrenceId: o.id } })).toBe(0);
        // Own impact resolution.
        const pv = scheduleImpactPreviewSchema.parse(
          s.ok(
            await s.call(
              linked,
              'get',
              `/assignments/${w2.holder.assignment}/schedule-impact?change=END&date=${d(5)}`,
            ),
            200,
          ).body,
        );
        expect(pv.impactToken).toEqual(expect.any(String));
        s.problem(
          await s.call(
            linked,
            'post',
            `/assignments/${w2.holder.assignment}/end`,
            {
              endDate: d(5),
              endReasonCategory: 'COMPLETED',
              reason: 'Synthetic end',
              version: await assignmentVersion(app, w2.holder.assignment),
              scheduleResolution: {
                impactToken: pv.impactToken,
                uncovered: { action: 'CANCEL' },
                acknowledgeWarnings: [UNDELIVERABLE],
              },
            },
            randomUUID(),
          ),
          403,
          'FORBIDDEN',
        );
        const impactDenied = await prisma.auditEvent.findMany({
          where: { action: 'access.denied', actorUserId: linked.user.id },
        });
        expect(impactDenied.map((e) => e.details)).toContainEqual(
          expect.objectContaining({ where: 'schedule:own_impact' }),
        );
        expect(
          await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } }),
        ).toMatchObject({ status: 'PUBLISHED' });
        expect(
          (await prisma.assignment.findUniqueOrThrow({ where: { id: w2.holder.assignment } }))
            .endDate,
        ).toBeNull();
      } finally {
        await prisma.user.update({ where: { id: linked.user.id }, data: { personId: null } });
      }
    });

    it('SA21: schedule exceptions, publications and publication items refuse UPDATE and DELETE (direct SQL)', async () => {
      const a = await fresh();
      const tpl = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startDate: d(1),
        endDate: d(3),
        localStartTime: '05:00',
        localEndTime: '05:30',
      });
      await activate(owner, tpl.template.id);
      const target = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { templateId: tpl.template.id },
      });
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${target.id}/cancel`, {
          version: target.version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic exception',
        }),
        200,
      );
      const exception = await prisma.scheduleException.findFirstOrThrow({
        where: { occurrenceId: target.id },
      });
      await expect(
        prisma.$executeRaw`UPDATE schedule_exceptions SET category = category WHERE id = ${exception.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`DELETE FROM schedule_exceptions WHERE id = ${exception.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      const pub = await published(owner, program, d(1), d(3));
      expect(pub.items.length).toBeGreaterThan(0);
      await expect(
        prisma.$executeRaw`DELETE FROM schedule_publications WHERE id = ${pub.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`UPDATE schedule_publication_items SET change = 'CANCELLED' WHERE publication_id = ${pub.id}::uuid`,
      ).rejects.toThrow(/append-only|immutable/);
      await expect(
        prisma.$executeRaw`UPDATE schedule_publication_items SET subject_revision = subject_revision + 1 WHERE publication_id = ${pub.id}::uuid`,
      ).rejects.toThrow(/append-only|immutable/);
      expect(
        await prisma.scheduleException.findUniqueOrThrow({ where: { id: exception.id } }),
      ).toEqual(exception);
      expect(await prisma.schedulePublicationItem.count({ where: { publicationId: pub.id } })).toBe(
        pub.items.length,
      );
    });

    it('SA52: a supervisor change takes effect on the next request: the new supervisor sees the published duty, the old one gets 404', async () => {
      const supervising = await customRole(
        app,
        'Gap supervisor',
        ['schedules.read', 'workforce.read'],
        ['ASSIGNED_PEOPLE'],
      );
      const supervisee = await fresh();
      const oldPerson = await fresh();
      const newPerson = await fresh();
      const oldSup = await scopedActor(
        app,
        'Synthetic Old Supervisor',
        supervising,
        'ASSIGNED_PEOPLE',
        oldPerson.person,
        oldPerson.person,
      );
      const newSup = await scopedActor(
        app,
        'Synthetic New Supervisor',
        supervising,
        'ASSIGNED_PEOPLE',
        newPerson.person,
        newPerson.person,
      );
      const rel = (
        s.ok(
          await s.call(
            admin,
            'post',
            `/assignments/${supervisee.assignment}/supervision`,
            { supervisorPersonId: oldPerson.person, kind: 'PRIMARY', startDate: d(-30) },
            randomUUID(),
          ),
          201,
        ).body as { supervision: { id: string; version: number } }
      ).supervision;
      const date = d(4);
      const x = await duty(supervisee.assignment, date);
      await published(owner, program, date);
      expect(await occurrence(oldSup, x.id)).toMatchObject({ view: 'published' });
      expect((await s.call(newSup, 'get', `/schedules/occurrences/${x.id}`)).status).toBe(404);
      // The change: the old relationship ends yesterday, the new one starts today.
      s.ok(
        await s.call(admin, 'post', `/supervision/${rel.id}/end`, {
          version: rel.version,
          endDate: d(-1),
          reason: 'Synthetic supervisor change',
        }),
        200,
      );
      s.ok(
        await s.call(
          admin,
          'post',
          `/assignments/${supervisee.assignment}/supervision`,
          { supervisorPersonId: newPerson.person, kind: 'PRIMARY', startDate: d(0) },
          randomUUID(),
        ),
        201,
      );
      // Same sessions, next request.
      expect(await occurrence(newSup, x.id)).toMatchObject({ view: 'published' });
      expect(await listed(newSup, date, date)).toContain(x.id);
      s.problem(await s.call(oldSup, 'get', `/schedules/occurrences/${x.id}`), 404, 'NOT_FOUND');
      expect(await listed(oldSup, date, date)).not.toContain(x.id);
    });
  });

  // -------------------------------------------------------------------------
  // Overlaps, coverage, impact, notifications (SA27, SA43, SA44, SA71, SA74, SA77, SA89, SA91)
  // -------------------------------------------------------------------------

  describe('overlaps, coverage, impact and notifications', () => {
    it('SA27: a ONE_TIME authorization covers only its duties; a TEMPORARY one only its dates', async () => {
      const school = await s.program(owner, `Synthetic Gap School ${uniq()}`);
      const hifdh = await s.program(owner, `Synthetic Gap Hifdh ${uniq()}`);
      const p = await person();
      const e = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const asg = async (programId: string) =>
        (await s.assignment(owner, e.id, { positionId: position, programId, startDate: d(-30) }))
          .id;
      const aSchool = await asg(school);
      const aHifdh = await asg(hifdh);
      const overlapsOn = async (from: string, to: string) =>
        overlapListResponseSchema
          .parse(
            s.ok(
              await s.call(owner, 'get', `/schedules/overlaps?from=${from}&to=${to}&personId=${p}`),
              200,
            ).body,
          )
          .items.filter((o) => o.personId === p)
          .map((o) => [o.overlapStartAt.slice(0, 10), o.status, o.authorizationId]);
      const authorize = async (body: Record<string, unknown>) =>
        overlapAuthorizationSchema.parse(
          s.ok(
            await s.call(owner, 'post', '/schedules/overlap-authorizations', {
              personId: p,
              assignmentAId: aSchool,
              assignmentBId: aHifdh,
              compatibilityStatement: 'Synthetic: same classroom.',
              reason: 'Synthetic approval',
              ...body,
            }),
            201,
          ).body,
        );

      // ONE_TIME on day D names D's two duties; the same pair overlapping on D+1 stays
      // unauthorized and blocks that publication.
      const day1 = d(21);
      const day2 = d(22);
      const x1 = await duty(aSchool, day1, '09:00', '12:00');
      const y1 = await duty(aHifdh, day1, '11:00', '13:00');
      await duty(aSchool, day2, '09:00', '12:00');
      const y2 = await duty(aHifdh, day2, '11:00', '13:00');
      const once = await authorize({ kind: 'ONE_TIME', occurrenceIds: [x1.id, y1.id] });
      expect(await overlapsOn(day1, day2)).toEqual([
        [day1, 'AUTHORIZED', once.id],
        [day2, 'UNAUTHORIZED', null],
      ]);
      s.ok(await publish(owner, school, day1, day2), 201);
      s.ok(await publish(owner, hifdh, day1), 201);
      const blocked = s.problem(await publish(owner, hifdh, day2), 422, 'PUBLICATION_BLOCKED');
      expect(blocked.publicationProblems).toEqual([
        { code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: y2.id },
      ]);
      expect(
        (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y2.id } }))
          .publishedRevision,
      ).toBeNull();

      // TEMPORARY for D+3 only: D+3 is authorized, D+4 (same pair, same times) is not.
      const day3 = d(24);
      const day4 = d(25);
      await duty(aSchool, day3, '09:00', '12:00');
      await duty(aHifdh, day3, '11:00', '13:00');
      await duty(aSchool, day4, '09:00', '12:00');
      const y4 = await duty(aHifdh, day4, '11:00', '13:00');
      const temporary = await authorize({ kind: 'TEMPORARY', validFrom: day3, validTo: day3 });
      expect(await overlapsOn(day3, day4)).toEqual([
        [day3, 'AUTHORIZED', temporary.id],
        [day4, 'UNAUTHORIZED', null],
      ]);
      s.ok(await publish(owner, school, day3, day4), 201);
      s.ok(await publish(owner, hifdh, day3), 201);
      const blocked4 = s.problem(await publish(owner, hifdh, day4), 422, 'PUBLICATION_BLOCKED');
      expect(blocked4.publicationProblems).toEqual([
        { code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: y4.id },
      ]);
    });

    it('SA43: cancelling a published covered duty notifies the holder (DUTY_CANCELLED) and the substitute (COVERAGE_RELEASED) once published', async () => {
      const cw = await coverWorld();
      const date = d(17);
      const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
      await published(owner, cw.program, date);
      const q = await coverageRequest(o.id, { releaseState: 'RELEASED' });
      const c = await cover(q.id, {
        substituteAssignmentId: cw.sub.assignment,
        localStartTime: '08:30',
        localEndTime: '12:00',
      });
      await published(owner, cw.program, date);
      expect((await notices(cw.holder.person)).map((n) => n.kind)).toEqual([
        'DUTY_PUBLISHED',
        'DUTY_COVERED',
      ]);
      expect((await notices(cw.sub.person)).map((n) => n.kind)).toEqual(['COVERAGE_ASSIGNED']);
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${o.id}/cancel`, {
          version: await s.version('occurrence', o.id),
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Class cancelled (synthetic)',
        }),
        200,
      );
      // Nothing is notified until the cancellation is published.
      expect(await notices(cw.holder.person)).toHaveLength(2);
      expect(await notices(cw.sub.person)).toHaveLength(1);
      const pub = await published(owner, cw.program, date);
      const holderNotices = await notices(cw.holder.person);
      const subNotices = await notices(cw.sub.person);
      expect(holderNotices.map((n) => n.kind)).toEqual([
        'DUTY_PUBLISHED',
        'DUTY_COVERED',
        'DUTY_CANCELLED',
      ]);
      expect(holderNotices.at(-1)).toMatchObject({ occurrenceId: o.id, publicationId: pub.id });
      expect(subNotices.map((n) => n.kind)).toEqual(['COVERAGE_ASSIGNED', 'COVERAGE_RELEASED']);
      expect(subNotices.at(-1)).toMatchObject({
        subjectType: 'COVERAGE',
        subjectId: c.id,
        occurrenceId: o.id,
        publicationId: pub.id,
      });
    });

    it('SA44 (r): END preview lists H1, S1 and T; a plain 409 writes nothing; the resolution audits its counts; past duties are untouched', async () => {
      const programId = await s.program(owner, `Synthetic Gap Impact ${uniq()}`);
      // A: the supply assignment being ended (own duties, a template and coverage it provides).
      const a = await fresh({ programId, engagement: 'TEMPORARY_PAID', kind: 'SUPPLY_POOL' });
      const h = await fresh({ programId });
      const past = await duty(a.assignment, d(-2), '09:00', '10:00', { backfill: true });
      const h1 = await duty(a.assignment, d(8), '09:00', '10:00');
      const held = await duty(h.assignment, d(9), '08:30', '15:30');
      await published(owner, programId, d(8), d(9));
      const q = await coverageRequest(held.id, { releaseState: 'RELEASED' });
      const c = await cover(q.id, {
        substituteAssignmentId: a.assignment,
        localStartTime: '08:30',
        localEndTime: '12:00',
      });
      await published(owner, programId, d(9));
      const tpl = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5],
        startDate: d(1),
        endDate: d(40),
        localStartTime: '18:00',
        localEndTime: '19:00',
      });
      const endDate = d(5);
      const pv = scheduleImpactPreviewSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            `/assignments/${a.assignment}/schedule-impact?change=END&date=${endDate}`,
          ),
          200,
        ).body,
      );
      expect(pv.detailed).toBe(true);
      expect(pv.impactToken).toEqual(expect.any(String));
      expect(pv.categories.H1.map((i) => i.occurrenceId)).toEqual([h1.id]);
      expect(pv.categories.S1).toEqual([
        expect.objectContaining({ occurrenceId: held.id, coverageId: c.id }),
      ]);
      expect(pv.categories.T.map((x) => x.templateId)).toEqual([tpl.template.id]);
      expect(pv.categories.H2).toEqual([]);
      expect(pv.categories.H3).toEqual([]);
      expect(pv.counts).toMatchObject({
        uncovered: 1,
        providedCoverage: 1,
        templates: 1,
        started: 0,
      });
      const listedIds = JSON.stringify(pv.categories);
      expect(listedIds).not.toContain(past.id);

      const state = async () => ({
        duties: await prisma.shiftOccurrence.findMany({
          where: { id: { in: [past.id, h1.id, held.id] } },
          orderBy: { id: 'asc' },
        }),
        coverage: await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: c.id } }),
        request: await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: q.id } }),
        template: await prisma.scheduleTemplate.findUniqueOrThrow({
          where: { id: tpl.template.id },
        }),
        assignment: await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } }),
        publications: await prisma.schedulePublication.count(),
        resolutions: await prisma.scheduleImpactResolution.count(),
        notices: await prisma.notification.count({
          where: { recipientPersonId: { in: [a.person, h.person] } },
        }),
      });
      const pastBefore = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: past.id } });
      const before = await state();
      const plain = s.problem(
        await s.call(owner, 'post', `/assignments/${a.assignment}/end`, {
          endDate,
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic end',
          version: await assignmentVersion(app, a.assignment),
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(plain.scheduleImpact?.impactToken).toEqual(expect.any(String));
      expect(await state()).toEqual(before);

      const resolved = s.ok(
        await s.call(
          owner,
          'post',
          `/assignments/${a.assignment}/end`,
          {
            endDate,
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic end',
            version: await assignmentVersion(app, a.assignment),
            scheduleResolution: {
              impactToken: pv.impactToken,
              uncovered: { action: 'CANCEL' },
              providedCoverage: { action: 'RELEASE' },
              acknowledgeWarnings: [UNDELIVERABLE],
            },
          },
          randomUUID(),
        ),
        200,
      );
      expect(resolved.status).toBe(200);
      expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: past.id } })).toEqual(
        pastBefore,
      );
      expect(await prisma.shiftOccurrenceRevision.count({ where: { occurrenceId: past.id } })).toBe(
        1,
      );
      expect(
        await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: h1.id } }),
      ).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      expect(
        await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: c.id } }),
      ).toMatchObject({ status: 'RELEASED', publishedStatus: 'RELEASED' });
      const resolution = await prisma.scheduleImpactResolution.findFirstOrThrow({
        where: { assignmentIds: { has: a.assignment } },
      });
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'schedule.impact.resolved', subjectId: resolution.id },
      });
      expect(audit.details).toMatchObject({
        uncovered: 'CANCEL',
        providedCoverage: 'RELEASE',
        cancelled: 1,
        reassigned: 0,
        moved: 0,
        publicationId: resolution.publicationId,
      });
      for (const key of [
        'cancelled',
        'reassigned',
        'moved',
        'pendingCancellationsPublished',
        'successorsPublished',
        'successorsLeftPending',
        'templatesEnded',
        'templatesCancelled',
        'templatesCopied',
        'published',
      ]) {
        expect(typeof (audit.details as Record<string, unknown>)[key]).toBe('number');
      }
      expect(JSON.stringify(audit.details)).not.toMatch(/09:00|08:30|Synthetic/);
    }, 60_000);

    it('SA71: ATTRIBUTE_TO_SUBSTITUTE cancels the original with an ASSIGNMENT_IMPACT revision named by a publication item', async () => {
      const cw = await coverWorld();
      const date = d(18);
      const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
      await published(owner, cw.program, date);
      const q = await coverageRequest(o.id, { releaseState: 'RELEASED' });
      await cover(q.id, {
        substituteAssignmentId: cw.sub.assignment,
        localStartTime: '08:30',
        localEndTime: '15:30',
      });
      await published(owner, cw.program, date);
      const pv = scheduleImpactPreviewSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            `/assignments/${cw.holder.assignment}/schedule-impact?change=END&date=${d(1)}`,
          ),
          200,
        ).body,
      );
      expect(pv.categories.H3.map((i) => i.occurrenceId)).toEqual([o.id]);
      s.ok(
        await s.call(
          owner,
          'post',
          `/assignments/${cw.holder.assignment}/end`,
          {
            endDate: d(1),
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic end',
            version: await assignmentVersion(app, cw.holder.assignment),
            scheduleResolution: {
              impactToken: pv.impactToken,
              fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
              acknowledgeWarnings: [UNDELIVERABLE],
            },
          },
          randomUUID(),
        ),
        200,
      );
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o.id } });
      expect(row).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      const latest = await prisma.shiftOccurrenceRevision.findUniqueOrThrow({
        where: { occurrenceId_revision: { occurrenceId: o.id, revision: row.revision } },
      });
      expect(latest).toMatchObject({ status: 'CANCELLED', changeReason: 'ASSIGNMENT_IMPACT' });
      expect(row.publishedRevision).toBe(row.revision);
      const item = await prisma.schedulePublicationItem.findFirstOrThrow({
        where: { subjectId: o.id, subjectRevision: row.revision },
        include: { publication: true },
      });
      expect(item).toMatchObject({ change: 'CANCELLED' });
      expect(item.publication.kind).toBe('IMPACT_RESOLUTION');
      const successor = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { succeedsOccurrenceId: o.id },
      });
      expect(successor).toMatchObject({ origin: 'SUCCESSION', assignmentId: cw.sub.assignment });
    });

    it('SA74: cancelling an assignment with a started (backfilled) duty is 409 ASSIGNMENT_HAS_STARTED_DUTIES and changes nothing', async () => {
      const a = await fresh({ startDate: d(-30) });
      const started = await duty(a.assignment, d(-1), '09:00', '10:00', { backfill: true });
      const before = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      s.problem(
        await s.call(owner, 'post', `/assignments/${a.assignment}/cancel`, {
          version: before.version,
          reason: 'Synthetic cancellation',
        }),
        409,
        'ASSIGNMENT_HAS_STARTED_DUTIES',
      );
      expect(await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } })).toEqual(
        before,
      );
      expect(
        await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: started.id } }),
      ).toMatchObject({ status: 'DRAFT', revision: 1 });
    });

    it('SA77: a notice stored for a Person without an account appears once an account is linked', async () => {
      const a = await fresh();
      const date = d(19);
      const x = await duty(a.assignment, date);
      // Without the acknowledgement the publication is refused (nobody can see the notice).
      s.problem(
        await withPreviewToken(s, owner, { programId: program, from: date, to: date }).then(
          (body) => s.call(owner, 'post', '/schedules/publications', body, randomUUID()),
        ),
        409,
        'WARNINGS_UNACKNOWLEDGED',
      );
      const pub = await published(owner, program, date);
      const stored = await notices(a.person);
      expect(stored).toMatchObject([
        { kind: 'DUTY_PUBLISHED', occurrenceId: x.id, publicationId: pub.id },
      ]);
      expect(stored[0]?.deliveryState).not.toBe('DELIVERABLE');
      const account = await employeeOf(a.person);
      const listedNotices = notificationListResponseSchema.parse(
        s.ok(await s.call(account, 'get', '/me/notifications'), 200).body,
      );
      expect(listedNotices.items.map((n) => n.id)).toEqual([stored[0]?.id]);
      expect(listedNotices.items[0]).toMatchObject({ kind: 'DUTY_PUBLISHED', readAt: null });
      expect(listedNotices.unreadCount).toBe(1);
    });

    it('SA89: every classification is audited old → new with the submitted reason; the downgrade refusal names the permission', async () => {
      const typeId = (
        s.ok(
          await s.call(owner, 'post', '/organization/qualification-types', {
            name: `Synthetic gap check ${uniq()}`,
            requiresExpiry: false,
          }),
          201,
        ).body as { id: string }
      ).id;
      const programId = await s.program(owner, `Synthetic Gap Elig ${uniq()}`);
      const advisory = eligibilityRequirementSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/organization/eligibility-requirements', {
            qualificationTypeId: typeId,
            programId,
            startDate: d(-60),
            enforcement: 'ADVISORY',
          }),
          201,
        ).body,
      );
      // UNCLASSIFIED rows exist only from the migration: inserted with the guard bypassed.
      const legacy = async () => {
        const id = randomUUID();
        const other = (
          s.ok(
            await s.call(owner, 'post', '/organization/qualification-types', {
              name: `Synthetic gap legacy ${uniq()}`,
              requiresExpiry: false,
            }),
            201,
          ).body as { id: string }
        ).id;
        await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE eligibility_requirements DISABLE TRIGGER eligibility_requirements_enforcement_guard',
          );
          await tx.$executeRaw`
            INSERT INTO eligibility_requirements (id, qualification_type_id, program_id,
              start_date, enforcement, updated_at)
            VALUES (${id}::uuid, ${other}::uuid, ${programId}::uuid, ${d(-60)}::date,
                    'UNCLASSIFIED', now())`;
          await tx.$executeRawUnsafe(
            'ALTER TABLE eligibility_requirements ENABLE TRIGGER eligibility_requirements_enforcement_guard',
          );
        });
        return id;
      };
      const toBlocking = await legacy();
      const toAdvisory = await legacy();
      const classify = (
        actor: Actor,
        id: string,
        version: number,
        enforcement: string,
        reason: string,
      ) =>
        s.call(actor, 'post', `/organization/eligibility-requirements/${id}/classify`, {
          version,
          enforcement,
          reason,
        });
      const events = async (id: string) =>
        (
          await prisma.auditEvent.findMany({
            where: { action: 'organization.eligibility_requirement.classified', subjectId: id },
            orderBy: { occurredAt: 'asc' },
          })
        ).map((e) => ({ details: e.details, reason: e.reason, actor: e.actorUserId }));

      s.ok(await classify(admin, toBlocking, 1, 'BLOCKING', 'Synthetic first classification'), 200);
      expect(await events(toBlocking)).toEqual([
        {
          details: { from: 'UNCLASSIFIED', to: 'BLOCKING' },
          reason: 'Synthetic first classification',
          actor: admin.user.id,
        },
      ]);
      // UNCLASSIFIED → ADVISORY is Owner-only; the refusal names the permission.
      s.problem(
        await classify(admin, toAdvisory, 1, 'ADVISORY', 'Synthetic advisory'),
        403,
        'FORBIDDEN',
      );
      const deniedFirst = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.denied', actorUserId: admin.user.id, subjectId: toAdvisory },
      });
      expect(deniedFirst.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:unclassified_advisory',
      });
      s.ok(await classify(owner, toAdvisory, 1, 'ADVISORY', 'Synthetic owner advisory'), 200);
      expect(await events(toAdvisory)).toEqual([
        {
          details: { from: 'UNCLASSIFIED', to: 'ADVISORY' },
          reason: 'Synthetic owner advisory',
          actor: owner.user.id,
        },
      ]);
      // ADVISORY → BLOCKING (organization.manage) and BLOCKING → ADVISORY (Owner only).
      s.ok(await classify(admin, advisory.id, 1, 'BLOCKING', 'Synthetic upgrade'), 200);
      s.problem(
        await classify(admin, advisory.id, 2, 'ADVISORY', 'Synthetic downgrade'),
        403,
        'FORBIDDEN',
      );
      const denied = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.denied', actorUserId: admin.user.id, subjectId: advisory.id },
      });
      expect(denied.details).toMatchObject({
        required: ['organization.manage_safeguarding'],
        where: 'eligibility:downgrade',
      });
      s.ok(await classify(owner, advisory.id, 2, 'ADVISORY', 'Synthetic owner downgrade'), 200);
      expect(await events(advisory.id)).toEqual([
        {
          details: { from: 'ADVISORY', to: 'BLOCKING' },
          reason: 'Synthetic upgrade',
          actor: admin.user.id,
        },
        {
          details: { from: 'BLOCKING', to: 'ADVISORY' },
          reason: 'Synthetic owner downgrade',
          actor: owner.user.id,
        },
      ]);
      expect(
        await prisma.eligibilityRequirement.count({
          where: { programId, enforcement: 'UNCLASSIFIED' },
        }),
      ).toBe(0);
    });

    it('SA91: while a request is EXPLORING, the holder’s own schedule, published segments and notices are unchanged', async () => {
      const cw = await coverWorld();
      const holder = await employeeOf(cw.holder.person);
      const sub = await employeeOf(cw.sub.person);
      const date = d(23);
      const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
      await published(owner, cw.program, date);
      const programReaderRole = await customRole(
        app,
        'Gap cover reader',
        ['schedules.read'],
        ['PROGRAM'],
      );
      const programReader = await scopedActor(
        app,
        'Synthetic Cover Reader',
        programReaderRole,
        'PROGRAM',
        cw.program,
      );
      const views = async () => ({
        holderSchedule: s.ok(
          await s.call(holder, 'get', `/me/schedule?from=${date}&to=${date}`),
          200,
        ).text,
        subSchedule: s.ok(await s.call(sub, 'get', `/me/schedule?from=${date}&to=${date}`), 200)
          .text,
        readerSegments: JSON.stringify(await segments(programReader, cw.holder.person, date)),
        ownerSpans: (await segments(owner, cw.holder.person, date)).items.map((i) => [
          i.role,
          i.startAt,
          i.endAt,
          i.personId,
          i.occurrenceRevision,
        ]),
        notices: (await notices(cw.holder.person)).length + (await notices(cw.sub.person)).length,
        holderBell: s.ok(await s.call(holder, 'get', '/me/notifications'), 200).text,
      });
      const before = await views();
      const q = await coverageRequest(o.id, {
        releaseState: 'EXPLORING',
        localStartTime: '08:30',
        localEndTime: '12:00',
      });
      await cover(q.id, {
        substituteAssignmentId: cw.sub.assignment,
        localStartTime: '08:30',
        localEndTime: '10:00',
      });
      expect(await views()).toEqual(before);
      // Publishing changes nothing either: an EXPLORING request is never published.
      await published(owner, cw.program, date);
      expect(await views()).toEqual(before);
      expect(
        (await prisma.coverageRequirement.findUniqueOrThrow({ where: { id: q.id } }))
          .publishedRevision,
      ).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Timetable and expected work (SA59, SA95); no pay or attendance data (SA60)
  // -------------------------------------------------------------------------

  describe('timetable, expected work and the accounting boundary', () => {
    it('SA59, SA95: each Salah slot duty is its own expected segment; the office duty is another assignment’s; an unstaffed slot yields no expected work', async () => {
      const masjid = await s.program(owner, `Synthetic Gap Masjid ${uniq()}`);
      const office = await s.program(owner, `Synthetic Gap Office ${uniq()}`);
      const imam = await t.imamPerson(owner);
      const e = await s.engagement(owner, imam, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const salahAssignment = (
        await s.assignment(owner, e.id, {
          positionId: position,
          programId: masjid,
          startDate: d(-30),
        })
      ).id;
      const officeAssignment = (
        await s.assignment(owner, e.id, {
          positionId: position,
          programId: office,
          startDate: d(-30),
        })
      ).id;
      const date = d(26);
      const series = [
        ['salah:fajr', '06:00', '06:30'],
        ['salah:dhuhr', '13:15', '13:45'],
        ['salah:asr', '15:30', '16:00'],
      ] as const;
      const saved = await t.save(owner, {
        programId: masjid,
        from: date,
        to: date,
        cells: series.map(([seriesKey, from, to]) => ({
          localDate: date,
          seriesKey,
          localStartTime: from,
          localEndTime: to,
          holders: [{ assignmentId: salahAssignment }],
        })),
      });
      expect(saved.summary).toMatchObject({ slotsCreated: 3, holdersAdded: 3 });
      const officeDuty = await duty(officeAssignment, date, '09:00', '12:00', {
        label: 'Synthetic office hours',
      });
      await published(owner, masjid, date);
      await published(owner, office, date);
      const seg = await segments(owner, imam, date);
      expect(seg.items).toHaveLength(4);
      const salah = seg.items.filter((i) => i.slotId !== null);
      expect(salah).toHaveLength(3);
      expect(new Set(salah.map((i) => i.occurrenceId)).size).toBe(3);
      expect(new Set(salah.map((i) => i.slotId)).size).toBe(3);
      expect(salah.every((i) => i.assignmentId === salahAssignment && i.role === 'ORIGINAL')).toBe(
        true,
      );
      const labels = await Promise.all(
        salah.map(async (i) => (await occurrence(owner, i.occurrenceId)).label),
      );
      expect(labels.sort()).toEqual(['salah:asr', 'salah:dhuhr', 'salah:fajr']);
      const officeSeg = seg.items.filter((i) => i.slotId === null);
      expect(officeSeg).toMatchObject([
        { occurrenceId: officeDuty.id, assignmentId: officeAssignment, programId: office },
      ]);

      // SA95: removing the holders leaves the slot unstaffed; once published, no expected work
      // remains for it (the slot itself carries none).
      const asrSlot = saved.cells.find((c) => c.seriesKey === 'salah:asr')?.slotId as string;
      const unstaffed = await t.save(owner, {
        programId: masjid,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:asr',
            localStartTime: '15:30',
            localEndTime: '16:00',
            holders: [],
          },
        ],
      });
      expect(unstaffed.cells[0]?.slotId).toBe(asrSlot);
      await published(owner, masjid, date);
      const grid = timetableResponseSchema.parse(
        s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/series/timetable?programId=${masjid}&from=${date}&to=${date}`,
          ),
          200,
        ).body,
      );
      expect(grid.slots.find((x) => x.slotId === asrSlot)).toMatchObject({ unstaffed: true });
      const after = await segments(owner, imam, date);
      expect(after.items.map((i) => i.slotId)).not.toContain(asrSlot);
      expect(after.items).toHaveLength(3);
      expect(
        await prisma.shiftOccurrence.count({
          where: {
            slotId: asrSlot,
            OR: [{ status: { not: 'CANCELLED' } }, { publishedLive: true }],
          },
        }),
      ).toBe(0);
    });

    it('SA60: no Phase 3 table or response carries attendance, hours worked, rates or amounts', async () => {
      const columns = await prisma.$queryRaw<{ t: string; c: string }[]>`
        SELECT table_name AS t, column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public' AND (table_name LIKE 'shift\\_%' OR table_name LIKE 'schedule\\_%'
          OR table_name LIKE 'responsibility\\_%' OR table_name LIKE 'overlap\\_%'
          OR table_name LIKE 'coverage\\_%' OR table_name = 'notifications'
          OR table_name LIKE 'scheduling\\_%' OR table_name LIKE 'eligibility\\_%')`;
      const tables = new Set(columns.map((x) => x.t));
      for (const expected of [
        'shift_occurrences',
        'schedule_templates',
        'schedule_publications',
        'responsibility_slots',
        'coverage_assignments',
        'coverage_requirements',
        'overlap_authorizations',
        'notifications',
        'schedule_impact_resolutions',
      ]) {
        expect(tables).toContain(expected);
      }
      const forbidden =
        /(^|_)(rate|rates|amount|amounts|hour|hours|hourly|worked|attendance|presence|present|clock|wage|wages|earning|earnings|salary|compensation|payroll|payable|cost)(_|$)/;
      expect(columns.filter((x) => forbidden.test(x.c)).map((x) => `${x.t}.${x.c}`)).toEqual([]);

      // Representative Phase 3 responses: no key names such a value.
      const cw = await coverWorld();
      const holder = await employeeOf(cw.holder.person);
      const date = d(27);
      const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
      const pub = await published(owner, cw.program, date);
      const q = await coverageRequest(o.id, { releaseState: 'RELEASED' });
      const c = await cover(q.id, {
        substituteAssignmentId: cw.sub.assignment,
        localStartTime: '08:30',
        localEndTime: '10:00',
      });
      await published(owner, cw.program, date);
      const bodies: unknown[] = [
        pub,
        q,
        c,
        await occurrence(owner, o.id),
        await preview(owner, cw.program, date),
        await segments(owner, cw.holder.person, date),
        s.ok(await s.call(holder, 'get', `/me/schedule?from=${date}&to=${date}`), 200).body,
        s.ok(await s.call(holder, 'get', '/me/notifications'), 200).body,
        s.ok(await s.call(owner, 'get', `/schedules/occurrences/${o.id}/revisions`), 200).body,
        s.ok(
          await s.call(
            owner,
            'get',
            `/assignments/${cw.holder.assignment}/schedule-impact?change=END&date=${d(1)}`,
          ),
          200,
        ).body,
      ];
      const keys = new Set<string>();
      const walk = (v: unknown) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v !== null && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) {
            keys.add(k);
            walk(x);
          }
        }
      };
      bodies.forEach(walk);
      expect(keys.size).toBeGreaterThan(40);
      const words = (k: string) =>
        k
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .split('_');
      // Batch 4.5B-1 (OPEN-DECISIONS §0j Q9, approved): the impact preview's informational
      // count of attendance Person-days a change would recompute. A count of days only: no
      // attendance record, hours, rates, amounts or identities cross into Phase 3 responses.
      const approved = new Set(['attendanceDaysAffected']);
      const bad = [...keys].filter(
        (k) => !approved.has(k) && words(k).some((x) => forbidden.test(x)),
      );
      expect(bad).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Concurrency (SA81 I3–I5 raw races; SA83 deadlock count)
  // -------------------------------------------------------------------------

  describe('concurrency', () => {
    const RUNS = Number(process.env.SCHEDULE_T1_RUNS ?? 200);
    const BUDGET_MS = 60_000;

    const deadlocks = async () =>
      Number(
        (
          await prisma.$queryRaw<{ n: string }[]>`
            SELECT deadlocks::text AS n FROM pg_stat_database WHERE datname = current_database()`
        )[0]?.n,
      );
    /** Backends flush their statistics within PGSTAT_IDLE_INTERVAL (10 s) of going idle. */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 11_000));

    it('SA83: a burst of conflicting service-path edits and publications causes no deadlock (pg_stat_database delta 0)', async () => {
      const a = await fresh();
      const b = await fresh();
      const e = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      const second = (
        await s.assignment(owner, e.engagementId, {
          positionId: await s.position(owner, `Second ${uniq()}`),
          programId: program,
          startDate: '2026-01-01',
        })
      ).id;
      const tpl = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5],
        startDate: d(31),
        endDate: d(60),
        localStartTime: '08:00',
        localEndTime: '09:00',
      });
      await activate(owner, tpl.template.id);
      const others = await Promise.all([1, 2, 3].map((n) => duty(b.assignment, d(30 + n))));
      const publishers = [owner, admin, clockActor];
      await settle();
      const before = await deadlocks();
      const codes: string[] = [];
      const previewStatuses: number[] = [];
      const codeOf = (res: request.Response) =>
        res.status >= 400
          ? `${res.status}:${(JSON.parse(res.text) as { code?: string }).code ?? ''}`
          : String(res.status);
      for (let round = 0; round < 3; round++) {
        const duties = await prisma.shiftOccurrence.findMany({
          where: { templateId: tpl.template.id, status: { not: 'CANCELLED' } },
          take: 6,
          orderBy: { localDate: 'desc' },
        });
        // P38C-L2: every publisher reviews both ranges first, one preview after another (two
        // previews of one user at once are refused by the per-user preview limit); then the
        // edits and all six publications race.
        const { reviewed, statuses } = await reviewInSequence(
          s,
          [
            [d(31), d(60)],
            [d(31), d(33)],
          ].flatMap(([from, to]) =>
            publishers.map((actor) => ({
              actor,
              body: ackUndeliverable({ programId: program, from, to }),
            })),
          ),
        );
        previewStatuses.push(...statuses);
        const calls: Promise<request.Response>[] = [
          s.call(owner, 'patch', `/schedules/templates/${tpl.template.id}`, {
            version: await s.version('template', tpl.template.id),
            localEndTime: round % 2 === 0 ? '09:30' : '09:00',
            reason: 'Synthetic concurrent edit',
          }),
          ...duties.map((x) =>
            s.call(owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
              reasonCategory: 'SCHEDULE_CHANGE',
              version: x.version,
              reason: 'Synthetic concurrent cancel',
            }),
          ),
          ...duties.slice(0, 3).map((x) =>
            s.call(admin, 'patch', `/schedules/occurrences/${x.id}`, {
              version: x.version,
              localStartTime: '07:30',
              reason: 'Synthetic concurrent edit',
            }),
          ),
          ...[1, 2, 3].map((n) =>
            s.call(owner, 'post', '/schedules/occurrences', {
              assignmentId: second,
              localDate: d(31 + round * 4 + n),
              localStartTime: '08:00',
              localEndTime: '09:00',
              reason: 'Synthetic concurrent create',
            }),
          ),
          ...others.map((x) =>
            s.call(admin, 'patch', `/schedules/occurrences/${x.id}`, {
              version: x.version,
              localEndTime: round % 2 === 0 ? '10:30' : '10:00',
              reason: 'Synthetic concurrent edit',
            }),
          ),
          ...reviewed.map(({ actor, body }) =>
            s.call(actor, 'post', '/schedules/publications', body, randomUUID()),
          ),
        ];
        codes.push(...(await Promise.all(calls)).map(codeOf));
        for (const x of others) x.version = await s.version('occurrence', x.id);
      }
      expect(codes.filter((c) => c.startsWith('5'))).toEqual([]);
      // Every review was a real preview: none refused by the preview limit.
      expect(previewStatuses).toEqual(Array(18).fill(200));
      process.stdout.write(
        `SA83 burst outcomes: ${JSON.stringify(
          codes.reduce<Record<string, number>>((m, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {}),
        )}\n`,
      );
      await settle();
      const after = await deadlocks();
      expect({ before, after, delta: after - before }).toEqual({ before, after: before, delta: 0 });
      expect(await s.violations()).toEqual([]);
    }, 120_000);

    describe('SA81: raw-SQL races for I3, I4 and I5 (exactly one commits every lap)', () => {
      let ra: pg.Client;
      let rb: pg.Client;

      beforeAll(async () => {
        ra = await connectForRaces();
        rb = await connectForRaces();
      });

      afterAll(async () => {
        await ra?.end();
        await rb?.end();
      });

      /** Two transactions reach COMMIT together (randomized order). */
      async function race(
        first: (c: pg.Client) => Promise<void>,
        second: (c: pg.Client) => Promise<void>,
      ) {
        const meet = barrier(2);
        return Promise.all([
          attempt(ra, first, async () => {
            await meet();
            await jitter();
          }),
          attempt(rb, second, async () => {
            await meet();
            await jitter();
          }),
        ]);
      }

      /** Lap `i`: the one-minute window [08:30 + i, 08:31 + i) of a 08:30–15:30 duty. */
      const windowOf = (base: Date, i: number) => ({
        start: new Date(base.getTime() + i * 60_000),
        end: new Date(base.getTime() + (i + 1) * 60_000),
      });

      async function insertRequest(
        c: pg.Client,
        occurrenceId: string,
        win: { start: Date; end: Date },
      ) {
        const id = randomUUID();
        await c.query(
          `INSERT INTO coverage_requirements (id, occurrence_id, program_id, holder_assignment_id,
             holder_person_id, start_at, end_at, reason_category, release_state, updated_at)
           SELECT $1::uuid, o.id, o.program_id, o.assignment_id, o.person_id, $3, $4, 'OTHER',
                  'EXPLORING', now()
           FROM shift_occurrences o WHERE o.id = $2::uuid`,
          [id, occurrenceId, win.start, win.end],
        );
        await c.query(
          `INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
             start_at, end_at, reason_category, release_state, self_prepared, change_reason)
           SELECT id, 1, occurrence_id, start_at, end_at, reason_category, release_state, false,
                  'CREATED'
           FROM coverage_requirements WHERE id = $1::uuid`,
          [id],
        );
      }

      async function insertCoverage(
        c: pg.Client,
        requirementId: string,
        substitute: { assignment: string; person: string },
        win: { start: Date; end: Date },
      ) {
        const id = randomUUID();
        await c.query(
          `INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
             holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
             pay_arrangement, status, updated_at)
           SELECT $1::uuid, q.id, q.occurrence_id, q.program_id, q.holder_person_id, $3::uuid,
                  $4::uuid, $5, $6, 'SEPARATELY_PAID', 'DRAFT', now()
           FROM coverage_requirements q WHERE q.id = $2::uuid`,
          [id, requirementId, substitute.assignment, substitute.person, win.start, win.end],
        );
        await c.query(
          `INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
             substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
             status, self_prepared, change_reason)
           SELECT id, 1, requirement_id, substitute_assignment_id, substitute_person_id,
                  start_at, end_at, pay_arrangement, status, false, 'CREATED'
           FROM coverage_assignments WHERE id = $1::uuid`,
          [id],
        );
      }

      /** Runs laps until RUNS or the time budget; returns the number of laps run. */
      async function laps(
        label: string,
        lap: (i: number) => Promise<Awaited<ReturnType<typeof race>>>,
        constraint: RegExp,
      ) {
        const started = performance.now();
        let run = 0;
        const codes: Record<string, number> = {};
        for (; run < RUNS && performance.now() - started < BUDGET_MS; run++) {
          const [x, y] = await lap(run);
          expect({ run, committed: [x, y].filter((r) => r.ok).length }).toEqual({
            run,
            committed: 1,
          });
          const failed = [x, y].find((r) => !r.ok);
          const code = failed && !failed.ok ? failed.code : null;
          expect(['23P01', '40P01']).toContain(code);
          if (failed && !failed.ok && code === '23P01') expect(failed.message).toMatch(constraint);
          codes[code ?? 'none'] = (codes[code ?? 'none'] ?? 0) + 1;
        }
        const ms = Math.round(performance.now() - started);
        process.stdout.write(
          `SA81 ${label}: ${run} laps in ${ms} ms, losers ${JSON.stringify(codes)}\n`,
        );
        expect(await s.violations()).toEqual([]);
        return run;
      }

      it(`SA81 I3: concurrent overlapping requests on one duty — exactly one commits (up to ${RUNS} laps)`, async () => {
        const cw = await coverWorld();
        const date = d(28);
        const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
        await published(owner, cw.program, date);
        const base = new Date(o.startAt);
        const run = await laps(
          'I3',
          (i) =>
            race(
              (c) => insertRequest(c, o.id, windowOf(base, i)),
              (c) => insertRequest(c, o.id, windowOf(base, i)),
            ),
          /coverage_requirements_no_overlap/,
        );
        expect(run).toBeGreaterThanOrEqual(50);
        expect(await prisma.coverageRequirement.count({ where: { occurrenceId: o.id } })).toBe(run);
      }, 120_000);

      it(`SA81 I4: concurrent overlapping coverage within one request — exactly one commits (up to ${RUNS} laps)`, async () => {
        const cw = await coverWorld();
        const sub2 = await fresh({
          programId: cw.program,
          engagement: 'TEMPORARY_PAID',
          kind: 'SUPPLY_POOL',
        });
        const date = d(29);
        const o = await duty(cw.holder.assignment, date, '08:30', '15:30');
        await published(owner, cw.program, date);
        const q = await coverageRequest(o.id, { releaseState: 'RELEASED' });
        const base = new Date(o.startAt);
        const run = await laps(
          'I4',
          (i) =>
            race(
              (c) => insertCoverage(c, q.id, cw.sub, windowOf(base, i)),
              (c) => insertCoverage(c, q.id, sub2, windowOf(base, i)),
            ),
          /coverage_assignments_requirement_no_overlap/,
        );
        expect(run).toBeGreaterThanOrEqual(50);
        expect(await prisma.coverageAssignment.count({ where: { requirementId: q.id } })).toBe(run);
      }, 120_000);

      it(`SA81 I5: one substitute assignment booked twice at once — exactly one commits (up to ${RUNS} laps)`, async () => {
        const cw = await coverWorld();
        const holder2 = await fresh({ programId: cw.program });
        const date = d(30);
        const o1 = await duty(cw.holder.assignment, date, '08:30', '15:30');
        const o2 = await duty(holder2.assignment, date, '08:30', '15:30');
        await published(owner, cw.program, date);
        const q1 = await coverageRequest(o1.id, { releaseState: 'RELEASED' });
        const q2 = await coverageRequest(o2.id, { releaseState: 'RELEASED' });
        const base = new Date(o1.startAt);
        const run = await laps(
          'I5',
          (i) =>
            race(
              (c) => insertCoverage(c, q1.id, cw.sub, windowOf(base, i)),
              (c) => insertCoverage(c, q2.id, cw.sub, windowOf(base, i)),
            ),
          /coverage_assignments_substitute_no_overlap/,
        );
        expect(run).toBeGreaterThanOrEqual(50);
        expect(
          await prisma.coverageAssignment.count({
            where: { substituteAssignmentId: cw.sub.assignment },
          }),
        ).toBe(run);
      }, 120_000);
    });
  });

  // -------------------------------------------------------------------------
  // SA79: no other eligible publisher (scratch database: the shared one always has Owners)
  // -------------------------------------------------------------------------

  it('SA79: with no other eligible publisher the preview says so, publication is refused and the items stay pending', async () => {
    const scratch = await createScratchDatabase('gaps');
    const solo = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    try {
      const x = scheduleClient(solo);
      const soleOwner = await actorWith(solo, ['OWNER'], 'Synthetic Sole Owner');
      const programId = await x.program(soleOwner, `Synthetic Solo ${uniq()}`);
      const positionId = await x.position(soleOwner, `Teacher ${uniq()}`);
      const p = (
        x.ok(
          await x.call(soleOwner, 'post', '/people', {
            employeeId: nextEmployeeId(),
            legalGivenNames: `Synthetic ${uniq()}`,
            legalFamilyName: `Solo ${uniq()}`,
            ageCategory: 'KNOWN_ADULT',
          }),
          201,
        ).body as { id: string }
      ).id;
      const e = await x.engagement(soleOwner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const asg = await x.assignment(soleOwner, e.id, {
        positionId,
        programId,
        startDate: d(-30),
      });
      const own = await x.duty(soleOwner, {
        assignmentId: asg.id,
        localDate: d(5),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const soloPrisma = solo.get(PrismaService);
      await soloPrisma.user.update({ where: { id: soleOwner.user.id }, data: { personId: p } });
      const pv = publicationPreviewSchema.parse(
        x.ok(
          await x.call(
            soleOwner,
            'get',
            `/schedules/publications/preview?programId=${programId}&from=${d(5)}&to=${d(5)}`,
          ),
          200,
        ).body,
      );
      expect(pv.selfInvolved).toEqual({ count: 1, otherPublisherAvailable: false });
      expect(pv.blocking).toContainEqual({
        code: 'SELF_INVOLVED',
        subjectType: 'OCCURRENCE',
        subjectId: own.id,
      });
      const body = x.problem(
        await withPreviewToken(
          x,
          soleOwner,
          ackUndeliverable({ programId, from: d(5), to: d(5) }),
        ).then((b) => x.call(soleOwner, 'post', '/schedules/publications', b, randomUUID())),
        422,
        'PUBLICATION_BLOCKED',
      );
      expect(body.publicationProblems?.map((i) => i.code)).toEqual(['SELF_INVOLVED']);
      expect(await soloPrisma.schedulePublication.count()).toBe(0);
      expect(
        await soloPrisma.shiftOccurrence.findUniqueOrThrow({ where: { id: own.id } }),
      ).toMatchObject({ status: 'DRAFT', publishedRevision: null });
      // Excluding it publishes nothing of it; it stays pending.
      const excluded = publicationSchema.parse(
        x.ok(
          await withPreviewToken(
            x,
            soleOwner,
            ackUndeliverable({ programId, from: d(5), to: d(5), excludeSelfInvolved: true }),
          ).then((b) => x.call(soleOwner, 'post', '/schedules/publications', b, randomUUID())),
          201,
        ).body,
      );
      expect(excluded.items).toEqual([]);
      expect(excluded.remainingPending).toBe(1);
      expect(
        await soloPrisma.shiftOccurrence.findUniqueOrThrow({ where: { id: own.id } }),
      ).toMatchObject({ status: 'DRAFT', publishedRevision: null });
    } finally {
      await solo.close();
      await scratch.drop();
    }
  }, 180_000);
});
