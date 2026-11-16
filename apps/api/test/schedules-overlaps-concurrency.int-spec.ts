import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  overlapAuthorizationSchema,
  overlapListResponseSchema,
  revokeOverlapAuthorizationResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, grantRole } from './support/access.js';
import { assignmentVersion, scheduleClient } from './support/schedules.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

/**
 * Phase 3, Batch 3.3: overlap-authorization races through the real API on PostgreSQL 17
 * (synthetic data). Every lap's outcome must be one of the documented ones; nothing is
 * partially committed; a published overlap is never unauthorized unless a revocation listed it;
 * and the invariant view stays empty.
 */
describe('overlap authorization concurrency (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let w: ScopedWorld;
  let owner: Actor;
  let school: string;
  let hifdh: string;
  let position: string;
  let approverRole: string;
  const LAPS = 10;
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);

  async function person(start = d(-30)) {
    const p = await s.person(owner);
    const e = await s.engagement(owner, p, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const assign = async (programId: string) =>
      (await s.assignment(owner, e.id, { positionId: position, programId, startDate: start })).id;
    return { person: p, school: await assign(school), hifdh: await assign(hifdh) };
  }

  const duty = (assignmentId: string, date: string, from: string, to: string) =>
    s.duty(owner, { assignmentId, localDate: date, localStartTime: from, localEndTime: to });

  const authorize = (actor: Actor, body: Record<string, unknown>) =>
    s.call(actor, 'post', '/schedules/overlap-authorizations', {
      compatibilityStatement: 'Synthetic: same room, compatible duties.',
      reason: 'Synthetic race approval',
      ...body,
    });

  const standing = (p: { person: string; school: string; hifdh: string }) => ({
    personId: p.person,
    assignmentAId: p.school,
    assignmentBId: p.hifdh,
    kind: 'STANDING',
  });

  const revoke = (actor: Actor, id: string, version: number) =>
    s.call(actor, 'post', `/schedules/overlap-authorizations/${id}/revoke`, {
      version,
      reason: 'Synthetic race revocation',
    });

  const publish = (programId: string, date: string) =>
    withPreviewToken(s, owner, ackUndeliverable({ programId, from: date, to: date })).then((body) =>
      s.call(owner, 'post', '/schedules/publications', body, randomUUID()),
    );

  /** The Person's published overlaps that are not authorized. */
  const unauthorizedPublished = async (personId: string, date: string) =>
    overlapListResponseSchema.parse(
      s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/overlaps?from=${date}&to=${date}&personId=${personId}&view=PUBLISHED&status=UNAUTHORIZED`,
        ),
        200,
      ).body,
    ).items;

  const active = (personId: string) =>
    prisma.overlapAuthorization.count({ where: { personId, status: 'ACTIVE' } });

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
    school = await s.program(owner, `Synthetic Race School ${s.letters()}`);
    hifdh = await s.program(owner, `Synthetic Race Hifdh ${s.letters()}`);
    position = await s.position(owner, `Teacher ${s.letters()}`);
    approverRole = await customRole(
      app,
      'Race overlap approver',
      ['schedules.read', 'schedules.approve_overlap', 'workforce.read'],
      ['PROGRAM'],
    );
  });

  afterAll(async () => {
    expect(await s.violations()).toEqual([]);
    await app.close();
  });

  it('concurrent conflicting STANDING approvals: exactly one succeeds (O4)', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const results = await Promise.all(
        Array.from({ length: 4 }, () => authorize(owner, standing(p))),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
      expect(await active(p.person)).toBe(1);
    }
  }, 300_000);

  it('concurrent overlapping TEMPORARY approvals: exactly one succeeds; disjoint ranges both do', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const temp = (from: number, to: number) =>
        authorize(owner, { ...standing(p), kind: 'TEMPORARY', validFrom: d(from), validTo: d(to) });
      const clash = await Promise.all([temp(1, 5), temp(3, 8)]);
      expect(clash.map((r) => r.status).sort()).toEqual([201, 409]);
      const disjoint = await Promise.all([temp(20, 22), temp(23, 25)]);
      expect(disjoint.map((r) => r.status)).toEqual([201, 201]);
      expect(await active(p.person)).toBe(3);
    }
  }, 300_000);

  it('approve vs revoke: two revocations of one authorization, and a fresh approval racing a revocation', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const a = overlapAuthorizationSchema.parse(
        s.ok(await authorize(owner, standing(p)), 201).body,
      );
      const twice = await Promise.all([revoke(owner, a.id, 1), revoke(owner, a.id, 1)]);
      expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
      const b = overlapAuthorizationSchema.parse(
        s.ok(await authorize(owner, standing(p)), 201).body,
      );
      const [approve, rev] = await Promise.all([
        authorize(owner, standing(p)),
        revoke(owner, b.id, 1),
      ]);
      expect(rev.status).toBe(200);
      // The new approval either came first (duplicate of b: 409) or after the revocation (201).
      expect([201, 409]).toContain(approve.status);
      expect(await active(p.person)).toBe(approve.status === 201 ? 1 : 0);
      const rows = await prisma.overlapAuthorization.findMany({ where: { personId: p.person } });
      expect(rows.every((r) => (r.status === 'REVOKED') === (r.revokedAt !== null))).toBe(true);
    }
  }, 300_000);

  it('approve vs publish: an overlap is published only if the authorization committed first', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const date = d(40 + (lap % 20));
      await duty(p.school, date, '09:00', '12:00');
      const y = await duty(p.hifdh, date, '11:00', '13:00');
      s.ok(await publish(school, date), 201);
      const [approve, pub] = await Promise.all([
        authorize(owner, standing(p)),
        publish(hifdh, date),
      ]);
      expect(approve.status).toBe(201);
      // 201: the approval came before the preview. 422: the publication went first (blocked).
      // 409 (Batch 3.6, G7): the approval came between the preview, which showed the overlap
      // as blocking, and the publication; it is refused as stale. Only 201 publishes.
      expect([201, 409, 422]).toContain(pub.status);
      if (pub.status === 409) s.problem(pub, 409, 'PUBLICATION_PREVIEW_STALE');
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y.id } });
      expect(row.publishedRevision !== null).toBe(pub.status === 201);
      expect(await unauthorizedPublished(p.person, date)).toEqual([]);
    }
  }, 300_000);

  it('revoke vs publish: a published unauthorized overlap exists only when the revocation listed it', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const date = d(70 + (lap % 20));
      await duty(p.school, date, '09:00', '12:00');
      const y = await duty(p.hifdh, date, '11:00', '13:00');
      const a = overlapAuthorizationSchema.parse(
        s.ok(await authorize(owner, standing(p)), 201).body,
      );
      s.ok(await publish(school, date), 201);
      const [rev, pub] = await Promise.all([revoke(owner, a.id, 1), publish(hifdh, date)]);
      expect(rev.status).toBe(200);
      // 201: published before the revocation. 422: the revocation came before the preview
      // (blocked). 409 (Batch 3.6, G7): it came between the preview and the publication, which
      // is refused as stale. Only 201 publishes anything.
      expect([201, 409, 422]).toContain(pub.status);
      if (pub.status === 409) s.problem(pub, 409, 'PUBLICATION_PREVIEW_STALE');
      const affected = revokeOverlapAuthorizationResponseSchema.parse(rev.body).affected.count;
      const row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y.id } });
      // Published before the revocation (listed as affected), or blocked after it.
      expect(row.publishedRevision !== null).toBe(pub.status === 201);
      expect(affected).toBe(pub.status === 201 ? 1 : 0);
      expect((await unauthorizedPublished(p.person, date)).length).toBe(affected);
    }
  }, 300_000);

  it('review M1: a duty created for another Person during a publication, with a concurrent revocation, is never published unreported', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const date = d(130 + (lap % 20));
      // Keeps the publication busy for a moment (another Person's pending duty in the range).
      const filler = await person();
      await duty(filler.school, date, '06:00', '07:00');
      const p = await person();
      await duty(p.hifdh, date, '11:00', '13:00');
      const a = overlapAuthorizationSchema.parse(
        s.ok(await authorize(owner, standing(p)), 201).body,
      );
      s.ok(await publish(hifdh, date), 201);
      const [pub, created] = await Promise.all([
        publish(school, date),
        (async () => {
          const x = await duty(p.school, date, '09:00', '12:00');
          const rev = await revoke(owner, a.id, 1);
          return { x, rev };
        })(),
      ]);
      expect([201, 409, 422]).toContain(pub.status);
      expect(created.rev.status).toBe(200);
      const affected = revokeOverlapAuthorizationResponseSchema.parse(created.rev.body).affected
        .count;
      // Either x was published before the revocation (and reported), or it is not published.
      expect((await unauthorizedPublished(p.person, date)).length).toBe(affected);
    }
  }, 300_000);

  it('ONE_TIME approval vs an edit of a named duty: the approved interval is the one approved', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const date = d(100 + (lap % 20));
      const x = await duty(p.school, date, '09:00', '12:00');
      const y = await duty(p.hifdh, date, '11:00', '13:00');
      const [approve, edit] = await Promise.all([
        authorize(owner, { ...standing(p), kind: 'ONE_TIME', occurrenceIds: [x.id, y.id] }),
        s.call(owner, 'patch', `/schedules/occurrences/${y.id}`, {
          version: y.version,
          localStartTime: '10:00',
          reason: 'Synthetic race edit',
        }),
      ]);
      expect(approve.status).toBe(201);
      expect(edit.status).toBe(200);
      const auth = overlapAuthorizationSchema.parse(approve.body);
      const approved = auth.occurrences.find((o) => o.occurrenceId === y.id);
      const current = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: y.id } });
      const covered =
        approved !== undefined &&
        current.startAt.getTime() >= new Date(approved.approvedStartAt).getTime() &&
        current.endAt.getTime() <= new Date(approved.approvedEndAt).getTime();
      const status = overlapListResponseSchema
        .parse(
          s.ok(
            await s.call(
              owner,
              'get',
              `/schedules/overlaps?from=${date}&to=${date}&personId=${p.person}`,
            ),
            200,
          ).body,
        )
        .items.map((o) => o.status);
      expect(status).toEqual([covered ? 'AUTHORIZED' : 'UNAUTHORIZED']);
    }
  }, 300_000);

  it('approval vs assignment cancellation: never an authorization created for a cancelled assignment', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person(d(10));
      const [approve, cancel] = await Promise.all([
        authorize(owner, standing(p)),
        s.call(owner, 'post', `/assignments/${p.hifdh}/cancel`, {
          version: await assignmentVersion(app, p.hifdh),
          reason: 'Synthetic race cancellation',
        }),
      ]);
      expect(cancel.status).toBe(200);
      expect([201, 409]).toContain(approve.status);
      const rows = await prisma.overlapAuthorization.findMany({ where: { personId: p.person } });
      if (approve.status === 201) {
        // Approved first: the assignment was active when the authorization committed.
        const auth = overlapAuthorizationSchema.parse(approve.body);
        const event = await prisma.auditEvent.findFirstOrThrow({
          where: { action: 'workforce.assignment.cancelled', subjectId: p.hifdh },
        });
        expect(new Date(auth.approvedAt).getTime()).toBeLessThanOrEqual(event.occurredAt.getTime());
      } else {
        expect(rows).toEqual([]);
      }
    }
  }, 300_000);

  it('approval vs the approver losing the grant, or the Person becoming protected: never approved after either', async () => {
    for (let lap = 0; lap < LAPS; lap++) {
      const p = await person();
      const approver = await scopedActor(
        app,
        'Synthetic Race Approver',
        approverRole,
        'PROGRAM',
        school,
      );
      await grantRole(app, approver.user.id, { id: approverRole }, 'PROGRAM', { scopeId: hifdh });
      const grant = await prisma.userRoleGrant.findFirstOrThrow({
        where: { userId: approver.user.id, scopeId: hifdh, revokedAt: null },
      });
      const version = (
        s.ok(await s.call(owner, 'get', `/people/${p.person}`), 200).body as { version: number }
      ).version;
      const [approve, revokeGrant, correction] = await Promise.all([
        authorize(approver, standing(p)),
        s.call(owner, 'post', `/access/grants/${grant.id}/revoke`, { reason: 'Synthetic race' }),
        lap % 2 === 0
          ? s.call(w.actors.safeguarding, 'post', `/people/${p.person}/age-classification`, {
              version,
              ageCategory: 'KNOWN_MINOR',
              reason: 'Synthetic race age correction',
            })
          : Promise.resolve(null),
      ]);
      expect(revokeGrant.status).toBe(200);
      expect([201, 403, 404, 409]).toContain(approve.status);
      if (approve.status === 201) {
        const auth = overlapAuthorizationSchema.parse(approve.body);
        const grantRow = await prisma.userRoleGrant.findUniqueOrThrow({ where: { id: grant.id } });
        expect(new Date(auth.approvedAt).getTime()).toBeLessThanOrEqual(
          (grantRow.revokedAt as Date).getTime(),
        );
        if (correction?.status === 200) {
          const event = await prisma.auditEvent.findFirstOrThrow({
            where: { action: 'workforce.person.age_reclassified', subjectId: p.person },
          });
          expect(new Date(auth.approvedAt).getTime()).toBeLessThanOrEqual(
            event.occurredAt.getTime(),
          );
        }
      } else {
        expect(await active(p.person)).toBe(0);
      }
    }
  }, 300_000);
});
