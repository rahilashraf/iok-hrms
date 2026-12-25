import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  awaitingResponseSchema,
  occurrenceListResponseSchema,
  type PublicationPreview,
  publicationListResponseSchema,
  publicationPreviewSchema,
  publicationSchema,
  shiftOccurrenceSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor } from './support/access.js';
import { scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable } from './support/notifications.js';
import { type PreviewTokenOptions, withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.2: schedule publication against the real API and PostgreSQL 17 (synthetic
 * data only). Preview (added, changed, cancelled; blocking; warnings), atomic and idempotent
 * publication, empty publications, working versus published views, discard-change,
 * self-involvement (R6/S39), the authorized set (scope, age protection, organization-managed
 * slots), slot units, history and the awaiting-other-publisher queue (SA15–SA22, SA43–SA57).
 */
describe('schedule publication (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let t: ReturnType<typeof timetableClient>;
  let w: ScopedWorld;
  let reader: Actor;
  let masjidPublisher: Actor;
  let weekendPublisher: Actor;
  let program: string;
  let position: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  /** A fresh adult with one open-ended assignment in `program` (isolated per test). */
  async function fresh(programId = program) {
    const person = await s.person(w.actors.owner);
    const engagement = await s.engagement(w.actors.owner, person, {
      kind: 'EMPLOYMENT',
      startDate: d(-30),
    });
    const assignment = await s.assignment(w.actors.owner, engagement.id, {
      positionId: position,
      programId,
      startDate: d(-30),
    });
    return { person, assignment: assignment.id };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00') =>
    s.duty(w.actors.owner, {
      assignmentId,
      localDate: date,
      localStartTime: from,
      localEndTime: to,
    });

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

  const publish = (
    actor: Actor,
    body: Record<string, unknown>,
    key: string | null = randomUUID(),
    preview: PreviewTokenOptions = {},
  ) =>
    withPreviewToken(s, actor, ackUndeliverable(body), preview).then((body) =>
      s.call(actor, 'post', '/schedules/publications', body, key ?? undefined),
    );

  const published = async (actor: Actor, body: Record<string, unknown>) =>
    publicationSchema.parse(s.ok(await publish(actor, body), 201).body);

  const ids = (p: PublicationPreview) =>
    [...p.added, ...p.changed, ...p.cancelled].map((i) => i.subjectId).sort();

  const occurrences = async (actor: Actor, assignmentId: string, from: string, to: string) =>
    occurrenceListResponseSchema.parse(
      s.ok(
        await s.call(
          actor,
          'get',
          `/schedules/occurrences?assignmentId=${assignmentId}&from=${from}&to=${to}`,
        ),
        200,
      ).body,
    ).items;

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
    program = await s.program(w.actors.owner, `Synthetic Publication School ${s.letters()}`);
    position = await s.position(w.actors.owner, `Teacher ${s.letters()}`);
    // A published-only reader (schedules.read, no manage): sees published revisions only.
    const readerRole = await customRole(app, 'Schedule reader', ['schedules.read'], ['PROGRAM']);
    reader = await scopedActor(app, 'Synthetic Reader', readerRole, 'PROGRAM', program);
    const publisherRole = await customRole(
      app,
      'Program publisher',
      ['schedules.read', 'schedules.publish', 'schedules.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    masjidPublisher = await scopedActor(
      app,
      'Synthetic Masjid Publisher',
      publisherRole,
      'PROGRAM',
      w.programs.masjid,
    );
    weekendPublisher = await scopedActor(
      app,
      'Synthetic Weekend Publisher',
      publisherRole,
      'PROGRAM',
      w.programs.weekend,
    );
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  describe('preview and publish', () => {
    it('drafts stay invisible to published readers until published; publication is atomic and complete (SA15, SA16)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(3));
      const y = await duty(a.assignment, d(4));
      expect(await occurrences(reader, a.assignment, d(0), d(10))).toEqual([]);
      const p = await preview(w.actors.owner, program, d(0), d(10));
      expect(p.added.map((i) => i.subjectId)).toEqual(expect.arrayContaining([x.id, y.id]));
      expect(p.blocking).toEqual([]);
      const pub = await published(w.actors.owner, { programId: program, from: d(0), to: d(10) });
      expect(pub.kind).toBe('MANUAL');
      expect(pub.items.filter((i) => [x.id, y.id].includes(i.subjectId))).toHaveLength(2);
      expect(pub.items.every((i) => i.change === 'ADDED')).toBe(true);
      const seen = await occurrences(reader, a.assignment, d(0), d(10));
      expect(seen.map((o) => o.id).sort()).toEqual([x.id, y.id].sort());
      expect(seen.every((o) => o.view === 'published' && o.status === 'PUBLISHED')).toBe(true);
      // The DRAFT → PUBLISHED transition is a revision of its own (reason PUBLISHED).
      const rev = await prisma.shiftOccurrenceRevision.findFirstOrThrow({
        where: { occurrenceId: x.id, changeReason: 'PUBLISHED' },
      });
      expect(rev.revision).toBe(2);
      expect((await preview(w.actors.owner, program, d(0), d(10))).added).toEqual([]);
      // Audit: one schedule.published event naming the publication.
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'schedule.published', subjectId: pub.id },
      });
      expect(audit.outcome).toBe('SUCCESS');
    });

    it('requires an Idempotency-Key; a replay returns the stored publication; a changed body is refused (SA18)', async () => {
      const a = await fresh();
      await duty(a.assignment, d(5));
      s.problem(
        await publish(w.actors.owner, { programId: program, from: d(5), to: d(5) }, null),
        400,
        'VALIDATION_FAILED',
      );
      const key = randomUUID();
      // A replay resends the identical body, preview token included (Batch 3.6, G7).
      const reviewed = await withPreviewToken(s, w.actors.owner, {
        programId: program,
        from: d(5),
        to: d(5),
      });
      const first = await publish(w.actors.owner, reviewed, key);
      s.ok(first, 201);
      const again = await publish(w.actors.owner, reviewed, key);
      s.ok(again, 201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(again.body).toEqual(first.body);
      expect(
        await prisma.schedulePublication.count({
          where: { id: publicationSchema.parse(first.body).id },
        }),
      ).toBe(1);
      s.problem(
        await publish(w.actors.owner, { programId: program, from: d(5), to: d(6) }, key),
        409,
        'CONFLICT',
      );
    });

    it('publishes an empty publication when nothing is pending (S10)', async () => {
      const empty = await published(w.actors.owner, { programId: program, from: d(80), to: d(81) });
      expect(empty.itemCount).toBe(0);
      expect(empty.items).toEqual([]);
      expect(
        await prisma.schedulePublication.findUniqueOrThrow({ where: { id: empty.id } }),
      ).toMatchObject({
        itemCount: 0,
        kind: 'MANUAL',
      });
    });

    it('a change to a published duty stays pending until republished; readers keep the published values (SA16, SA19)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(6));
      await published(w.actors.owner, { programId: program, from: d(6), to: d(6) });
      const current = shiftOccurrenceSchema.parse(
        s.ok(await s.call(w.actors.owner, 'get', `/schedules/occurrences/${x.id}`), 200).body,
      );
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: current.version,
          localStartTime: '11:00',
          localEndTime: '12:00',
          reason: 'Synthetic retime',
        }),
        200,
      );
      const seen = (await occurrences(reader, a.assignment, d(6), d(6)))[0];
      expect(seen).toMatchObject({ localStartTime: '09:00', view: 'published' });
      const p = await preview(w.actors.owner, program, d(6), d(6));
      expect(p.changed.find((i) => i.subjectId === x.id)?.changedFields).toEqual(['time']);
      const pub = await published(w.actors.owner, { programId: program, from: d(6), to: d(6) });
      expect(pub.items.find((i) => i.subjectId === x.id)?.change).toBe('CHANGED');
      expect((await occurrences(reader, a.assignment, d(6), d(6)))[0]).toMatchObject({
        localStartTime: '11:00',
      });
    });

    it('a cancellation stays live for readers until published, then disappears (SA20)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(7));
      await published(w.actors.owner, { programId: program, from: d(7), to: d(7) });
      const v = await s.version('occurrence', x.id);
      s.ok(
        await s.call(w.actors.owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
          version: v,
          reason: 'Synthetic cancellation',
          reasonCategory: 'SCHEDULE_CHANGE',
        }),
        200,
      );
      expect(await occurrences(reader, a.assignment, d(7), d(7))).toEqual([
        expect.objectContaining({ id: x.id, status: 'PUBLISHED', view: 'published' }),
      ]);
      const p = await preview(w.actors.owner, program, d(7), d(7));
      expect(p.cancelled.map((i) => i.subjectId)).toContain(x.id);
      await published(w.actors.owner, { programId: program, from: d(7), to: d(7) });
      // Readers now see the published cancellation (not a live duty).
      expect(await occurrences(reader, a.assignment, d(7), d(7))).toEqual([
        expect.objectContaining({ id: x.id, status: 'CANCELLED', view: 'published' }),
      ]);
      expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } })).toMatchObject(
        { publishedLive: false, status: 'CANCELLED' },
      );
    });

    it('a never-published cancelled draft is not pending (nothing to publish)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(8));
      s.ok(
        await s.call(w.actors.owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
          version: x.version,
          reason: 'Synthetic draft cancellation',
          reasonCategory: 'SCHEDULE_CHANGE',
        }),
        200,
      );
      expect(ids(await preview(w.actors.owner, program, d(8), d(8)))).not.toContain(x.id);
    });

    it('refuses the whole publication on a published overlap (I2) and publishes nothing (SA21)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(9), '09:00', '10:00');
      await published(w.actors.owner, { programId: program, from: d(9), to: d(9) });
      // Move x's working copy away (pending), then add a new draft where x is still published.
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: await s.version('occurrence', x.id),
          localStartTime: '11:00',
          localEndTime: '12:00',
          reason: 'Synthetic retime',
        }),
        200,
      );
      const y = await duty(a.assignment, d(9), '09:00', '10:00');
      const before = await prisma.schedulePublication.count();
      const body = s.problem(
        await publish(w.actors.owner, {
          programId: program,
          from: d(9),
          to: d(9),
          occurrenceIds: [y.id],
        }),
        422,
        'PUBLICATION_BLOCKED',
      );
      expect(body.publicationProblems).toEqual([
        { code: 'PUBLISHED_OVERLAP', subjectType: 'OCCURRENCE', subjectId: y.id },
      ]);
      expect(await prisma.schedulePublication.count()).toBe(before);
      expect(await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y.id } })).toMatchObject(
        {
          status: 'DRAFT',
          publishedRevision: null,
        },
      );
      expect(
        await prisma.auditEvent.count({
          where: { action: 'schedule.publication.blocked', outcome: 'DENIED', subjectId: program },
        }),
      ).toBeGreaterThan(0);
      // Publishing both together is consistent and succeeds.
      const ok = await published(w.actors.owner, { programId: program, from: d(9), to: d(9) });
      expect(ok.items.map((i) => i.subjectId).sort()).toEqual(expect.arrayContaining([x.id, y.id]));
    });

    it('a named duty that is not pending is NOT_PENDING; narrowing publishes only the named units', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(11));
      const y = await duty(a.assignment, d(12));
      s.problem(
        await publish(w.actors.owner, {
          programId: program,
          from: d(11),
          to: d(12),
          occurrenceIds: [x.id, randomUUID()],
        }),
        422,
        'PUBLICATION_BLOCKED',
      );
      const pub = await published(w.actors.owner, {
        programId: program,
        from: d(11),
        to: d(12),
        occurrenceIds: [x.id],
      });
      expect(pub.narrowed).toBe(true);
      expect(pub.items.map((i) => i.subjectId)).toEqual([x.id]);
      // P32-1 (owner acceptance): never presented as the complete range; y is left and counted.
      expect(pub.coverage).toBe('AUTHORIZED_ITEMS_ONLY');
      expect(pub.remainingPending).toBeGreaterThanOrEqual(1);
      expect(ids(await preview(w.actors.owner, program, d(11), d(12)))).toContain(y.id);
    });
  });

  describe('discard-change (SA17)', () => {
    it('restores the published values and leaves nothing pending', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(13));
      await published(w.actors.owner, { programId: program, from: d(13), to: d(13) });
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: await s.version('occurrence', x.id),
          localStartTime: '14:00',
          localEndTime: '15:00',
          reason: 'Synthetic retime',
        }),
        200,
      );
      const restored = shiftOccurrenceSchema.parse(
        s.ok(
          await s.call(w.actors.owner, 'post', `/schedules/occurrences/${x.id}/discard-change`, {
            version: await s.version('occurrence', x.id),
          }),
          200,
        ).body,
      );
      expect(restored).toMatchObject({ localStartTime: '09:00', pending: false });
      expect(ids(await preview(w.actors.owner, program, d(13), d(13)))).not.toContain(x.id);
      const history = await prisma.shiftOccurrenceRevision.findMany({
        where: { occurrenceId: x.id },
        orderBy: { revision: 'asc' },
      });
      expect(history.map((r) => r.changeReason)).toEqual([
        'CREATED',
        'PUBLISHED',
        'EDITED',
        'DISCARDED',
      ]);
      // Nothing to discard now; a never-published draft has nothing to discard either.
      s.problem(
        await s.call(w.actors.owner, 'post', `/schedules/occurrences/${x.id}/discard-change`, {
          version: await s.version('occurrence', x.id),
        }),
        409,
        'CONFLICT',
      );
      const draft = await duty(a.assignment, d(14));
      s.problem(
        await s.call(w.actors.owner, 'post', `/schedules/occurrences/${draft.id}/discard-change`, {
          version: draft.version,
        }),
        409,
        'CONFLICT',
      );
    });
  });

  it('discard-change refuses slot duties (their holders change through the timetable)', async () => {
    const date = d(21);
    const saved = await t.save(w.actors.owner, {
      programId: w.programs.masjid,
      from: date,
      to: date,
      cells: [
        {
          localDate: date,
          seriesKey: 'salah:isha',
          localStartTime: '20:30',
          localEndTime: '21:00',
          holders: [{ assignmentId: w.assignments.iMasjid }],
        },
      ],
    });
    const dutyId = saved.cells[0]?.added[0]?.occurrenceId as string;
    await published(w.actors.owner, { programId: w.programs.masjid, from: date, to: date });
    // A direct, consistent working change (new revision) so that a change is pending.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE shift_occurrences SET label = 'renamed', revision = revision + 1,
        version = version + 1 WHERE id = ${dutyId}::uuid`;
      await tx.$executeRaw`INSERT INTO shift_occurrence_revisions (occurrence_id, revision,
          assignment_id, person_id, program_id, position_id, slot_id, origin, local_date,
          local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags, label,
          detached, status, self_prepared, change_reason)
        SELECT id, revision, assignment_id, person_id, program_id, position_id, slot_id, origin,
               local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
               dst_flags, label, detached, status, self_prepared, 'EDITED'
        FROM shift_occurrences WHERE id = ${dutyId}::uuid`;
    });
    const body = s.problem(
      await s.call(w.actors.owner, 'post', `/schedules/occurrences/${dutyId}/discard-change`, {
        version: await s.version('occurrence', dutyId),
      }),
      409,
      'CONFLICT',
    );
    expect(body.detail).toMatch(/timetable/);
  });

  describe('self-involvement (R6, S39)', () => {
    it('refuses the caller’s own duty unless excluded; another publisher publishes it; preview counts it', async () => {
      const a = await fresh();
      const b = await fresh();
      const own = await duty(a.assignment, d(15));
      const other = await duty(b.assignment, d(15));
      // The Admin is linked to Person a.
      await prisma.user.update({
        where: { id: w.actors.admin.user.id },
        data: { personId: a.person },
      });
      try {
        const p = await preview(w.actors.admin, program, d(15), d(15));
        expect(p.blocking).toContainEqual({
          code: 'SELF_INVOLVED',
          subjectType: 'OCCURRENCE',
          subjectId: own.id,
        });
        expect(p.selfInvolved).toEqual({ count: 1, otherPublisherAvailable: true });
        const body = s.problem(
          await publish(w.actors.admin, { programId: program, from: d(15), to: d(15) }),
          422,
          'PUBLICATION_BLOCKED',
        );
        expect(body.publicationProblems?.map((x) => x.subjectId)).toEqual([own.id]);
        const pub = await published(w.actors.admin, {
          programId: program,
          from: d(15),
          to: d(15),
          excludeSelfInvolved: true,
        });
        expect(pub.excludedSelfInvolved).toBe(true);
        // The caller's own excluded duty is visible to them and still pending.
        expect(pub.remainingPending).toBeGreaterThanOrEqual(1);
        expect(pub.items.map((i) => i.subjectId)).toContain(other.id);
        expect(pub.items.map((i) => i.subjectId)).not.toContain(own.id);
        const ownAfter = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: own.id } });
        expect(ownAfter.publishedRevision).toBeNull();
      } finally {
        await prisma.user.update({
          where: { id: w.actors.admin.user.id },
          data: { personId: null },
        });
      }
      // The Owner (not involved) publishes it.
      const done = await published(w.actors.owner, { programId: program, from: d(15), to: d(15) });
      expect(done.items.map((i) => i.subjectId)).toContain(own.id);
    });

    it('a self-prepared draft needs the SELF_PREPARED warning acknowledged and appears in the queue', async () => {
      const a = await fresh();
      // The Admin, linked to Person a, drafts their own duty (self_prepared).
      await prisma.user.update({
        where: { id: w.actors.admin.user.id },
        data: { personId: a.person },
      });
      let own: string;
      try {
        own = (
          await s.duty(w.actors.admin, {
            assignmentId: a.assignment,
            localDate: d(16),
            localStartTime: '09:00',
            localEndTime: '10:00',
          })
        ).id;
      } finally {
        await prisma.user.update({
          where: { id: w.actors.admin.user.id },
          data: { personId: null },
        });
      }
      const queue = awaitingResponseSchema.parse(
        s.ok(
          await s.call(w.actors.owner, 'get', '/schedules/publications/awaiting-other-publisher'),
          200,
        ).body,
      );
      expect(queue.items.find((i) => i.subjectId === own)).toMatchObject({
        selfPrepared: true,
        programId: program,
        startsWithin72h: false,
      });
      const body = s.problem(
        await publish(w.actors.owner, { programId: program, from: d(16), to: d(16) }),
        409,
        'WARNINGS_UNACKNOWLEDGED',
      );
      expect(body.publicationWarnings).toEqual([{ code: 'SELF_PREPARED', subjectIds: [own] }]);
      const pub = await published(w.actors.owner, {
        programId: program,
        from: d(16),
        to: d(16),
        acknowledgeWarnings: ['SELF_PREPARED'],
      });
      // Batch 3.5: the holder has no account, so the publication also records
      // UNDELIVERABLE_RECIPIENTS (the publish helper acknowledges it, R5.2).
      expect(pub.warningsAcknowledged).toEqual(['SELF_PREPARED', 'UNDELIVERABLE_RECIPIENTS']);
    });
  });

  describe('authorized set and scope', () => {
    it('a program publisher publishes only its program; age-protected holders are withheld silently', async () => {
      // Program scope: masjid publisher cannot publish the weekend program.
      // The preview is refused too (403, expected explicitly); the publication's own 403 is
      // the one observed.
      s.problem(
        await publish(
          masjidPublisher,
          { programId: w.programs.weekend, from: d(1), to: d(1) },
          undefined,
          { expectRefusal: [403] },
        ),
        403,
        'FORBIDDEN',
      );
      // A minor's (M, Weekend) draft is pending, but a publisher without read_minors never
      // sees or publishes it, and gets no count of it.
      const minorDuty = await s.duty(w.actors.owner, {
        assignmentId: w.assignments.mWeekend,
        localDate: d(17),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const adultDuty = await s.duty(w.actors.owner, {
        assignmentId: w.assignments.sWeekend,
        localDate: d(17),
        localStartTime: '09:00',
        localEndTime: '10:00',
      });
      const p = await preview(weekendPublisher, w.programs.weekend, d(17), d(17));
      expect(ids(p)).toContain(adultDuty.id);
      expect(JSON.stringify(p)).not.toContain(minorDuty.id);
      const pub = await published(weekendPublisher, {
        programId: w.programs.weekend,
        from: d(17),
        to: d(17),
      });
      expect(pub.items.map((i) => i.subjectId)).toEqual([adultDuty.id]);
      // P32-1: the minor's duty is still pending but hidden from this publisher, so it is
      // neither published nor counted (no disclosure); the response claims no completeness.
      expect(pub).toMatchObject({ coverage: 'AUTHORIZED_ITEMS_ONLY', remainingPending: 0 });
      expect(
        (await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: minorDuty.id } }))
          .publishedRevision,
      ).toBeNull();
      // Naming the hidden duty is NOT_PENDING (indistinguishable from a missing id).
      const body = s.problem(
        await publish(weekendPublisher, {
          programId: w.programs.weekend,
          from: d(17),
          to: d(17),
          occurrenceIds: [minorDuty.id],
        }),
        422,
        'PUBLICATION_BLOCKED',
      );
      expect(body.publicationProblems).toEqual([
        { code: 'NOT_PENDING', subjectType: 'OCCURRENCE', subjectId: minorDuty.id },
      ]);
      // The history counts only what the reader may see.
      const history = publicationListResponseSchema.parse(
        s.ok(
          await s.call(
            weekendPublisher,
            'get',
            `/schedules/publications?programId=${w.programs.weekend}`,
          ),
          200,
        ).body,
      );
      expect(history.items.find((h) => h.id === pub.id)?.itemCount).toBe(1);
      // The Owner publishes the minor's duty.
      const ownerPub = await published(w.actors.owner, {
        programId: w.programs.weekend,
        from: d(17),
        to: d(17),
      });
      expect(ownerPub.items.map((i) => i.subjectId)).toEqual([minorDuty.id]);
      const historyAfter = publicationListResponseSchema.parse(
        s.ok(
          await s.call(
            weekendPublisher,
            'get',
            `/schedules/publications?programId=${w.programs.weekend}`,
          ),
          200,
        ).body,
      );
      // Review L3: a publication whose items are all hidden from the reader is not listed.
      expect(historyAfter.items.map((h) => h.id)).not.toContain(ownerPub.id);
      // Nor is a DISCARD of the minor's change (one item, hidden): no inference about it.
      s.ok(
        await s.call(w.actors.owner, 'patch', `/schedules/occurrences/${minorDuty.id}`, {
          version: await s.version('occurrence', minorDuty.id),
          localStartTime: '11:00',
          localEndTime: '12:00',
          reason: 'Synthetic retime',
        }),
        200,
      );
      s.ok(
        await s.call(
          w.actors.owner,
          'post',
          `/schedules/occurrences/${minorDuty.id}/discard-change`,
          {
            version: await s.version('occurrence', minorDuty.id),
          },
        ),
        200,
      );
      const discard = await prisma.schedulePublication.findFirstOrThrow({
        where: { kind: 'DISCARD', items: { some: { subjectId: minorDuty.id } } },
      });
      const historyLast = publicationListResponseSchema.parse(
        s.ok(
          await s.call(
            weekendPublisher,
            'get',
            `/schedules/publications?programId=${w.programs.weekend}`,
          ),
          200,
        ).body,
      );
      expect(historyLast.items.map((h) => h.id)).not.toContain(discard.id);
      // The organization-scope owner sees both.
      const ownerHistory = publicationListResponseSchema.parse(
        s.ok(
          await s.call(
            w.actors.owner,
            'get',
            `/schedules/publications?programId=${w.programs.weekend}`,
          ),
          200,
        ).body,
      );
      expect(ownerHistory.items.map((h) => h.id)).toEqual(
        expect.arrayContaining([ownerPub.id, discard.id]),
      );
    });

    it('Payroll and plain readers cannot publish or preview', async () => {
      s.problem(
        await publish(w.actors.payroll, { programId: program, from: d(1), to: d(1) }, undefined, {
          expectRefusal: [403],
        }),
        403,
        'FORBIDDEN',
      );
      s.problem(
        await s.call(
          reader,
          'get',
          `/schedules/publications/preview?programId=${program}&from=${d(1)}&to=${d(1)}`,
        ),
        403,
        'FORBIDDEN',
      );
    });

    it('a slot and its holder publish as one unit; an organization-managed slot needs an organization-scope publisher', async () => {
      const date = d(18);
      const cell = (management: 'PROGRAM' | 'ORGANIZATION') => ({
        localDate: date,
        seriesKey: management === 'PROGRAM' ? 'salah:dhuhr' : 'salah:asr',
        localStartTime: management === 'PROGRAM' ? '13:15' : '16:30',
        localEndTime: management === 'PROGRAM' ? '13:45' : '17:00',
        management,
        holders: [{ assignmentId: w.assignments.iMasjid }],
      });
      const saved = await t.save(w.actors.owner, {
        programId: w.programs.masjid,
        from: date,
        to: date,
        cells: [cell('PROGRAM'), cell('ORGANIZATION')],
      });
      const programSlot = saved.cells.find((c) => c.seriesKey === 'salah:dhuhr');
      const orgSlot = saved.cells.find((c) => c.seriesKey === 'salah:asr');
      const p = await preview(masjidPublisher, w.programs.masjid, date, date);
      const programUnit = p.added.filter((i) => i.unit === `slot:${programSlot?.slotId}`);
      expect(programUnit.map((i) => i.subjectType).sort()).toEqual(['OCCURRENCE', 'SLOT']);
      expect(JSON.stringify(p)).not.toContain(orgSlot?.slotId as string);
      // Naming only the duty publishes the whole unit (slot included).
      const pub = await published(masjidPublisher, {
        programId: w.programs.masjid,
        from: date,
        to: date,
        occurrenceIds: [programSlot?.added[0]?.occurrenceId],
      });
      expect(pub.items.map((i) => i.subjectType).sort()).toEqual(['OCCURRENCE', 'SLOT']);
      const orgPub = await published(w.actors.owner, {
        programId: w.programs.masjid,
        from: date,
        to: date,
      });
      expect(orgPub.items.map((i) => i.subjectId)).toContain(orgSlot?.slotId);
      expect(
        await prisma.responsibilitySlot.findUniqueOrThrow({
          where: { id: orgSlot?.slotId as string },
        }),
      ).toMatchObject({ status: 'PUBLISHED' });
      // With the slot already published, only its holder changes (the duties are pending, the
      // slot is not): a program publisher still cannot publish them (SM1, P32-2).
      await t.save(w.actors.owner, {
        programId: w.programs.masjid,
        from: date,
        to: date,
        cells: [{ ...cell('ORGANIZATION'), holders: [{ assignmentId: w.assignments.vMasjid }] }],
      });
      const programView = await preview(masjidPublisher, w.programs.masjid, date, date);
      expect(programView.added.length + programView.cancelled.length).toBe(0);
      const ownerView = await preview(w.actors.owner, w.programs.masjid, date, date);
      expect(ownerView.added.map((i) => i.slotId)).toContain(orgSlot?.slotId);
      expect(ownerView.cancelled.map((i) => i.slotId)).toContain(orgSlot?.slotId);
    });
  });

  describe('database backstops', () => {
    it('a successor must follow a cancelled duty (schedule_succession)', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(20));
      const successor = randomUUID();
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO shift_occurrences (id, assignment_id, person_id,
              program_id, position_id, succeeds_occurrence_id, origin, local_date,
              local_start_time, local_end_time, start_at, end_at, updated_at)
            SELECT ${successor}::uuid, assignment_id, person_id, program_id, position_id, id,
                   'SUCCESSION', local_date, TIME '11:00', TIME '12:00', start_at + INTERVAL '2 hours',
                   end_at + INTERVAL '2 hours', now()
            FROM shift_occurrences WHERE id = ${x.id}::uuid`;
          await tx.$executeRaw`INSERT INTO shift_occurrence_revisions (occurrence_id, revision,
              assignment_id, person_id, program_id, position_id, succeeds_occurrence_id, origin,
              local_date, local_start_time, local_end_time, end_day_offset, start_at, end_at,
              dst_flags, detached, status, self_prepared, change_reason)
            SELECT id, revision, assignment_id, person_id, program_id, position_id,
                   succeeds_occurrence_id, origin, local_date, local_start_time, local_end_time,
                   end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared,
                   'ASSIGNMENT_IMPACT' FROM shift_occurrences WHERE id = ${successor}::uuid`;
        }),
      ).rejects.toThrow(/schedule_succession/);
    });

    it('a published revision without a publication item is refused at commit; history is append-only', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(19));
      await expect(
        prisma.$transaction(async (tx) => {
          // A complete, consistent publish (revision snapshot included) but no publication.
          await tx.$executeRaw`UPDATE shift_occurrences SET status = 'PUBLISHED',
            revision = revision + 1, published_revision = revision + 1,
            published_start_at = start_at, published_end_at = end_at, published_live = true,
            version = version + 1 WHERE id = ${x.id}::uuid`;
          await tx.$executeRaw`INSERT INTO shift_occurrence_revisions (occurrence_id, revision,
              assignment_id, person_id, program_id, position_id, work_location_id, template_id,
              origin, local_date, local_start_time, local_end_time, end_day_offset, start_at,
              end_at, dst_flags, label, detached, status, self_prepared, change_reason)
            SELECT id, revision, assignment_id, person_id, program_id, position_id,
                   work_location_id, template_id, origin, local_date, local_start_time,
                   local_end_time, end_day_offset, start_at, end_at, dst_flags, label, detached,
                   status, self_prepared, 'PUBLISHED' FROM shift_occurrences WHERE id = ${x.id}::uuid`;
        }),
      ).rejects.toThrow(/schedule_publication/);
      const pub = await published(w.actors.owner, { programId: program, from: d(19), to: d(19) });
      await expect(
        prisma.$executeRaw`UPDATE schedule_publications SET item_count = 0 WHERE id = ${pub.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`DELETE FROM schedule_publication_items WHERE publication_id = ${pub.id}::uuid`,
      ).rejects.toThrow(/append-only/);
    });
  });
});
