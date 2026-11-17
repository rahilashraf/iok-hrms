import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  assignmentEndResponseSchema,
  moveFutureDutiesResponseSchema,
  scheduleImpactPreviewSchema,
  type ShiftOccurrence,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import {
  assignmentVersion,
  movePreviewToken,
  STALE_MOVE_TOKEN,
  scheduleClient,
} from './support/schedules.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.2: workforce impact (R4, S16, S17, S36, S37, S41) against the real API and
 * PostgreSQL 17, synthetic data only. `409 SCHEDULE_IMPACT` with a token; resolutions on
 * assignment end, cancel, later start, transfer and engagement end (CANCEL, REASSIGN,
 * MOVE_WITH_ASSIGNMENT, slot duties); stale tokens; started duties; self-involvement; the
 * automatic IMPACT_RESOLUTION publication; templates; move-future-duties; program
 * deactivation (C3); and the impact preview (SA43–SA57).
 */
describe('workforce impact (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let t: ReturnType<typeof timetableClient>;
  let owner: Actor;
  let admin: Actor;
  let program: string;
  let otherProgram: string;
  let position: string;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  async function fresh(programId = program) {
    const person = await s.person(owner);
    const engagement = await s.engagement(owner, person, {
      kind: 'EMPLOYMENT',
      startDate: d(-30),
    });
    const assignment = await s.assignment(owner, engagement.id, {
      positionId: position,
      programId,
      startDate: d(-30),
    });
    return { person, engagement: engagement.id, assignment: assignment.id };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const publishRange = async (
    programId: string,
    from: string,
    to: string,
    acknowledgeWarnings?: string[],
  ) =>
    s.ok(
      await withPreviewToken(
        s,
        owner,
        ackUndeliverable({
          programId,
          from,
          to,
          ...(acknowledgeWarnings ? { acknowledgeWarnings } : {}),
        }),
      ).then((body) => s.call(owner, 'post', '/schedules/publications', body, randomUUID())),
      201,
    );

  /** A signed-in account holding `roleId` at organization scope. */
  async function scopedActorOrg(roleId: string): Promise<Actor> {
    const user = await createTestUser(app, { displayName: 'Synthetic Org Scheduler' });
    await grantRole(app, user.id, { id: roleId }, 'ORGANIZATION');
    return { user, session: await signIn(app, user) };
  }

  const row = (id: string) => prisma.shiftOccurrence.findUniqueOrThrow({ where: { id } });

  const end = (actor: Actor, id: string, body: Record<string, unknown>, key?: string) =>
    s.call(
      actor,
      'post',
      `/assignments/${id}/end`,
      { endReasonCategory: 'COMPLETED', reason: 'Synthetic end', ...body },
      key,
    );

  /** The 409 SCHEDULE_IMPACT token for an assignment end. */
  async function endToken(actor: Actor, id: string, endDate: string): Promise<string> {
    const problem = s.problem(
      await end(actor, id, { version: await assignmentVersion(app, id), endDate }),
      409,
      'SCHEDULE_IMPACT',
    );
    expect(problem.scheduleImpact?.impactToken).toEqual(expect.any(String));
    return problem.scheduleImpact?.impactToken as string;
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
    s = scheduleClient(app);
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    program = await s.program(owner, `Synthetic Impact School ${s.letters()}`);
    otherProgram = await s.program(owner, `Synthetic Impact Weekend ${s.letters()}`);
    position = await s.position(owner, `Teacher ${s.letters()}`);
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  describe('assignment end (S16, R4.3)', () => {
    it('refuses with a token; CANCEL resolves in one transaction and publishes the cancellations (SA43, SA44)', async () => {
      const a = await fresh();
      const kept = await duty(a.assignment, d(2));
      const published = await duty(a.assignment, d(6));
      await publishRange(program, d(6), d(6));
      const draft = await duty(a.assignment, d(7));
      const template = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [1, 2, 3, 4, 5],
        startDate: d(1),
        endDate: d(40),
        localStartTime: '15:00',
        localEndTime: '16:00',
      });
      const token = await endToken(owner, a.assignment, d(5));
      // A resolution needs an Idempotency-Key.
      s.problem(
        await end(owner, a.assignment, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(5),
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: token,
            uncovered: { action: 'CANCEL' },
          },
        }),
        400,
        'VALIDATION_FAILED',
      );
      const key = randomUUID();
      const body = {
        version: await assignmentVersion(app, a.assignment),
        endDate: d(5),
        scheduleResolution: {
          acknowledgeWarnings: [UNDELIVERABLE],
          impactToken: token,
          uncovered: { action: 'CANCEL' },
        },
      };
      const ok = s.ok(await end(owner, a.assignment, body, key), 200);
      expect(assignmentEndResponseSchema.parse(ok.body).assignment.endDate).toBe(d(5));
      // Replay: same result, nothing new.
      const again = s.ok(await end(owner, a.assignment, body, key), 200);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(await row(kept.id)).toMatchObject({ status: 'DRAFT' });
      expect(await row(published.id)).toMatchObject({
        status: 'CANCELLED',
        publishedLive: false,
      });
      expect(await row(draft.id)).toMatchObject({ status: 'CANCELLED', publishedRevision: null });
      const tpl = await prisma.scheduleTemplate.findUniqueOrThrow({
        where: { id: template.template.id },
      });
      expect(tpl.status).toBe('DRAFT');
      expect(tpl.endDate?.toISOString().slice(0, 10)).toBe(d(5));
      const resolution = await prisma.scheduleImpactResolution.findFirstOrThrow({
        where: { assignmentIds: { has: a.assignment } },
      });
      expect(resolution.change).toBe('END');
      expect(resolution.publicationId).not.toBeNull();
      const pub = await prisma.schedulePublication.findUniqueOrThrow({
        where: { id: resolution.publicationId as string },
        include: { items: true },
      });
      expect(pub.kind).toBe('IMPACT_RESOLUTION');
      expect(pub.items.map((i) => i.subjectId)).toEqual([published.id]);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'schedule.impact.resolved', subjectId: resolution.id },
        }),
      ).toBe(1);
      expect(
        await prisma.shiftOccurrenceRevision.findFirstOrThrow({
          where: { occurrenceId: published.id, changeReason: 'ASSIGNMENT_IMPACT' },
        }),
      ).toMatchObject({ cancellationCategory: 'ASSIGNMENT_ENDED' });
    });

    it('a stale token is SCHEDULE_IMPACT_CHANGED with a fresh token, and nothing changes (SA45)', async () => {
      const a = await fresh();
      await duty(a.assignment, d(8));
      const token = await endToken(owner, a.assignment, d(5));
      const added = await duty(a.assignment, d(9));
      const problem = s.problem(
        await end(
          owner,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(5),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        409,
        'SCHEDULE_IMPACT_CHANGED',
      );
      expect(problem.scheduleImpact?.occurrences).toBe(2);
      expect(problem.scheduleImpact?.impactToken).not.toBe(token);
      expect(await row(added.id)).toMatchObject({ status: 'DRAFT' });
      const assignment = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      expect(assignment.endDate).toBeNull();
    });

    it('REASSIGN creates published successors on another assignment of the program (SA46)', async () => {
      const a = await fresh();
      const b = await fresh();
      const x = await duty(a.assignment, d(10));
      await publishRange(program, d(10), d(10));
      const y = await duty(a.assignment, d(11));
      const token = await endToken(owner, a.assignment, d(9));
      s.ok(
        await end(
          owner,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(9),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'REASSIGN', toAssignmentId: b.assignment },
            },
          },
          randomUUID(),
        ),
        200,
      );
      const successors = await prisma.shiftOccurrence.findMany({
        where: { succeedsOccurrenceId: { in: [x.id, y.id] } },
      });
      expect(successors).toHaveLength(2);
      const sx = successors.find((o) => o.succeedsOccurrenceId === x.id);
      const sy = successors.find((o) => o.succeedsOccurrenceId === y.id);
      expect(sx).toMatchObject({
        assignmentId: b.assignment,
        personId: b.person,
        origin: 'SUCCESSION',
        status: 'PUBLISHED',
        publishedLive: true,
      });
      // The draft's successor stays a draft (a resolution never publishes a draft).
      expect(sy).toMatchObject({ status: 'DRAFT', publishedRevision: null });
      expect(await row(x.id)).toMatchObject({ status: 'CANCELLED', publishedLive: false });
    });

    it('a REASSIGN target in another program, or the changed assignment itself, is refused', async () => {
      const a = await fresh();
      const elsewhere = await fresh(otherProgram);
      await duty(a.assignment, d(12));
      const token = await endToken(owner, a.assignment, d(9));
      for (const target of [elsewhere.assignment, a.assignment]) {
        s.problem(
          await end(
            owner,
            a.assignment,
            {
              version: await assignmentVersion(app, a.assignment),
              endDate: d(9),
              scheduleResolution: {
                acknowledgeWarnings: [UNDELIVERABLE],
                impactToken: token,
                uncovered: { action: 'REASSIGN', toAssignmentId: target },
              },
            },
            randomUUID(),
          ),
          400,
          'VALIDATION_FAILED',
        );
      }
    });

    it('an end that would strand a started duty is ASSIGNMENT_HAS_STARTED_DUTIES (S37, owner decision ST)', async () => {
      const a = await fresh();
      const started = await s.duty(owner, {
        assignmentId: a.assignment,
        localDate: d(-1),
        localStartTime: '09:00',
        localEndTime: '10:00',
        backfill: true,
      });
      const problem = s.problem(
        await end(owner, a.assignment, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(-2),
        }),
        409,
        'ASSIGNMENT_HAS_STARTED_DUTIES',
      );
      expect(problem.scheduleImpact?.startedOccurrences).toBe(1);
      expect(await row(started.id)).toMatchObject({ status: 'DRAFT' });
    });

    it('the actor cannot resolve an impact involving their own duties (R6)', async () => {
      const a = await fresh();
      await duty(a.assignment, d(13));
      const token = await endToken(owner, a.assignment, d(9));
      await prisma.user.update({ where: { id: admin.user.id }, data: { personId: a.person } });
      try {
        s.problem(
          await end(
            admin,
            a.assignment,
            {
              version: await assignmentVersion(app, a.assignment),
              endDate: d(9),
              scheduleResolution: {
                acknowledgeWarnings: [UNDELIVERABLE],
                impactToken: token,
                uncovered: { action: 'CANCEL' },
              },
            },
            randomUUID(),
          ),
          403,
          'FORBIDDEN',
        );
      } finally {
        await prisma.user.update({ where: { id: admin.user.id }, data: { personId: null } });
      }
    });

    it('a manager without schedule access gets the refusal without counts or token', async () => {
      const a = await fresh();
      await duty(a.assignment, d(14));
      const role = await customRole(
        app,
        'Assignment manager',
        ['workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(
        app,
        'Synthetic Assignment Manager',
        role,
        'PROGRAM',
        program,
      );
      const problem = s.problem(
        await end(manager, a.assignment, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(9),
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(problem.scheduleImpact).toBeUndefined();
      // The preview gives the same manager counts only (no items, no token).
      const preview = scheduleImpactPreviewSchema.parse(
        s.ok(
          await s.call(
            manager,
            'get',
            `/assignments/${a.assignment}/schedule-impact?change=END&date=${d(9)}`,
          ),
          200,
        ).body,
      );
      expect(preview).toMatchObject({ detailed: false, impactToken: null });
      expect(preview.categories.H1).toEqual([]);
    });
  });

  describe('security review fixes (M1, M2, L1)', () => {
    it('M1: a program-scoped manager cannot resolve an impact on an organization-managed slot', async () => {
      const a = await fresh();
      const date = d(24);
      await t.save(owner, {
        programId: program,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:maghrib',
            localStartTime: '17:00',
            localEndTime: '17:30',
            management: 'ORGANIZATION',
            holders: [{ assignmentId: a.assignment }],
          },
        ],
      });
      const role = await customRole(
        app,
        'Program scheduler',
        ['workforce.read', 'assignments.manage', 'schedules.read', 'schedules.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(
        app,
        'Synthetic Program Scheduler',
        role,
        'PROGRAM',
        program,
      );
      // The manager's refusal carries no token (they may not resolve it).
      const refusal = s.problem(
        await end(manager, a.assignment, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(9),
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(refusal.scheduleImpact?.impactToken).toBeUndefined();
      // Even with a valid token (the Owner's), the resolution is refused.
      const token = await endToken(owner, a.assignment, d(9));
      s.problem(
        await end(
          manager,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(9),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        403,
        'FORBIDDEN',
      );
      const held = await prisma.shiftOccurrence.findMany({
        where: { assignmentId: a.assignment, slotId: { not: null } },
      });
      expect(held.every((o) => o.status !== 'CANCELLED')).toBe(true);
    });

    it('M2: the impact preview of an assignment hidden by age protection is a 404', async () => {
      const minor = await s.person(owner, 'KNOWN_MINOR');
      const engagement = await s.engagement(owner, minor, {
        kind: 'VOLUNTEER',
        startDate: d(-30),
      });
      const assignment = await s.assignment(owner, engagement.id, {
        positionId: position,
        programId: program,
        startDate: d(-30),
      });
      const role = await customRole(
        app,
        'Assignment manager (no minors)',
        ['workforce.read', 'assignments.manage'],
        ['PROGRAM'],
      );
      const manager = await scopedActor(app, 'Synthetic Manager', role, 'PROGRAM', program);
      s.problem(
        await s.call(manager, 'get', `/assignments/${assignment.id}/schedule-impact?change=CANCEL`),
        404,
        'NOT_FOUND',
      );
      // The Owner (organization scope, read_minors) gets the preview.
      s.ok(
        await s.call(owner, 'get', `/assignments/${assignment.id}/schedule-impact?change=CANCEL`),
        200,
      );
    });

    it('L1: a published duty’s cancellation carries its published values, not an unpublished edit', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(26), '09:00', '10:00');
      await publishRange(program, d(26), d(26));
      s.ok(
        await s.call(owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: (await row(x.id)).version,
          localStartTime: '13:00',
          localEndTime: '14:00',
          reason: 'Synthetic unpublished retime',
        }),
        200,
      );
      const published = await row(x.id);
      const token = await endToken(owner, a.assignment, d(9));
      s.ok(
        await end(
          owner,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(9),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      const after = await row(x.id);
      expect(after).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      expect(after.publishedStartAt?.toISOString()).toBe(published.publishedStartAt?.toISOString());
      expect(after.startAt.toISOString()).toBe(published.publishedStartAt?.toISOString());
    });
  });

  describe('P32-10 acceptance review (F1–F5, H1–H3)', () => {
    let manager: Actor;
    beforeAll(async () => {
      // Schedules and assignments in the program, but NOT schedules.publish.
      const role = await customRole(
        app,
        'Scheduler without publish',
        ['workforce.read', 'assignments.manage', 'schedules.read', 'schedules.manage'],
        ['PROGRAM'],
      );
      manager = await scopedActor(app, 'Synthetic Non-Publisher', role, 'PROGRAM', program);
    });

    it('F1: without schedules.publish, a REASSIGN publishes only the cancellation; the successor stays a draft', async () => {
      const a = await fresh();
      const b = await fresh();
      const x = await duty(a.assignment, d(40));
      await publishRange(program, d(40), d(40));
      const refusal = s.problem(
        await end(manager, a.assignment, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(39),
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      const key = randomUUID();
      s.ok(
        await end(
          manager,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(39),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              uncovered: { action: 'REASSIGN', toAssignmentId: b.assignment },
            },
          },
          key,
        ),
        200,
      );
      expect(await row(x.id)).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      const successor = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { succeedsOccurrenceId: x.id },
      });
      expect(successor).toMatchObject({ assignmentId: b.assignment, status: 'DRAFT' });
      expect(successor.publishedRevision).toBeNull();
      // F5: the resolution records exactly what it did, with the Idempotency-Key.
      const record = await prisma.scheduleImpactResolution.findFirstOrThrow({
        where: { assignmentIds: { has: a.assignment } },
      });
      expect(record.resolution).toMatchObject({
        cancelled: [x.id],
        successors: [{ from: x.id, to: successor.id, published: false }],
        idempotencyKey: key,
        changes: [{ assignmentId: a.assignment, change: 'END', date: d(39) }],
      });
      const pub = await prisma.schedulePublication.findUniqueOrThrow({
        where: { id: record.publicationId as string },
        include: { items: true },
      });
      expect(pub.items.map((i) => i.subjectId)).toEqual([x.id]);
    });

    it('F1: without schedules.publish, a transfer MOVE leaves the recreated duty as a draft', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(41));
      await publishRange(program, d(41), d(41));
      const otherRole = await customRole(
        app,
        'Scheduler without publish (both programs)',
        ['workforce.read', 'assignments.manage', 'schedules.read', 'schedules.manage'],
        ['ORGANIZATION'],
      );
      const orgManager = await scopedActorOrg(otherRole);
      const patch = (extra: Record<string, unknown>, key?: string) =>
        s.call(
          orgManager,
          'patch',
          `/assignments/${a.assignment}`,
          { programId: otherProgram, reason: 'Synthetic transfer', ...extra },
          key,
        );
      const refusal = s.problem(
        await patch({ version: await assignmentVersion(app, a.assignment) }),
        409,
        'SCHEDULE_IMPACT',
      );
      s.ok(
        await patch(
          {
            version: await assignmentVersion(app, a.assignment),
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
      expect(await row(x.id)).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      expect(
        await prisma.shiftOccurrence.findFirstOrThrow({ where: { succeedsOccurrenceId: x.id } }),
      ).toMatchObject({ programId: otherProgram, status: 'DRAFT', publishedRevision: null });
    });

    it('F2: a pending cancellation is published with the published values, not the unpublished edit', async () => {
      const a = await fresh();
      const x = await duty(a.assignment, d(42), '09:00', '10:00');
      await publishRange(program, d(42), d(42));
      const before = await row(x.id);
      s.ok(
        await s.call(owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: before.version,
          localStartTime: '15:00',
          localEndTime: '16:00',
          label: 'Unpublished label',
          reason: 'Synthetic unpublished retime',
        }),
        200,
      );
      s.ok(
        await s.call(owner, 'post', `/schedules/occurrences/${x.id}/cancel`, {
          version: (await row(x.id)).version,
          reason: 'Synthetic pending cancellation',
          reasonCategory: 'SCHEDULE_CHANGE',
        }),
        200,
      );
      const token = await endToken(owner, a.assignment, d(39));
      s.ok(
        await end(
          owner,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(39),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      const after = await row(x.id);
      expect(after).toMatchObject({ status: 'CANCELLED', publishedLive: false, label: null });
      expect(after.publishedStartAt?.toISOString()).toBe(before.publishedStartAt?.toISOString());
      const published = await prisma.shiftOccurrenceRevision.findFirstOrThrow({
        where: { occurrenceId: x.id, revision: after.publishedRevision as number },
      });
      expect(published).toMatchObject({
        changeReason: 'ASSIGNMENT_IMPACT',
        cancellationCategory: 'ASSIGNMENT_ENDED',
        label: null,
      });
    });

    it('F4: Phase 2 changes without a resolution ignore the Idempotency-Key header, as before', async () => {
      const a = await fresh();
      s.ok(
        await s.call(
          owner,
          'patch',
          `/assignments/${a.assignment}`,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(200),
            reason: 'Synthetic correction',
          },
          'not-a-uuid',
        ),
        200,
      );
    });

    it('H1: a REASSIGN successor that collides with the target’s duty is a 409, not a 500', async () => {
      const a = await fresh();
      const b = await fresh();
      await duty(a.assignment, d(43), '09:00', '10:00');
      await duty(b.assignment, d(43), '09:30', '10:30');
      const token = await endToken(owner, a.assignment, d(39));
      s.problem(
        await end(
          owner,
          a.assignment,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(39),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: token,
              uncovered: { action: 'REASSIGN', toAssignmentId: b.assignment },
            },
          },
          randomUUID(),
        ),
        409,
        'CONFLICT',
      );
    });

    it('H3: a correction that transfers and shortens at once resolves templates consistently', async () => {
      const a = await fresh();
      const template = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [3],
        startDate: d(50),
        endDate: d(120),
        localStartTime: '10:00',
        localEndTime: '11:00',
      });
      const patch = (extra: Record<string, unknown>, key?: string) =>
        s.call(
          owner,
          'patch',
          `/assignments/${a.assignment}`,
          {
            programId: otherProgram,
            endDate: d(90),
            reason: 'Synthetic transfer and end',
            ...extra,
          },
          key,
        );
      const refusal = s.problem(
        await patch({ version: await assignmentVersion(app, a.assignment) }),
        409,
        'SCHEDULE_IMPACT',
      );
      s.ok(
        await patch(
          {
            version: await assignmentVersion(app, a.assignment),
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
      expect(
        await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: template.template.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      const copy = await prisma.scheduleTemplate.findFirstOrThrow({
        where: { assignmentId: a.assignment, programId: otherProgram },
      });
      expect(copy.status).toBe('DRAFT');
      expect(copy.endDate?.toISOString().slice(0, 10)).toBe(d(90));
      expect(await s.violations()).toEqual([]);
    });
  });

  describe('assignment cancel (S37)', () => {
    it('is refused with a published duty; with drafts only, CANCEL resolves it', async () => {
      const a = await fresh();
      await duty(a.assignment, d(15));
      await publishRange(program, d(15), d(15));
      s.problem(
        await s.call(owner, 'post', `/assignments/${a.assignment}/cancel`, {
          version: await assignmentVersion(app, a.assignment),
          reason: 'Synthetic cancellation',
        }),
        409,
        'ASSIGNMENT_HAS_STARTED_DUTIES',
      );
      const b = await fresh();
      const x = await duty(b.assignment, d(16));
      const problem = s.problem(
        await s.call(owner, 'post', `/assignments/${b.assignment}/cancel`, {
          version: await assignmentVersion(app, b.assignment),
          reason: 'Synthetic cancellation',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      s.ok(
        await s.call(
          owner,
          'post',
          `/assignments/${b.assignment}/cancel`,
          {
            version: await assignmentVersion(app, b.assignment),
            reason: 'Synthetic cancellation',
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: problem.scheduleImpact?.impactToken,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      expect(await row(x.id)).toMatchObject({ status: 'CANCELLED' });
    });
  });

  describe('transfer (S17, R4.5; owner decisions TR and SL)', () => {
    it('MOVE_WITH_ASSIGNMENT recreates future duties in the new program; started duties stay; templates are ended and copied', async () => {
      const a = await fresh();
      const past = await s.duty(owner, {
        assignmentId: a.assignment,
        localDate: d(-1),
        localStartTime: '09:00',
        localEndTime: '10:00',
        backfill: true,
      });
      const future = await duty(a.assignment, d(3));
      await publishRange(program, d(-1), d(3), ['STARTED_DUTY_CHANGE']);
      const template = await s.template(owner, {
        assignmentId: a.assignment,
        weekdays: [6],
        startDate: d(20),
        localStartTime: '10:00',
        localEndTime: '11:00',
      });
      const patch = (extra: Record<string, unknown>, key?: string) =>
        s.call(
          owner,
          'patch',
          `/assignments/${a.assignment}`,
          { programId: otherProgram, reason: 'Synthetic transfer', ...extra },
          key,
        );
      const problem = s.problem(
        await patch({ version: await assignmentVersion(app, a.assignment) }),
        409,
        'SCHEDULE_IMPACT',
      );
      expect(problem.scheduleImpact?.change).toBe('TRANSFER');
      s.ok(
        await patch(
          {
            version: await assignmentVersion(app, a.assignment),
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: problem.scheduleImpact?.impactToken,
              transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      expect(await row(past.id)).toMatchObject({ programId: program, status: 'PUBLISHED' });
      expect(await row(future.id)).toMatchObject({ status: 'CANCELLED', publishedLive: false });
      const successor = await prisma.shiftOccurrence.findFirstOrThrow({
        where: { succeedsOccurrenceId: future.id },
      });
      expect(successor).toMatchObject({
        assignmentId: a.assignment,
        programId: otherProgram,
        origin: 'SUCCESSION',
        status: 'PUBLISHED',
      });
      expect(
        await prisma.scheduleTemplate.findUniqueOrThrow({ where: { id: template.template.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      const copy = await prisma.scheduleTemplate.findFirstOrThrow({
        where: { assignmentId: a.assignment, programId: otherProgram },
      });
      expect(copy.status).toBe('DRAFT');
      expect(await s.violations()).toEqual([]);
    });

    it('slot duties need an explicit slotDuties choice on MOVE_WITH_ASSIGNMENT (owner decision SL)', async () => {
      const a = await fresh();
      const date = d(4);
      await t.save(owner, {
        programId: program,
        from: date,
        to: date,
        cells: [
          {
            localDate: date,
            seriesKey: 'salah:fajr',
            localStartTime: '06:00',
            localEndTime: '06:30',
            holders: [{ assignmentId: a.assignment }],
          },
        ],
      });
      const patch = (extra: Record<string, unknown>, key?: string) =>
        s.call(
          owner,
          'patch',
          `/assignments/${a.assignment}`,
          { programId: otherProgram, reason: 'Synthetic transfer', ...extra },
          key,
        );
      const problem = s.problem(
        await patch({ version: await assignmentVersion(app, a.assignment) }),
        409,
        'SCHEDULE_IMPACT',
      );
      const resolution = {
        acknowledgeWarnings: [UNDELIVERABLE],
        impactToken: problem.scheduleImpact?.impactToken,
        transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
      };
      s.problem(
        await patch(
          { version: await assignmentVersion(app, a.assignment), scheduleResolution: resolution },
          randomUUID(),
        ),
        400,
        'VALIDATION_FAILED',
      );
      s.ok(
        await patch(
          {
            version: await assignmentVersion(app, a.assignment),
            scheduleResolution: {
              ...resolution,
              slotDuties: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      const slotDuties = await prisma.shiftOccurrence.findMany({
        where: { assignmentId: a.assignment, slotId: { not: null } },
      });
      expect(slotDuties.every((o) => o.status === 'CANCELLED')).toBe(true);
    });
  });

  describe('engagement end (R4.6)', () => {
    it('one resolution applies to every ended assignment', async () => {
      const person = await s.person(owner);
      const engagement = await s.engagement(owner, person, {
        kind: 'EMPLOYMENT',
        startDate: d(-30),
      });
      const one = await s.assignment(owner, engagement.id, {
        positionId: position,
        programId: program,
        startDate: d(-30),
      });
      const two = await s.assignment(owner, engagement.id, {
        positionId: position,
        programId: otherProgram,
        startDate: d(-30),
      });
      const x = await duty(one.id, d(20));
      const y = await duty(two.id, d(21));
      const version = (await prisma.engagement.findUniqueOrThrow({ where: { id: engagement.id } }))
        .version;
      const call = (extra: Record<string, unknown>, key?: string) =>
        s.call(
          owner,
          'post',
          `/engagements/${engagement.id}/end`,
          {
            version,
            endDate: d(10),
            endReasonCategory: 'RESIGNED',
            reason: 'Synthetic engagement end',
            ...extra,
          },
          key,
        );
      const problem = s.problem(await call({}), 409, 'SCHEDULE_IMPACT');
      expect(problem.scheduleImpact?.occurrences).toBe(2);
      s.ok(
        await call(
          {
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: problem.scheduleImpact?.impactToken,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
        200,
      );
      expect((await row(x.id)).status).toBe('CANCELLED');
      expect((await row(y.id)).status).toBe('CANCELLED');
    });
  });

  describe('move-future-duties (S16 helper) and program deactivation (C3)', () => {
    it('moves unstarted duties to another assignment of the same person', async () => {
      const a = await fresh();
      const second = await s.assignment(owner, a.engagement, {
        positionId: await s.position(owner, `Senior Teacher ${s.letters()}`),
        programId: program,
        startDate: d(-30),
      });
      const x: ShiftOccurrence = await duty(a.assignment, d(25));
      await publishRange(program, d(25), d(25));
      const res = moveFutureDutiesResponseSchema.parse(
        s.ok(
          await s.call(
            owner,
            'post',
            `/schedules/assignments/${a.assignment}/move-future-duties`,
            {
              acknowledgeWarnings: [UNDELIVERABLE],
              version: await assignmentVersion(app, a.assignment),
              toAssignmentId: second.id,
              fromDate: d(1),
              previewToken: await movePreviewToken(app, owner, a.assignment, second.id, d(1)),
              reason: 'Synthetic position change',
            },
            randomUUID(),
          ),
          200,
        ).body,
      );
      expect(res.moved).toHaveLength(1);
      expect(res.moved[0]?.from).toBe(x.id);
      expect(await row(res.moved[0]?.to as string)).toMatchObject({
        assignmentId: second.id,
        status: 'PUBLISHED',
        origin: 'SUCCESSION',
      });
      // Another person's assignment is not a valid target.
      const other = await fresh();
      s.problem(
        await s.call(
          owner,
          'post',
          `/schedules/assignments/${second.id}/move-future-duties`,
          {
            acknowledgeWarnings: [UNDELIVERABLE],
            version: await assignmentVersion(app, second.id),
            toAssignmentId: other.assignment,
            fromDate: d(1),
            previewToken: STALE_MOVE_TOKEN,
            reason: 'Synthetic position change',
          },
          randomUUID(),
        ),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('a program with future duties cannot be deactivated', async () => {
      const lone = await s.program(owner, `Synthetic Deactivation ${s.letters()}`);
      const a = await fresh(lone);
      await duty(a.assignment, d(30));
      const version = (await prisma.program.findUniqueOrThrow({ where: { id: lone } })).version;
      const problem = s.problem(
        await s.call(owner, 'post', `/organization/programs/${lone}/deactivate`, {
          version,
          reason: 'Synthetic deactivation',
        }),
        409,
        'CONFLICT',
      );
      expect(problem.detail).toMatch(/future scheduled duty/);
    });
  });
});
