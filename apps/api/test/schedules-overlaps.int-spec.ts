import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type Overlap,
  overlapAuthorizationListResponseSchema,
  overlapAuthorizationSchema,
  overlapListResponseSchema,
  publicationPreviewSchema,
  revokeOverlapAuthorizationResponseSchema,
  shiftOccurrenceSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, grantRole } from './support/access.js';
import { movePreviewToken, scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.3: overlap detection and authorization against the real API and
 * PostgreSQL 17 (synthetic data only). SA23–SA30: School and Hifdh duties of one Person;
 * standing, temporary and one-time authorizations (O1–O4); adjacency, overnight and DST;
 * self-approval and the one-program approver; revocation; different locations; cross-program
 * leakage (S29, O3); organization-managed slots; workforce-impact successors (R4.7); and the
 * accounting boundary (no scheduled-time totals before Batch 3.5).
 */
describe('schedule overlaps and overlap authorizations (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  let school: string;
  let hifdh: string;
  let teacher: string;
  /** schedules.read/manage/publish/approve_overlap for School only. */
  let schoolApprover: Actor;
  /** schedules.read/manage/publish for School only (no approval). */
  let schoolScheduler: Actor;
  /** schedules.read for Hifdh only (no manage). */
  let hifdhReader: Actor;
  /** Reads both programs; approves only for School. */
  let halfApprover: Actor;
  /** Approves for both programs (two PROGRAM grants). */
  let bothApprover: Actor;
  let approverRole: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  let day = 3;
  const nextDay = () => d((day += 2));

  async function person(ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT') {
    const p = await s.person(w.actors.owner, ageCategory);
    const e = await s.engagement(w.actors.owner, p, {
      kind: ageCategory === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: d(-30),
    });
    const assign = async (programId: string) =>
      (
        await s.assignment(w.actors.owner, e.id, {
          positionId: teacher,
          programId,
          startDate: d(-30),
        })
      ).id;
    return { person: p, school: await assign(school), hifdh: await assign(hifdh) };
  }

  const duty = (
    assignmentId: string,
    localDate: string,
    from: string,
    to: string,
    extra: Record<string, unknown> = {},
  ) =>
    s.duty(w.actors.owner, {
      assignmentId,
      localDate,
      localStartTime: from,
      localEndTime: to,
      ...extra,
    });

  const overlaps = async (actor: Actor, query: string) =>
    overlapListResponseSchema.parse(
      s.ok(await s.call(actor, 'get', `/schedules/overlaps?${query}`), 200).body,
    ).items;

  const authorize = (actor: Actor, body: Record<string, unknown>, key?: string) =>
    s.call(
      actor,
      'post',
      '/schedules/overlap-authorizations',
      {
        compatibilityStatement: 'Synthetic: the Hifdh circle runs in the same classroom.',
        reason: 'Synthetic overlap approval',
        ...body,
      },
      key,
    );

  const authorized = async (actor: Actor, body: Record<string, unknown>) =>
    overlapAuthorizationSchema.parse(s.ok(await authorize(actor, body), 201).body);

  const revoke = (actor: Actor, id: string, version: number) =>
    s.call(actor, 'post', `/schedules/overlap-authorizations/${id}/revoke`, {
      version,
      reason: 'Synthetic revocation',
    });

  const publish = (actor: Actor, programId: string, from: string, to: string, extra = {}) =>
    withPreviewToken(s, actor, ackUndeliverable({ programId, from, to, ...extra })).then((body) =>
      s.call(actor, 'post', '/schedules/publications', body, randomUUID()),
    );

  const preview = async (actor: Actor, programId: string, from: string, to: string) =>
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

  const problems = (res: { text: string }) =>
    (
      JSON.parse(res.text) as {
        publicationProblems?: { code: string; subjectType: string; subjectId: string }[];
      }
    ).publicationProblems ?? [];

  const mine = (items: Overlap[], personId: string) => items.filter((o) => o.personId === personId);

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    t = timetableClient(app);
    w = await buildScopedWorld(app, today);
    school = await s.program(w.actors.owner, `Synthetic School ${s.letters()}`);
    hifdh = await s.program(w.actors.owner, `Synthetic Hifdh ${s.letters()}`);
    teacher = await s.position(w.actors.owner, `Teacher ${s.letters()}`);
    approverRole = await customRole(
      app,
      'Overlap approver',
      [
        'schedules.read',
        'schedules.manage',
        'schedules.publish',
        'schedules.approve_overlap',
        'workforce.read',
      ],
      ['PROGRAM'],
    );
    const schedulerRole = await customRole(
      app,
      'Program scheduler',
      ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
      ['PROGRAM'],
    );
    const readerRole = await customRole(app, 'Schedule reader', ['schedules.read'], ['PROGRAM']);
    schoolApprover = await scopedActor(
      app,
      'Synthetic School Approver',
      approverRole,
      'PROGRAM',
      school,
    );
    schoolScheduler = await scopedActor(
      app,
      'Synthetic School Scheduler',
      schedulerRole,
      'PROGRAM',
      school,
    );
    hifdhReader = await scopedActor(app, 'Synthetic Hifdh Reader', readerRole, 'PROGRAM', hifdh);
    halfApprover = await scopedActor(
      app,
      'Synthetic Half Approver',
      approverRole,
      'PROGRAM',
      school,
    );
    await grantRole(app, halfApprover.user.id, { id: readerRole }, 'PROGRAM', { scopeId: hifdh });
    bothApprover = await scopedActor(
      app,
      'Synthetic Both Approver',
      approverRole,
      'PROGRAM',
      school,
    );
    await grantRole(app, bothApprover.user.id, { id: approverRole }, 'PROGRAM', { scopeId: hifdh });
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  describe('detection (SA23, SA27)', () => {
    it('flags School and Hifdh draft overlaps; adjacent duties do not overlap (half-open)', async () => {
      const p = await person();
      const date = nextDay();
      const x = await duty(p.school, date, '09:00', '12:00', { label: 'Synthetic Grade 4' });
      const y = await duty(p.hifdh, date, '11:00', '13:00', { label: 'Synthetic Hifdh circle' });
      // Touches the School duty at 09:00 (half-open intervals: adjacent, not overlapping).
      await duty(p.hifdh, date, '08:00', '09:00');
      const items = mine(
        await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
        p.person,
      );
      expect(items).toHaveLength(1);
      const o = items[0] as Overlap;
      expect(o.status).toBe('UNAUTHORIZED');
      expect(o.view).toBe('WORKING');
      expect(o.authorizationId).toBeNull();
      expect([o.a, o.b].map((side) => side.visibility)).toEqual(['FULL', 'FULL']);
      const ids = [o.a, o.b].map((side) => (side.visibility === 'FULL' ? side.occurrenceId : ''));
      expect(ids.sort()).toEqual([x.id, y.id].sort());
      expect(new Date(o.overlapEndAt).getTime() - new Date(o.overlapStartAt).getTime()).toBe(
        60 * 60 * 1000,
      );
      // Nothing is published yet.
      expect(
        await overlaps(
          w.actors.owner,
          `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`,
        ),
      ).toEqual([]);
      expect(
        mine(await overlaps(w.actors.owner, `from=${date}&to=${date}&status=AUTHORIZED`), p.person),
      ).toEqual([]);
    });

    it('detects an overnight duty overlapping the next morning, and DST-correct instants (SA27)', async () => {
      const p = await person();
      const date = nextDay();
      const night = await duty(p.school, date, '22:00', '06:00', { endDayOffset: 1 });
      const morning = await duty(p.hifdh, addDays(date, 1), '05:00', '07:00');
      const items = mine(
        await overlaps(
          w.actors.owner,
          `from=${addDays(date, 1)}&to=${addDays(date, 1)}&personId=${p.person}`,
        ),
        p.person,
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.overlapStartAt).toBe(morning.startAt);
      expect(items[0]?.overlapEndAt).toBe(night.endAt);
      // A TEMPORARY authorization covering only the night's date does not cover the morning
      // duty's date: both attribution dates must be within the range.
      await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'TEMPORARY',
        validFrom: date,
        validTo: date,
      });
      expect(
        mine(
          await overlaps(
            w.actors.owner,
            `from=${date}&to=${addDays(date, 1)}&personId=${p.person}`,
          ),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['UNAUTHORIZED']);
    });

    it('compares real instants across the spring DST transition (SA27)', async () => {
      // 2027-03-14 America/Toronto: 02:00 EST jumps to 03:00 EDT.
      const dst = '2027-03-14';
      const p = await person();
      // 01:00 EST (06:00Z) – 03:00 EDT (07:00Z) is one real hour; 03:00–04:00 EDT is adjacent.
      await duty(p.school, dst, '01:00', '03:00');
      await duty(p.hifdh, dst, '03:00', '04:00');
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${dst}&to=${dst}&personId=${p.person}`),
          p.person,
        ),
      ).toEqual([]);
      const q = await person();
      await duty(q.school, dst, '01:00', '03:30');
      await duty(q.hifdh, dst, '03:00', '04:00');
      const items = mine(
        await overlaps(w.actors.owner, `from=${dst}&to=${dst}&personId=${q.person}`),
        q.person,
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.overlapStartAt).toBe('2027-03-14T07:00:00.000Z');
      expect(items[0]?.overlapEndAt).toBe('2027-03-14T07:30:00.000Z');
    });
  });

  describe('publication gate (SA23, SA24, SA29, SA30)', () => {
    it('blocks publication of an unauthorized overlap, without naming the other side', async () => {
      const p = await person();
      const date = nextDay();
      const x = await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      // Publishing Hifdh first is fine (no published School duty yet).
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      const pv = await preview(schoolScheduler, school, date, date);
      expect(pv.blocking).toContainEqual({
        code: 'OVERLAP_UNAUTHORIZED',
        subjectType: 'OCCURRENCE',
        subjectId: x.id,
      });
      const res = await publish(schoolScheduler, school, date, date);
      s.problem(res, 422, 'PUBLICATION_BLOCKED');
      const blocked = problems(res).filter((q) => q.code === 'OVERLAP_UNAUTHORIZED');
      expect(blocked).toEqual([
        { code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: x.id },
      ]);
      expect(res.text).not.toContain(p.hifdh);
      expect(res.text).not.toContain(hifdh);
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } });
      expect(row.publishedRevision).toBeNull();
    });

    it('a STANDING authorization permits publication; a duplicate is refused (SA24, O4)', async () => {
      const p = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      const before = await prisma.$queryRaw`
        SELECT id, start_at, end_at, revision FROM shift_occurrences
        WHERE person_id = ${p.person}::uuid ORDER BY id`;
      const a = await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.hifdh,
        assignmentBId: p.school,
        kind: 'STANDING',
      });
      expect(a).toMatchObject({
        kind: 'STANDING',
        state: 'ACTIVE',
        approverScope: 'ORGANIZATION',
        version: 1,
      });
      expect([a.assignmentAId, a.assignmentBId]).toEqual([p.school, p.hifdh].sort());
      // Accounting boundary: an authorization changes no duty (no totals until Batch 3.5).
      expect(
        await prisma.$queryRaw`SELECT id, start_at, end_at, revision FROM shift_occurrences
          WHERE person_id = ${p.person}::uuid ORDER BY id`,
      ).toEqual(before);
      // Never a silent publication.
      expect(
        await prisma.shiftOccurrence.count({
          where: { personId: p.person, publishedRevision: { not: null } },
        }),
      ).toBe(0);
      const items = mine(
        await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
        p.person,
      );
      expect(items.map((o) => [o.status, o.authorizationId])).toEqual([['AUTHORIZED', a.id]]);
      s.ok(await publish(schoolScheduler, school, date, date), 201);
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      const pub = mine(
        await overlaps(
          w.actors.owner,
          `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`,
        ),
        p.person,
      );
      expect(pub.map((o) => o.status)).toEqual(['AUTHORIZED']);
      s.problem(
        await authorize(w.actors.owner, {
          personId: p.person,
          assignmentAId: p.school,
          assignmentBId: p.hifdh,
          kind: 'STANDING',
        }),
        409,
        'CONFLICT',
      );
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'schedule.overlap.authorized', subjectId: a.id },
      });
      expect(audit.outcome).toBe('SUCCESS');
      const list = overlapAuthorizationListResponseSchema.parse(
        s.ok(
          await s.call(
            w.actors.owner,
            'get',
            `/schedules/overlap-authorizations?personId=${p.person}`,
          ),
          200,
        ).body,
      );
      expect(list.items.map((i) => i.id)).toEqual([a.id]);
    });

    it('TEMPORARY covers only its dates; overlapping ranges are refused; past ranges invalid (SA25, O4)', async () => {
      const p = await person();
      const inside = nextDay();
      const outside = addDays(inside, 1);
      await duty(p.school, inside, '09:00', '12:00');
      await duty(p.hifdh, inside, '11:00', '13:00');
      await duty(p.school, outside, '09:00', '12:00');
      await duty(p.hifdh, outside, '11:00', '13:00');
      s.problem(
        await authorize(w.actors.owner, {
          personId: p.person,
          assignmentAId: p.school,
          assignmentBId: p.hifdh,
          kind: 'TEMPORARY',
          validFrom: d(-5),
          validTo: d(-1),
        }),
        400,
        'VALIDATION_FAILED',
      );
      const a = await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'TEMPORARY',
        validFrom: inside,
        validTo: inside,
      });
      const statuses = mine(
        await overlaps(w.actors.owner, `from=${inside}&to=${outside}&personId=${p.person}`),
        p.person,
      ).map((o) => [o.status, o.authorizationId]);
      expect(statuses).toEqual([
        ['AUTHORIZED', a.id],
        ['UNAUTHORIZED', null],
      ]);
      s.problem(
        await authorize(w.actors.owner, {
          personId: p.person,
          assignmentAId: p.school,
          assignmentBId: p.hifdh,
          kind: 'TEMPORARY',
          validFrom: inside,
          validTo: outside,
        }),
        409,
        'CONFLICT',
      );
      await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'TEMPORARY',
        validFrom: outside,
        validTo: outside,
      });
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${inside}&to=${outside}&personId=${p.person}`),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['AUTHORIZED', 'AUTHORIZED']);
    });

    it('ONE_TIME binds to the approved intervals: an edit beyond them blocks again (SA26, O1)', async () => {
      const p = await person();
      const date = nextDay();
      const x = await duty(p.school, date, '09:00', '12:00');
      const y = await duty(p.hifdh, date, '11:00', '13:00');
      s.problem(
        await authorize(w.actors.owner, {
          personId: p.person,
          assignmentAId: p.school,
          assignmentBId: p.hifdh,
          kind: 'ONE_TIME',
          occurrenceIds: [x.id, (await duty(p.school, addDays(date, 1), '09:00', '10:00')).id],
        }),
        400,
        'VALIDATION_FAILED',
      );
      const a = await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'ONE_TIME',
        occurrenceIds: [x.id, y.id],
      });
      expect(a.occurrences.map((o) => o.occurrenceId).sort()).toEqual([x.id, y.id].sort());
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['AUTHORIZED']);
      // Shrinking within the approved interval keeps it covered.
      const shrunk = shiftOccurrenceSchema.parse(
        s.ok(
          await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${y.id}`, {
            version: y.version,
            localStartTime: '11:30',
            reason: 'Synthetic shorter circle',
          }),
          200,
        ).body,
      );
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['AUTHORIZED']);
      // Extending beyond it is no longer covered: publication is blocked again.
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${y.id}`, {
          version: shrunk.version,
          localStartTime: '10:00',
          reason: 'Synthetic longer circle',
        }),
        200,
      );
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['UNAUTHORIZED']);
      s.ok(await publish(w.actors.owner, school, date, date), 201);
      const res = await publish(w.actors.owner, hifdh, date, date);
      s.problem(res, 422, 'PUBLICATION_BLOCKED');
      expect(problems(res).map((q) => [q.code, q.subjectId])).toEqual([
        ['OVERLAP_UNAUTHORIZED', y.id],
      ]);
    });

    it('revocation lists affected future published overlaps; later publication is blocked; history is unchanged (SA29)', async () => {
      const p = await person();
      const date = nextDay();
      const x = await duty(p.school, date, '09:00', '12:00');
      const y = await duty(p.hifdh, date, '11:00', '13:00');
      const a = await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'STANDING',
      });
      s.ok(await publish(w.actors.owner, school, date, date), 201);
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      const published = await prisma.$queryRaw`
        SELECT id, published_revision, published_start_at, published_end_at FROM shift_occurrences
        WHERE person_id = ${p.person}::uuid ORDER BY id`;
      s.problem(await revoke(w.actors.owner, a.id, 7), 409, 'CONFLICT');
      const r = revokeOverlapAuthorizationResponseSchema.parse(
        s.ok(await revoke(w.actors.owner, a.id, a.version), 200).body,
      );
      expect(r.authorization).toMatchObject({ state: 'REVOKED', version: 2 });
      expect(r.affected.count).toBe(1);
      expect(r.affected.overlaps[0]?.status).toBe('UNAUTHORIZED');
      s.problem(await revoke(w.actors.owner, a.id, 2), 409, 'CONFLICT');
      // Published history stays immutable; nothing was silently unpublished.
      expect(
        await prisma.$queryRaw`SELECT id, published_revision, published_start_at, published_end_at
          FROM shift_occurrences WHERE person_id = ${p.person}::uuid ORDER BY id`,
      ).toEqual(published);
      expect(
        mine(
          await overlaps(
            w.actors.owner,
            `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`,
          ),
          p.person,
        ).map((o) => o.status),
      ).toEqual(['UNAUTHORIZED']);
      // A later change that relied on the authorization cannot be published.
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } }))
            .version,
          label: 'Synthetic relabel',
          reason: 'Synthetic label change',
        }),
        200,
      );
      const res = await publish(w.actors.owner, school, date, date);
      s.problem(res, 422, 'PUBLICATION_BLOCKED');
      expect(problems(res).map((q) => q.subjectId)).toEqual([x.id]);
      void y;
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'schedule.overlap.revoked', subjectId: a.id },
      });
      expect(audit.details).toMatchObject({ affectedPublishedOverlaps: 1 });
    });

    it('a STANDING authorization is bound to the programs at approval: a transfer needs a new one (O2)', async () => {
      const p = await person();
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'STANDING',
      });
      const status = async () =>
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
          p.person,
        ).map((o) => o.status);
      expect(await status()).toEqual(['AUTHORIZED']);
      const other = await s.program(w.actors.owner, `Synthetic Hifdh Annex ${s.letters()}`);
      const patch = async (extra: Record<string, unknown>, key?: string) =>
        s.call(
          w.actors.owner,
          'patch',
          `/assignments/${p.hifdh}`,
          {
            programId: other,
            reason: 'Synthetic transfer',
            version: (await prisma.assignment.findUniqueOrThrow({ where: { id: p.hifdh } }))
              .version,
            ...extra,
          },
          key,
        );
      const refusal = s.problem(await patch({}), 409, 'SCHEDULE_IMPACT');
      s.ok(
        await patch(
          {
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      // Same pair of assignments, but the Hifdh duty is now in another program.
      expect(await status()).toEqual(['UNAUTHORIZED']);
      // Review L2: a reader of School and the new program does not inherit the authorization
      // recorded for Hifdh (list and revoke agree); the organization still sees it.
      const readerRole = await customRole(
        app,
        'Two-program reader',
        ['schedules.read', 'schedules.approve_overlap'],
        ['PROGRAM'],
      );
      const newReader = await scopedActor(
        app,
        'Synthetic New-Program Reader',
        readerRole,
        'PROGRAM',
        school,
      );
      await grantRole(app, newReader.user.id, { id: readerRole }, 'PROGRAM', { scopeId: other });
      const listFor = async (actor: Actor) =>
        overlapAuthorizationListResponseSchema.parse(
          s.ok(
            await s.call(actor, 'get', `/schedules/overlap-authorizations?personId=${p.person}`),
            200,
          ).body,
        ).items;
      expect(await listFor(newReader)).toEqual([]);
      const [recorded] = await listFor(w.actors.owner);
      expect(recorded?.programBId ?? recorded?.programAId).toBeDefined();
      s.problem(await revoke(newReader, recorded?.id as string, 1), 404, 'NOT_FOUND');
    });

    it('different work locations need an acknowledged warning (SA30)', async () => {
      const p = await person();
      const date = nextDay();
      const main = await s.location(w.actors.owner);
      const annex = await s.location(w.actors.owner);
      for (const [programId, loc] of [
        [school, main],
        [hifdh, annex],
      ] as const) {
        s.ok(
          await s.call(
            w.actors.owner,
            'post',
            `/organization/programs/${programId}/work-locations`,
            {
              workLocationId: loc,
              startDate: d(-1),
            },
          ),
          201,
        );
      }
      const x = await duty(p.school, date, '09:00', '12:00', { workLocationId: main });
      await duty(p.hifdh, date, '11:00', '13:00', { workLocationId: annex });
      await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'STANDING',
      });
      const items = mine(
        await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${p.person}`),
        p.person,
      );
      expect(items[0]?.differentLocations).toBe(true);
      // Nothing of School is published yet: no warning for the Hifdh duty.
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      const pv = await preview(w.actors.owner, school, date, date);
      expect(pv.warnings).toContainEqual({
        code: 'OVERLAP_DIFFERENT_LOCATIONS',
        subjectIds: [x.id],
      });
      const res = await publish(w.actors.owner, school, date, date);
      s.problem(res, 409, 'WARNINGS_UNACKNOWLEDGED');
      s.ok(
        await publish(w.actors.owner, school, date, date, {
          acknowledgeWarnings: ['OVERLAP_DIFFERENT_LOCATIONS'],
        }),
        201,
      );
    });
  });

  describe('approval authority and safeguarding (SA28, S10)', () => {
    it('refuses self-approval (the subject Person) in the API and the database', async () => {
      const p = await person();
      // An approver covering both programs whose account is linked to the subject Person.
      const admin = await scopedActor(
        app,
        'Synthetic Linked Approver',
        approverRole,
        'PROGRAM',
        school,
        p.person,
      );
      await grantRole(app, admin.user.id, { id: approverRole }, 'PROGRAM', { scopeId: hifdh });
      {
        const res = await authorize(admin, {
          personId: p.person,
          assignmentAId: p.school,
          assignmentBId: p.hifdh,
          kind: 'STANDING',
        });
        s.problem(res, 403, 'FORBIDDEN');
        const audit = await prisma.auditEvent.findFirstOrThrow({
          where: { action: 'access.escalation_blocked', actorUserId: admin.user.id },
          orderBy: { occurredAt: 'desc' },
        });
        expect(audit.details).toMatchObject({ reason: 'self_overlap_approval' });
        await expect(
          prisma.$executeRaw`
            INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
              program_a_id, program_b_id, kind, compatibility_statement, reason, approver_scope,
              approved_by_id)
            SELECT gen_random_uuid(), ${p.person}::uuid, a.id, b.id, a.program_id, b.program_id,
                   'STANDING', 'x', 'y', 'PROGRAM', ${admin.user.id}::uuid
            FROM assignments a, assignments b
            WHERE a.id = least(${p.school}::uuid, ${p.hifdh}::uuid)
              AND b.id = greatest(${p.school}::uuid, ${p.hifdh}::uuid)`,
        ).rejects.toThrow(/overlap_authorization_self/);
      }
      expect(await prisma.overlapAuthorization.count({ where: { personId: p.person } })).toBe(0);
    });

    it('an approver covering only one program cannot approve or see the other side', async () => {
      const p = await person();
      const body = {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'STANDING',
      };
      // Cannot see the Hifdh assignment: indistinguishable from a missing one.
      const notFound = s.problem(await authorize(schoolApprover, body), 404, 'NOT_FOUND');
      const missing = s.problem(
        await authorize(schoolApprover, { ...body, assignmentBId: randomUUID() }),
        404,
        'NOT_FOUND',
      );
      expect(notFound.detail).toBe(missing.detail);
      // Can see both, approves only for School.
      s.problem(await authorize(halfApprover, body), 403, 'FORBIDDEN');
      const denied = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'access.denied', actorUserId: halfApprover.user.id },
        orderBy: { occurredAt: 'desc' },
      });
      expect(denied.details).toMatchObject({ where: 'overlap:both_programs' });
      // A scheduler without approve_overlap is refused at the guard.
      s.problem(await authorize(schoolScheduler, body), 403, 'FORBIDDEN');
      // Covering both programs (two PROGRAM grants) approves, at PROGRAM scope.
      const a = await authorized(bothApprover, body);
      expect(a.approverScope).toBe('PROGRAM');
      expect(a).toMatchObject({ approvalDetails: 'FULL', approvedById: bothApprover.user.id });
      // Owner acceptance review: ordinary readers see status and scheduling information, not
      // the approval metadata (statement, reason, approver/revoker identities).
      const readerRole = await customRole(
        app,
        'Two-program reader',
        ['schedules.read'],
        ['PROGRAM'],
      );
      const reader = await scopedActor(
        app,
        'Synthetic Two-Program Reader',
        readerRole,
        'PROGRAM',
        school,
      );
      await grantRole(app, reader.user.id, { id: readerRole }, 'PROGRAM', { scopeId: hifdh });
      const listed = async (actor: Actor) =>
        overlapAuthorizationListResponseSchema
          .parse(
            s.ok(
              await s.call(actor, 'get', `/schedules/overlap-authorizations?personId=${p.person}`),
              200,
            ).body,
          )
          .items.find((i) => i.id === a.id);
      for (const actor of [reader, halfApprover]) {
        const seen = await listed(actor);
        expect(seen).toMatchObject({
          id: a.id,
          state: 'ACTIVE',
          kind: 'STANDING',
          approverScope: 'PROGRAM',
          approvalDetails: 'WITHHELD',
          compatibilityStatement: null,
          reason: null,
          approvedById: null,
          revokedById: null,
          revokeReason: null,
        });
        expect(JSON.stringify(seen)).not.toContain(bothApprover.user.id);
        expect(JSON.stringify(seen)).not.toContain('Synthetic overlap approval');
      }
      for (const actor of [bothApprover, w.actors.owner]) {
        expect(await listed(actor)).toMatchObject({
          approvalDetails: 'FULL',
          reason: 'Synthetic overlap approval',
          approvedById: bothApprover.user.id,
        });
      }
      // A replayed create returns the approver's own FULL record (review L-c).
      const replayKey = randomUUID();
      const replayBody = { ...body, personId: (await person()).person };
      const replayPerson = await prisma.assignment.findMany({
        where: { personId: replayBody.personId },
        orderBy: { programId: 'asc' },
      });
      const pair = {
        ...replayBody,
        assignmentAId: replayPerson.find((x) => x.programId === school)?.id,
        assignmentBId: replayPerson.find((x) => x.programId === hifdh)?.id,
      };
      const firstCreate = s.ok(await authorize(bothApprover, pair, replayKey), 201);
      const replayed = s.ok(await authorize(bothApprover, pair, replayKey), 201);
      expect(replayed.headers['idempotency-replayed']).toBe('true');
      expect(overlapAuthorizationSchema.parse(replayed.body)).toEqual(
        overlapAuthorizationSchema.parse(firstCreate.body),
      );
      expect(overlapAuthorizationSchema.parse(replayed.body).approvalDetails).toBe('FULL');
      // The one-program approver cannot revoke it (it does not exist for them).
      s.problem(await revoke(schoolApprover, a.id, a.version), 404, 'NOT_FOUND');
      s.problem(await revoke(halfApprover, a.id, a.version), 403, 'FORBIDDEN');
      // Review L3: an organization-scope authorization is revoked only at organization scope.
      const q = await person();
      const orgAuth = await authorized(w.actors.owner, {
        personId: q.person,
        assignmentAId: q.school,
        assignmentBId: q.hifdh,
        kind: 'STANDING',
      });
      s.problem(await revoke(bothApprover, orgAuth.id, orgAuth.version), 403, 'FORBIDDEN');
      s.ok(await revoke(w.actors.owner, orgAuth.id, orgAuth.version), 200);
      // The PROGRAM-scope one may be revoked by a PROGRAM-scope approver of both programs.
      const revoked = revokeOverlapAuthorizationResponseSchema.parse(
        s.ok(await revoke(bothApprover, a.id, a.version), 200).body,
      );
      expect(revoked.authorization).toMatchObject({
        approvalDetails: 'FULL',
        revokedById: bothApprover.user.id,
        revokeReason: 'Synthetic revocation',
      });
      // Revocation metadata is withheld from ordinary readers as well (review L-c).
      for (const actor of [reader, halfApprover]) {
        const seen = await listed(actor);
        expect(seen).toMatchObject({
          state: 'REVOKED',
          approvalDetails: 'WITHHELD',
          revokedById: null,
          revokeReason: null,
        });
        expect(seen?.revokedAt).not.toBeNull();
        expect(JSON.stringify(seen)).not.toContain('Synthetic revocation');
      }
      expect(
        overlapAuthorizationListResponseSchema.parse(
          s.ok(
            await s.call(
              schoolApprover,
              'get',
              `/schedules/overlap-authorizations?personId=${p.person}`,
            ),
            200,
          ).body,
        ).items,
      ).toEqual([]);
    });

    it('age-protected Persons are invisible to approvers without workforce.read_minors', async () => {
      const m = await person('KNOWN_MINOR');
      const body = {
        personId: m.person,
        assignmentAId: m.school,
        assignmentBId: m.hifdh,
        kind: 'STANDING',
      };
      s.problem(await authorize(bothApprover, body), 404, 'NOT_FOUND');
      const date = nextDay();
      await duty(m.school, date, '09:00', '12:00');
      await duty(m.hifdh, date, '11:00', '13:00');
      expect(await overlaps(bothApprover, `from=${date}&to=${date}&personId=${m.person}`)).toEqual(
        [],
      );
      // The organization owner (read_minors) sees and may approve.
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${m.person}`),
          m.person,
        ),
      ).toHaveLength(1);
      await authorized(w.actors.owner, body);
    });

    it('ONE_TIME: an organization-managed slot duty needs an organization-scope approver', async () => {
      const imam = await t.imamPerson(w.actors.owner);
      const e = await s.engagement(w.actors.owner, imam, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const masjidAssignment = (
        await s.assignment(w.actors.owner, e.id, {
          positionId: w.positions.imam,
          programId: w.programs.masjid,
          startDate: d(-30),
        })
      ).id;
      const schoolAssignment = (
        await s.assignment(w.actors.owner, e.id, {
          positionId: teacher,
          programId: school,
          startDate: d(-30),
        })
      ).id;
      const date = nextDay();
      await t.save(w.actors.owner, {
        programId: w.programs.masjid,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:dhuhr',
            localStartTime: '13:15',
            localEndTime: '13:45',
            holders: [{ assignmentId: masjidAssignment }],
            management: 'ORGANIZATION',
          },
        ],
      });
      const slotDuty = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { assignmentId: masjidAssignment, localDate: new Date(`${date}T00:00:00Z`) },
      });
      const lesson = await duty(schoolAssignment, date, '13:00', '14:00');
      const programApprover = await scopedActor(
        app,
        'Synthetic Masjid+School Approver',
        approverRole,
        'PROGRAM',
        school,
      );
      await grantRole(app, programApprover.user.id, { id: approverRole }, 'PROGRAM', {
        scopeId: w.programs.masjid,
      });
      const body = {
        personId: imam,
        assignmentAId: masjidAssignment,
        assignmentBId: schoolAssignment,
        kind: 'ONE_TIME',
        occurrenceIds: [slotDuty.id, lesson.id],
      };
      s.problem(await authorize(programApprover, body), 403, 'FORBIDDEN');
      // A PROGRAM-scope STANDING authorization does not cover the organization-managed duty.
      await authorized(programApprover, { ...body, kind: 'STANDING', occurrenceIds: undefined });
      expect(
        mine(await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${imam}`), imam).map(
          (o) => o.status,
        ),
      ).toEqual(['UNAUTHORIZED']);
      // The organization owner's one-time approval does.
      await authorized(w.actors.owner, body);
      expect(
        mine(await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${imam}`), imam).map(
          (o) => o.status,
        ),
      ).toEqual(['AUTHORIZED']);
    });
  });

  describe('ONE_TIME authorization and Salah timetable changes (owner acceptance review, O1)', () => {
    it('a slot duty shortened within its approved interval stays authorized; moved or extended beyond it, publication is blocked until a new authorization', async () => {
      const imam = await t.imamPerson(w.actors.owner);
      const e = await s.engagement(w.actors.owner, imam, { kind: 'EMPLOYMENT', startDate: d(-30) });
      const masjidAssignment = (
        await s.assignment(w.actors.owner, e.id, {
          positionId: w.positions.imam,
          programId: w.programs.masjid,
          startDate: d(-30),
        })
      ).id;
      const schoolAssignment = (
        await s.assignment(w.actors.owner, e.id, {
          positionId: teacher,
          programId: school,
          startDate: d(-30),
        })
      ).id;
      const date = nextDay();
      const saveSlot = (from: string, to: string) =>
        t.save(w.actors.owner, {
          programId: w.programs.masjid,
          from: date,
          to: date,
          cells: [
            {
              localDate: date,
              seriesKey: 'salah:dhuhr',
              localStartTime: from,
              localEndTime: to,
              holders: [{ assignmentId: masjidAssignment }],
            },
          ],
        });
      await saveSlot('13:15', '13:45');
      const slotDuty = async () =>
        prisma.shiftOccurrence.findFirstOrThrow({
          where: {
            assignmentId: masjidAssignment,
            localDate: new Date(`${date}T00:00:00Z`),
            status: { not: 'CANCELLED' },
          },
        });
      const first = await slotDuty();
      // A School lesson 13:00–14:30 overlaps every slot time used below.
      const lesson = await duty(schoolAssignment, date, '13:00', '14:30');
      const oneTime = () =>
        slotDuty().then(async (sd) =>
          authorized(w.actors.owner, {
            personId: imam,
            assignmentAId: masjidAssignment,
            assignmentBId: schoolAssignment,
            kind: 'ONE_TIME',
            occurrenceIds: [sd.id, lesson.id],
          }),
        );
      const status = async () =>
        mine(await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${imam}`), imam).map(
          (o) => o.status,
        );
      const publishMasjid = () => publish(w.actors.owner, w.programs.masjid, date, date);

      // Approved at 13:15–13:45; the lesson is published first, then the slot.
      await oneTime();
      expect(await status()).toEqual(['AUTHORIZED']);
      s.ok(await publish(w.actors.owner, school, date, date), 201);
      s.ok(await publishMasjid(), 201);

      // Shortened within the approved interval: still authorized; publication succeeds.
      await saveSlot('13:20', '13:40');
      expect((await slotDuty()).id).toBe(first.id);
      expect(await status()).toEqual(['AUTHORIZED']);
      s.ok(await publishMasjid(), 201);

      // Moved beyond it (13:40–14:10 ends after 13:45): unauthorized; publication blocked.
      await saveSlot('13:40', '14:10');
      const moved = await slotDuty();
      // The same duty (only its interval changed), so the refusal comes from containment (O1).
      expect(moved.id).toBe(first.id);
      expect(await status()).toEqual(['UNAUTHORIZED']);
      const blocked = await publishMasjid();
      s.problem(blocked, 422, 'PUBLICATION_BLOCKED');
      expect(problems(blocked).filter((q) => q.code === 'OVERLAP_UNAUTHORIZED')).toEqual([
        { code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: moved.id },
      ]);
      // The published (shortened) duty is unchanged by the refusal.
      const published = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: moved.id } });
      const shortened = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { id: moved.id },
        select: { publishedStartAt: true, publishedEndAt: true },
      });
      const instant = (time: string) =>
        prisma.$queryRaw<{ t: Date }[]>`
          SELECT ((${date}::date + ${time}::time) AT TIME ZONE 'America/Toronto') AS t`.then((r) =>
          r[0]?.t.toISOString(),
        );
      expect(published.publishedStartAt?.toISOString()).toBe(await instant('13:20'));
      expect(shortened.publishedEndAt?.toISOString()).toBe(await instant('13:40'));
      expect(published.endAt.toISOString()).toBe(await instant('14:10'));

      // A new one-time authorization at the moved interval permits publication.
      await oneTime();
      expect(await status()).toEqual(['AUTHORIZED']);
      s.ok(await publishMasjid(), 201);

      // Extended beyond the new approval (13:40–14:25): blocked again until re-approved.
      await saveSlot('13:40', '14:25');
      expect((await slotDuty()).id).toBe(first.id);
      expect(await status()).toEqual(['UNAUTHORIZED']);
      const extended = await publishMasjid();
      s.problem(extended, 422, 'PUBLICATION_BLOCKED');
      expect(problems(extended).filter((q) => q.code === 'OVERLAP_UNAUTHORIZED')).toEqual([
        { code: 'OVERLAP_UNAUTHORIZED', subjectType: 'OCCURRENCE', subjectId: first.id },
      ]);
      await oneTime();
      s.ok(await publishMasjid(), 201);
      expect(
        mine(
          await overlaps(w.actors.owner, `from=${date}&to=${date}&personId=${imam}&view=PUBLISHED`),
          imam,
        ).map((o) => o.status),
      ).toEqual(['AUTHORIZED']);
    });
  });

  describe('cross-program visibility (S29, O3)', () => {
    it('shows the other program only as BUSY, to a caller who manages the visible side', async () => {
      const p = await person();
      const date = nextDay();
      const x = await duty(p.school, date, '09:00', '12:00', { label: 'Synthetic Grade 4' });
      const y = await duty(p.hifdh, date, '11:00', '13:00', { label: 'Synthetic secret circle' });
      const seen = mine(
        await overlaps(schoolScheduler, `from=${date}&to=${date}&personId=${p.person}`),
        p.person,
      );
      expect(seen).toHaveLength(1);
      const o = seen[0] as Overlap;
      const sides = [o.a, o.b];
      expect(sides.filter((side) => side.visibility === 'BUSY')).toEqual([{ visibility: 'BUSY' }]);
      expect(sides.find((side) => side.visibility === 'FULL')).toMatchObject({
        occurrenceId: x.id,
      });
      expect(o.authorizationId).toBeNull();
      expect(o.differentLocations).toBeNull();
      // The overlapping portion only (O3), never the other duty's own interval.
      expect(o.overlapStartAt).toBe(y.startAt);
      expect(o.overlapEndAt).toBe(x.endAt);
      const text = JSON.stringify(seen);
      for (const secret of [y.id, p.hifdh, hifdh, 'secret circle', y.endAt]) {
        expect(text).not.toContain(secret);
      }
      // A read-only caller of the other program (no management): nothing at all.
      expect(await overlaps(hifdhReader, `from=${date}&to=${date}&personId=${p.person}`)).toEqual(
        [],
      );
      // Published on both sides (authorized): the read-only Hifdh caller sees its own duty but
      // does not manage it, so still no cross-program entry (P33-7).
      await authorized(w.actors.owner, {
        personId: p.person,
        assignmentAId: p.school,
        assignmentBId: p.hifdh,
        kind: 'STANDING',
      });
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      s.ok(await publish(w.actors.owner, school, date, date), 201);
      expect(
        mine(
          await overlaps(
            w.actors.owner,
            `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`,
          ),
          p.person,
        ),
      ).toHaveLength(1);
      expect(
        await overlaps(hifdhReader, `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`),
      ).toEqual([]);
      const after = mine(
        await overlaps(schoolScheduler, `from=${date}&to=${date}&personId=${p.person}`),
        p.person,
      );
      expect(after[0]?.authorizationId).toBeNull();
      // A caller with no access to either program sees nothing.
      expect(await overlaps(w.actors.unlinked, `from=${date}&to=${date}`)).toEqual([]);
    });

    it('pages through overlaps without skipping or repeating, also with BUSY sides (review L1)', async () => {
      const date = nextDay();
      for (let i = 0; i < 4; i++) {
        const p = await person();
        await duty(p.school, date, '09:00', '12:00');
        await duty(p.hifdh, date, '11:00', '13:00');
      }
      for (const actor of [w.actors.owner, schoolScheduler]) {
        const all = await overlaps(actor, `from=${date}&to=${date}&limit=500`);
        expect(all.length).toBeGreaterThanOrEqual(4);
        const paged: Overlap[] = [];
        let cursor: string | null = null;
        for (let guard = 0; guard < 100; guard++) {
          const body = overlapListResponseSchema.parse(
            s.ok(
              await s.call(
                actor,
                'get',
                `/schedules/overlaps?from=${date}&to=${date}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
              ),
              200,
            ).body,
          );
          paged.push(...body.items);
          cursor = body.nextCursor;
          if (!cursor) break;
        }
        expect(paged).toEqual(all);
      }
    });

    it('refuses a malformed authorization-list cursor as a client error (review L4)', async () => {
      for (const cursor of [
        Buffer.from('foo|bar').toString('base64url'),
        'x',
        Buffer.from(`2026-01-01T00:00:00.000Z|${randomUUID()}|z`).toString('base64url'),
      ]) {
        s.problem(
          await s.call(w.actors.owner, 'get', `/schedules/overlap-authorizations?cursor=${cursor}`),
          400,
          'VALIDATION_FAILED',
        );
      }
    });

    it('validates the range and filters (93 days; status; program)', async () => {
      s.problem(
        await s.call(w.actors.owner, 'get', `/schedules/overlaps?from=${d(0)}&to=${d(100)}`),
        400,
        'VALIDATION_FAILED',
      );
      s.problem(
        await s.call(w.actors.owner, 'get', `/schedules/overlaps?from=${d(5)}&to=${d(1)}`),
        400,
        'VALIDATION_FAILED',
      );
    });
  });

  describe('workforce impact successors (R4.7)', () => {
    async function move(authorizeTarget: boolean) {
      const p = await person();
      const e = await prisma.assignment.findUniqueOrThrow({ where: { id: p.school } });
      const second = (
        await s.assignment(w.actors.owner, e.engagementId, {
          positionId: await s.position(w.actors.owner, `Assistant ${s.letters()}`),
          programId: school,
          startDate: d(-30),
        })
      ).id;
      const date = nextDay();
      await duty(p.school, date, '09:00', '12:00');
      await duty(p.hifdh, date, '11:00', '13:00');
      for (const assignmentAId of authorizeTarget ? [p.school, second] : [p.school]) {
        await authorized(w.actors.owner, {
          personId: p.person,
          assignmentAId,
          assignmentBId: p.hifdh,
          kind: 'STANDING',
        });
      }
      s.ok(await publish(w.actors.owner, school, date, date), 201);
      s.ok(await publish(w.actors.owner, hifdh, date, date), 201);
      const res = s.ok(
        await s.call(
          w.actors.owner,
          'post',
          `/schedules/assignments/${p.school}/move-future-duties`,
          {
            acknowledgeWarnings: [UNDELIVERABLE],
            version: (await prisma.assignment.findUniqueOrThrow({ where: { id: p.school } }))
              .version,
            toAssignmentId: second,
            fromDate: date,
            previewToken: await movePreviewToken(app, w.actors.owner, p.school, second, date),
            reason: 'Synthetic move',
          },
          randomUUID(),
        ),
        200,
      );
      const moved = (res.body as { moved: { to: string }[] }).moved;
      expect(moved).toHaveLength(1);
      const successor = await prisma.shiftOccurrence.findUniqueOrThrow({
        where: { id: moved[0]?.to as string },
      });
      const published = mine(
        await overlaps(
          w.actors.owner,
          `from=${date}&to=${date}&personId=${p.person}&view=PUBLISHED`,
        ),
        p.person,
      );
      return { successor, published };
    }

    it('a moved duty that would overlap without authorization stays a draft', async () => {
      const { successor, published } = await move(false);
      expect(successor.publishedRevision).toBeNull();
      expect(published).toEqual([]);
    });

    it('control: with the target pair authorized, the successor is published', async () => {
      const { successor, published } = await move(true);
      expect(successor.publishedRevision).not.toBeNull();
      expect(published.map((o) => o.status)).toEqual(['AUTHORIZED']);
    });
  });
});
