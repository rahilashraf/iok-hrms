import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { publicationSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor } from './support/access.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { reviewInSequence, withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.2: publication and workforce-impact races through the real API on
 * PostgreSQL 17 (synthetic data). Each race runs many laps; every outcome must be one of the
 * documented ones, nothing may be silently lost or half-applied, and the invariant view stays
 * empty (R4.7 races; TEST-AND-ACCEPTANCE-PLAN concurrency rows for 3.2).
 */
describe('publication and impact concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let w: ScopedWorld;
  let owner: Actor;
  let program: string;
  let otherProgram: string;
  let position: string;
  const LAPS = 12;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  async function fresh(programId = program, ageCategory?: 'KNOWN_ADULT') {
    const person = await s.person(owner, ageCategory);
    const engagement = await s.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assignment = await s.assignment(owner, engagement.id, {
      positionId: position,
      programId,
      startDate: d(-30),
    });
    return { person, engagement: engagement.id, assignment: assignment.id };
  }

  const duty = (assignmentId: string, date: string, from = '09:00', to = '10:00') =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const publish = (actor: Actor, programId: string, from: string, to: string) =>
    withPreviewToken(s, actor, ackUndeliverable({ programId, from, to })).then((body) =>
      s.call(actor, 'post', '/schedules/publications', body, randomUUID()),
    );

  /** Milliseconds encoded in a UUIDv7. */
  const uuidTime = (id: string) => Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);

  /** Every published revision equals a snapshot named by exactly one publication item. */
  async function publishedConsistently(ids: string[]): Promise<void> {
    const rows = await prisma.$queryRaw<{ id: string; ok: boolean }[]>`
      SELECT o.id, (o.published_revision IS NULL OR (
        SELECT count(*) FROM schedule_publication_items i
        WHERE i.subject_type = 'OCCURRENCE' AND i.subject_id = o.id
          AND i.subject_revision = o.published_revision) = 1) AS ok
      FROM shift_occurrences o WHERE o.id = ANY(${ids}::uuid[])`;
    expect(rows.filter((r) => !r.ok)).toEqual([]);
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
    w = await buildScopedWorld(app, today);
    owner = w.actors.owner;
    program = await s.program(owner, `Synthetic Race School ${s.letters()}`);
    otherProgram = await s.program(owner, `Synthetic Race Weekend ${s.letters()}`);
    position = await s.position(owner, `Teacher ${s.letters()}`);
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  it('publish vs edit: the edit is either published or still pending, never lost', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      const date = d(5 + (lap % 20));
      const x = await duty(a.assignment, date);
      const [pub, edit] = await Promise.all([
        publish(owner, program, date, date),
        s.call(owner, 'patch', `/schedules/occurrences/${x.id}`, {
          version: x.version,
          localStartTime: '11:00',
          localEndTime: '12:00',
          reason: 'Synthetic race edit',
        }),
      ]);
      expect([201, 409]).toContain(pub.status); // 409: CONFLICT (serialization), retryable
      expect([200, 409]).toContain(edit.status); // 409: stale version after the publication
      const o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } });
      if (edit.status === 200) {
        // The edit is the working copy; published either includes it or it is pending.
        expect(o.localStartTime.toISOString().slice(11, 16)).toBe('11:00');
        if (o.publishedRevision !== null && o.publishedRevision !== o.revision) {
          expect(o.revision).toBeGreaterThan(o.publishedRevision);
        }
      }
      await publishedConsistently([x.id]);
    }
    expect(await s.violations()).toEqual([]);
  }, 300_000);

  it('concurrent publications of one range: every pending item is published exactly once', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      const date = d(30 + (lap % 20));
      const ids = [
        (await duty(a.assignment, date)).id,
        (await duty(a.assignment, date, '12:00', '13:00')).id,
      ];
      // P38C-L2: each publisher reviews first, one preview after another (two previews of one
      // user at once are refused by the per-user preview limit); then the publications race, so
      // owner against owner is again two real publication attempts.
      const { reviewed, statuses } = await reviewInSequence(
        s,
        [owner, owner, w.actors.admin].map((actor) => ({
          actor,
          body: ackUndeliverable({ programId: program, from: date, to: date }),
        })),
      );
      expect(statuses).toEqual([200, 200, 200]);
      expect(statuses.filter((status) => status === 429)).toEqual([]);
      const results = await Promise.all(
        reviewed.map(({ actor, body }) =>
          s.call(actor, 'post', '/schedules/publications', body, randomUUID()),
        ),
      );
      for (const r of results) expect([201, 409]).toContain(r.status);
      const ok = results
        .filter((r) => r.status === 201)
        .map((r) => publicationSchema.parse(r.body));
      expect(ok.length).toBeGreaterThan(0);
      const items = ok
        .flatMap((p) => p.items.map((i) => i.subjectId))
        .filter((id) => ids.includes(id));
      expect(items.sort()).toEqual([...ids].sort());
      await publishedConsistently(ids);
    }
  }, 300_000);

  it('publish vs assignment end with a resolution: the resolution is applied or its token is stale, never half-done', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      const date = d(60 + (lap % 20));
      const x = await duty(a.assignment, date);
      const refusal = s.problem(
        await s.call(owner, 'post', `/assignments/${a.assignment}/end`, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(1),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic race end',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      const [pub, end] = await Promise.all([
        publish(owner, program, date, date),
        s.call(
          owner,
          'post',
          `/assignments/${a.assignment}/end`,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(1),
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic race end',
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
      ]);
      expect([201, 409]).toContain(pub.status);
      expect([200, 409]).toContain(end.status);
      if (end.status === 409) {
        expect(['SCHEDULE_IMPACT_CHANGED', 'CONFLICT']).toContain(
          (end.body as { code?: string }).code,
        );
      }
      const o = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: x.id } });
      const assignment = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      if (end.status === 200) {
        expect(assignment.endDate?.toISOString().slice(0, 10)).toBe(d(1));
        expect(o.status).toBe('CANCELLED');
        expect(o.publishedLive).toBe(false);
      } else {
        expect(assignment.endDate).toBeNull();
        expect(o.status).not.toBe('CANCELLED');
      }
      await publishedConsistently([x.id]);
    }
    expect(await s.violations()).toEqual([]);
  }, 300_000);

  it('impact token vs a concurrent schedule change: a stale token never silently resolves', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      await duty(a.assignment, d(90 + (lap % 20)));
      const refusal = s.problem(
        await s.call(owner, 'post', `/assignments/${a.assignment}/end`, {
          version: await assignmentVersion(app, a.assignment),
          endDate: d(1),
          endReasonCategory: 'COMPLETED',
          reason: 'Synthetic race end',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      const [added, end] = await Promise.all([
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: a.assignment,
          localDate: d(120 + (lap % 20)),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'Synthetic race add',
        }),
        s.call(
          owner,
          'post',
          `/assignments/${a.assignment}/end`,
          {
            version: await assignmentVersion(app, a.assignment),
            endDate: d(1),
            endReasonCategory: 'COMPLETED',
            reason: 'Synthetic race end',
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              uncovered: { action: 'CANCEL' },
            },
          },
          randomUUID(),
        ),
      ]);
      if (end.status === 200) {
        // The end went first: the add then fell outside the assignment and was refused.
        expect(added.status).not.toBe(201);
      } else {
        expect(end.status).toBe(409);
        expect(['SCHEDULE_IMPACT_CHANGED', 'CONFLICT']).toContain(
          (end.body as { code?: string }).code,
        );
      }
      const live = await prisma.shiftOccurrence.count({
        where: {
          assignmentId: a.assignment,
          status: { not: 'CANCELLED' },
          localDate: { gt: new Date(`${d(1)}T00:00:00Z`) },
        },
      });
      const assignment = await prisma.assignment.findUniqueOrThrow({ where: { id: a.assignment } });
      if (assignment.endDate !== null) expect(live).toBe(0);
    }
    expect(await s.violations()).toEqual([]);
  }, 300_000);

  it('transfer vs scheduling: a duty created during a transfer is never stranded in the old program', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      await duty(a.assignment, d(150 + (lap % 20)));
      const refusal = s.problem(
        await s.call(owner, 'patch', `/assignments/${a.assignment}`, {
          version: await assignmentVersion(app, a.assignment),
          programId: otherProgram,
          reason: 'Synthetic race transfer',
        }),
        409,
        'SCHEDULE_IMPACT',
      );
      const [added, transfer] = await Promise.all([
        s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: a.assignment,
          localDate: d(180 + (lap % 20)),
          localStartTime: '09:00',
          localEndTime: '10:00',
          reason: 'Synthetic race add',
        }),
        s.call(
          owner,
          'patch',
          `/assignments/${a.assignment}`,
          {
            version: await assignmentVersion(app, a.assignment),
            programId: otherProgram,
            reason: 'Synthetic race transfer',
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              transfer: { action: 'MOVE_WITH_ASSIGNMENT' },
            },
          },
          randomUUID(),
        ),
      ]);
      expect([200, 409]).toContain(transfer.status);
      expect([201, 409]).toContain(added.status);
      const stranded = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM shift_occurrences o JOIN assignments x ON x.id = o.assignment_id
        WHERE o.assignment_id = ${a.assignment}::uuid AND o.status <> 'CANCELLED'
          AND o.start_at > now() AND o.program_id <> x.program_id`;
      expect(Number(stranded[0]?.n ?? 0n)).toBe(0);
    }
    expect(await s.violations()).toEqual([]);
  }, 300_000);

  it('protected-person correction vs a program publication: a minor’s duty is never published by a publisher who cannot see minors', async () => {
    const role = await customRole(
      app,
      'Race publisher',
      ['schedules.read', 'schedules.publish', 'schedules.manage', 'workforce.read'],
      ['PROGRAM'],
    );
    const publisher = await scopedActor(app, 'Synthetic Race Publisher', role, 'PROGRAM', program);
    for (let lap = 0; lap < LAPS; lap++) {
      const a = await fresh();
      const date = d(210 + (lap % 20));
      const x = await duty(a.assignment, date);
      const version = (
        s.ok(await s.call(owner, 'get', `/people/${a.person}`), 200).body as { version: number }
      ).version;
      const [pub, correction] = await Promise.all([
        publish(publisher, program, date, date),
        s.call(w.actors.safeguarding, 'post', `/people/${a.person}/age-classification`, {
          version,
          ageCategory: 'KNOWN_MINOR',
          reason: 'Synthetic age correction',
        }),
      ]);
      expect([201, 409]).toContain(pub.status);
      expect([200, 409]).toContain(correction.status);
      if (pub.status === 201) {
        const p = publicationSchema.parse(pub.body);
        const correctionEvent = await prisma.auditEvent.findFirst({
          where: { action: 'workforce.person.age_reclassified', subjectId: a.person },
        });
        if (p.items.some((i) => i.subjectId === x.id) && correctionEvent) {
          // Both lock the Person: if the duty was published, the publication held the lock
          // first, so the correction (and its audit event) came after it (UUIDv7 time order).
          expect(uuidTime(p.id)).toBeLessThanOrEqual(uuidTime(correctionEvent.id));
        }
      }
      await publishedConsistently([x.id]);
    }
    expect(await s.violations()).toEqual([]);
  }, 300_000);
});
