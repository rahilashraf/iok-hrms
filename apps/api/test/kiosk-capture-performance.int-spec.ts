import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  presenceFingerprint,
  presenceResponsibility,
} from '../src/attendance-presence/presence-responsibilities.js';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { forOccurrence } from '../src/scheduling/expected-work.js';
import { startApp, testConfig } from './helpers.js';
import type { TestKiosk } from './support/kiosk.js';
import {
  presenceDifferentialSweep,
  referencePresenceResponsibility,
} from './support/presence-differential.js';
import { edt, presenceWorld } from './support/presence-world.js';
import { connect } from './support/schedule-sql.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/** A manual clock that moves one millisecond on every read (see the presence race suite). */
class TickingClock extends ManualClock {
  override now(): Date {
    const d = super.now();
    this.advance(1);
    return d;
  }
}

/**
 * Kiosk capture performance remediation (O1, O2). O2 replaces the seven published-schedule reads
 * of a scheduled presence confirmation with one statement (`forOccurrence`); O1 reuses the
 * organization row read before the Person lock. Evidence:
 * - differential equivalence against the original implementation (kept verbatim in
 *   `support/presence-differential.ts`) for targeted published states: a holder released in the
 *   middle (two segments), two substitutes, an overnight duty, unpublished coverage, a published
 *   EXPLORING request, an unpublished re-time, a draft-only duty, a published cancellation, a
 *   TIMED duty, a protected (minor) holder and an organization-level policy, then a sweep of every
 *   (Person, occurrence) pair;
 * - O1: the organization singleton cannot change (triggers), also while a capture waits for the
 *   Person lock; an organization-level PRESENCE policy resolves through the reused row's id;
 * - deterministic races in both commit orders: a substitute's confirmation versus publication of
 *   their coverage, and a holder's confirmation versus publication of a mid-duty release.
 * Synthetic data, scratch database.
 */
describe('kiosk capture performance remediation: O1 and O2 (PostgreSQL)', () => {
  const clock = new TickingClock(Date.UTC(2027, 5, 1, 16, 0, 0));
  const START = '2027-06-01';
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let world: Awaited<ReturnType<typeof presenceWorld>>;
  let holder: pg.Client;
  let other: pg.Client;
  let k1: TestKiosk;
  let k2: TestKiosk;
  let unbound: string;
  let day = 8;
  const nextDay = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(
      clock.now(),
    );
    while (addDays(START, day) <= today) day++;
    return addDays(START, day++);
  };
  const moveTo = (instant: number) => {
    const delta = instant - clock.now().getTime();
    if (delta < 0) throw new Error('the test clock never moves backwards');
    clock.advance(delta);
  };
  const statusOf = (r: request.Response) => r.status;
  const codeOf = (r: request.Response) => (r.body as { code?: string }).code;
  const send = (t: PromiseLike<request.Response>): Promise<request.Response> =>
    new Promise((resolve, reject) => {
      t.then(resolve, reject);
    });
  async function waiting(n = 1): Promise<void> {
    for (let i = 0; i < 400; i++) {
      await holder.query('SELECT pg_stat_clear_snapshot()');
      const r = await holder.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if (Number(r.rows[0]?.n) >= n) return;
      await new Promise((r2) => setTimeout(r2, 25));
    }
    throw new Error(`expected ${n} waiting request(s)`);
  }
  const lockPersons = async (...ids: string[]) => {
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM persons WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [
      ids,
    ]);
  };
  const release = () => holder.query('COMMIT');
  const confirm = (k: TestKiosk, token: string, occurrenceId: string | null) =>
    send(k.capture(token, 'PRESENCE_CONFIRM', { occurrenceId }));
  const confirmations = (personId: string) =>
    prisma.attendancePresenceConfirmation.findMany({
      where: { personId },
      orderBy: { createdAt: 'asc' },
    });
  /** New (O1 + O2) and original results for one pair, in one snapshot. */
  const both = (personId: string, occurrenceId: string) =>
    prisma.$transaction(
      async (tx) => {
        const org = await tx.$queryRaw<{ id: string; tz: string }[]>`
          SELECT id, timezone AS tz FROM organizations LIMIT 1`;
        return {
          actual: await presenceResponsibility(tx, personId, occurrenceId, {
            id: org[0]?.id ?? null,
            tz: org[0]?.tz ?? null,
          }),
          expected: await referencePresenceResponsibility(tx, personId, occurrenceId),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  async function same(personId: string, occurrenceId: string) {
    const { actual, expected } = await both(personId, occurrenceId);
    expect(actual).toEqual(expected);
    return actual;
  }
  function refusedForNewEvidence(r: request.Response, occId: string): void {
    expect([statusOf(r), codeOf(r)]).toEqual([409, 'WARNINGS_UNACKNOWLEDGED']);
    expect((r.body as { publicationWarnings?: unknown }).publicationWarnings).toEqual([
      { code: 'ATTENDANCE_EVIDENCE_AFFECTED', subjectIds: [occId] },
    ]);
  }
  async function exploring(occurrenceId: string) {
    const o = await world.owner();
    world.must(
      await world.call(o)('post', `/schedules/occurrences/${occurrenceId}/coverage-requirements`, {
        reasonCategory: 'ILLNESS',
      }),
      201,
      (v) => v,
    );
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('kioskperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        TRUST_PROXY_HOPS: '1',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    // The organization level resolves to PRESENCE: an assignment in a program with no binding
    // of its own is a PRESENCE responsibility only through the organization's id (O1).
    world = await presenceWorld(app, clock, START, { orgPolicy: 'PRESENCE' });
    unbound = await world.t.program(await world.owner(), `Synthetic Unbound ${world.t.letters()}`);
    clock.advance(2 * 86_400_000);
    await prisma.$executeRaw`
      UPDATE attendance_job_watermarks SET watermark = ${clock.now()}::timestamptz
      WHERE job = 'PRESENCE_NOT_CONFIRMED_DETECTION'`;
    k1 = await world.kiosk();
    k2 = await world.kiosk();
    holder = await connect(scratch.url);
    other = await connect(scratch.url);
  }, 300_000);

  afterEach(async () => {
    await holder.query('ROLLBACK');
  });

  afterAll(async () => {
    if (prisma) {
      expect(
        await prisma.$queryRaw<unknown[]>`SELECT * FROM attendance_invariant_violations`,
      ).toEqual([]);
    }
    await holder?.end();
    await other?.end();
    await app?.close();
    await scratch?.drop();
  });

  it('O2 equivalence: targeted published states give exactly the original result', async () => {
    const published = nextDay();
    // (a) a holder released in the middle: two ORIGINAL segments; the substitute one COVERAGE.
    const h1 = await world.member();
    const s1 = await world.member({ supply: true });
    const o1 = await world.duty(h1.masjid, published, '13:15', '13:45');
    const cover1 = await world.releaseAndCover(o1.id, s1.masjid, { from: '13:25', to: '13:35' });
    // A second duty of the same holder on the same date: the date-wide original read projects
    // both together, the new read only the named one (each keeps only its own releases).
    const o1b = await world.duty(h1.masjid, published, '15:30', '16:00');
    // (b) two substitutes covering the two halves of one duty.
    const h2 = await world.member();
    const s2 = await world.member({ supply: true });
    const s3 = await world.member({ supply: true });
    const o2 = await world.duty(h2.masjid, published, '14:00', '15:00');
    await world.releaseAndCover(o2.id, s2.masjid, { from: '14:00', to: '14:30' });
    await world.releaseAndCover(o2.id, s3.masjid, { from: '14:30', to: '15:00' });
    // (c) an overnight duty, attributed to its start date.
    const h3 = await world.member();
    const o3 = await world.t.duty(await world.owner(), {
      assignmentId: h3.masjid,
      localDate: published,
      localStartTime: '23:30',
      localEndTime: '00:30',
      endDayOffset: 1,
      label: 'Synthetic overnight',
    });
    // (e) a published EXPLORING request (never releases the holder).
    const h5 = await world.member();
    const o5 = await world.duty(h5.masjid, published, '16:00', '16:30');
    await exploring(o5.id);
    // (h) a published cancellation.
    const h8 = await world.member();
    const o8 = await world.duty(h8.masjid, published, '17:00', '17:30');
    // (k) a protected (minor) holder.
    const minor = await world.member({ age: 'KNOWN_MINOR' });
    const ok = await world.duty(minor.masjid, published, '18:00', '18:30');
    await world.publish(world.masjid, published);
    await world.cancelDuty(o8.id);
    await world.publish(world.masjid, published);
    // (i) an organization-level PRESENCE policy (a program with no binding of its own).
    const u = await world.member({ programId: unbound });
    const ou = await world.duty(u.masjid, published, '19:00', '19:30');
    await world.publish(unbound, published);
    // (j) a TIMED duty (office program): never a presence responsibility.
    const off = await world.member({ office: true });
    const oo = await world.duty(off.office as string, published, '09:00', '17:00');
    await world.publish(world.office, published);
    // Draft-only changes after the last publication of this date: a label edit (a revision field
    // the result shows) and a release of published coverage (working status RELEASED,
    // published status still CONFIRMED). Neither is visible until published.
    const o5row = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: o5.id } });
    world.must(
      await world.call(await world.owner())('patch', `/schedules/occurrences/${o5.id}`, {
        version: o5row.version,
        label: 'Unpublished label',
        reason: 'Synthetic draft relabel',
      }),
      200,
      (v) => v,
    );
    world.must(
      await world.call(await world.owner())(
        'post',
        `/schedules/coverage-assignments/${cover1.id}/release`,
        {
          version: (await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: cover1.id } }))
            .version,
          reasonCategory: 'ILLNESS',
        },
      ),
      200,
      (v) => v,
    );
    expect(
      (await prisma.coverageAssignment.findUniqueOrThrow({ where: { id: cover1.id } })).status,
    ).toBe('RELEASED');

    // A date published once, then changed only in draft.
    const drafted = nextDay();
    const h4 = await world.member();
    const s4 = await world.member({ supply: true });
    const o4 = await world.duty(h4.masjid, drafted, '13:00', '13:30');
    const h6 = await world.member();
    const o6 = await world.duty(h6.masjid, drafted, '14:00', '14:30');
    await world.publish(world.masjid, drafted);
    // (d) unpublished release and coverage; (f) an unpublished re-time; (g) a draft-only duty.
    await world.releaseAndCover(o4.id, s4.masjid, { from: '13:00', to: '13:30' });
    await world.moveDuty(o6.id, '14:10', '14:40');
    const h7 = await world.member();
    const o7 = await world.duty(h7.masjid, drafted, '15:00', '15:30');

    const r1 = await same(h1.id, o1.id);
    expect(r1?.context.segments.map((s) => [s.startAt, s.endAt])).toEqual([
      [
        new Date(edt(published, '13:15')).toISOString(),
        new Date(edt(published, '13:25')).toISOString(),
      ],
      [
        new Date(edt(published, '13:35')).toISOString(),
        new Date(edt(published, '13:45')).toISOString(),
      ],
    ]);
    // Published CONFIRMED coverage released only in draft: still the substitute's.
    expect((await same(s1.id, o1.id))?.coverageAssignmentId).toBe(cover1.id);
    expect((await same(s2.id, o2.id))?.coverageAssignmentId).not.toBeNull();
    expect((await same(s3.id, o2.id))?.anchorStart.getTime()).toBe(edt(published, '14:30'));
    expect(await same(h2.id, o2.id)).toBeNull();
    const r3 = await same(h3.id, o3.id);
    expect([r3?.localDate, r3?.anchorEnd.getTime()]).toEqual([
      published,
      edt(addDays(published, 1), '00:30'),
    ]);
    expect((await same(h5.id, o5.id))?.role).toBe('ORIGINAL');
    expect(await same(h8.id, o8.id)).toBeNull();
    // forOccurrence itself returns nothing for a cancelled or never-published occurrence.
    expect(await prisma.$transaction((tx) => forOccurrence(tx, h8.id, o8.id))).toBeNull();
    const r5 = await same(h5.id, o5.id);
    expect(r5?.label).toBe('Synthetic');
    expect((await same(h1.id, o1b.id))?.context.releaseRequests).toEqual([]);
    expect((await same(minor.id, ok.id))?.role).toBe('ORIGINAL');
    expect((await same(u.id, ou.id))?.ownerProgramId).toBe(unbound);
    expect(await same(off.id, oo.id)).toBeNull();
    expect((await same(h4.id, o4.id))?.role).toBe('ORIGINAL');
    expect(await same(s4.id, o4.id)).toBeNull();
    expect((await same(h6.id, o6.id))?.anchorStart.getTime()).toBe(edt(drafted, '14:00'));
    expect(await same(h7.id, o7.id)).toBeNull();
    expect(await prisma.$transaction((tx) => forOccurrence(tx, h7.id, o7.id))).toBeNull();
    // Another Person's duty is never theirs.
    expect(await same(h1.id, o2.id)).toBeNull();
    expect(await same(s1.id, o2.id)).toBeNull();

    // Every (Person, occurrence) pair of this database.
    const r = await presenceDifferentialSweep(prisma);
    process.stdout.write(`O2-DIFFERENTIAL kioskperf ${JSON.stringify(r)}\n`);
    expect(r.multiSegment).toBeGreaterThanOrEqual(1);
    expect(r.crossMidnight).toBeGreaterThanOrEqual(1);
    expect(r.roles.COVERAGE ?? 0).toBeGreaterThanOrEqual(3);
  }, 600_000);

  it('O1: the organization row cannot change, also while a capture waits for the Person lock', async () => {
    const date = nextDay();
    const m = await world.member({ programId: unbound });
    const occ = await world.duty(m.masjid, date, '13:15', '13:45');
    await world.publish(unbound, date);
    moveTo(edt(date, '13:05'));
    const t = await world.token(k1, m.cred);
    const before = await prisma.$queryRaw<{ id: string; tz: string }[]>`
      SELECT id, timezone AS tz FROM organizations`;
    expect(before).toHaveLength(1);
    await lockPersons(m.id);
    const pending = confirm(k1, t, occ.id);
    await waiting(1);
    // The capture has read the organization row and waits for the Person lock: any change to
    // the singleton is refused by its triggers (only a reviewed migration may change it).
    // Each refusal is the singleton guard trigger's own (SQLSTATE 42501), not another error.
    const guard =
      /change only by a reviewed migration|created and removed only by a reviewed migration/;
    for (const sql of [
      [`UPDATE organizations SET timezone = 'UTC' WHERE id = $1`, [before[0]?.id]],
      [`UPDATE organizations SET id = $1 WHERE id = $2`, [randomUUID(), before[0]?.id]],
      [`DELETE FROM organizations`, []],
    ] as const) {
      const error = await other.query(sql[0], [...sql[1]]).then(
        () => null,
        (e: { code?: string; message?: string }) => e,
      );
      expect([error?.code, guard.test(error?.message ?? '')], sql[0]).toEqual(['42501', true]);
    }
    await release();
    const r = await pending;
    expect(statusOf(r), r.text.slice(0, 300)).toBe(201);
    // Resolved through the organization level (the program has no binding): the reused id.
    const [c] = await confirmations(m.id);
    expect(c).toMatchObject({
      status: 'CONFIRMED',
      ownerProgramId: unbound,
      segmentRole: 'ORIGINAL',
    });
    const orgBinding = await prisma.$queryRaw<{ policy_id: string }[]>`
      SELECT policy_id FROM attendance_policy_bindings
      WHERE level = 'ORGANIZATION' AND target_id = ${before[0]?.id}::uuid`;
    const revision = await prisma.attendancePolicyRevision.findUniqueOrThrow({
      where: { id: c?.policyRevisionId as string },
    });
    expect(orgBinding.map((b) => b.policy_id)).toContain(revision.policyId);
    expect(
      await prisma.$queryRaw<
        { id: string; tz: string }[]
      >`SELECT id, timezone AS tz FROM organizations`,
    ).toEqual(before);
  });

  it('race: a substitute’s confirmation versus publication of their coverage, both orders', async () => {
    for (const first of ['confirmation', 'publication'] as const) {
      const date = nextDay();
      const h = await world.member();
      const s = await world.member({ supply: true });
      const occ = await world.duty(h.masjid, date, '13:15', '13:45');
      await world.publish(world.masjid, date);
      const cover = await world.releaseAndCover(occ.id, s.masjid, { from: '13:15', to: '13:45' });
      moveTo(edt(date, '13:05'));
      const body = await world.publicationBody(world.masjid, date);
      const ts = await world.token(k2, s.cred);
      // Only the confirming Person is held: the publication (which locks both) and the capture
      // queue on that one row in the order started, so the commit order is fixed.
      await lockPersons(s.id);
      const a =
        first === 'confirmation' ? confirm(k2, ts, occ.id) : send(world.sendPublication(body));
      await waiting(1);
      const b =
        first === 'confirmation' ? send(world.sendPublication(body)) : confirm(k2, ts, occ.id);
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      if (first === 'confirmation') {
        // Decided under the Person lock before the coverage was published: not yet theirs.
        expect([statusOf(ra), codeOf(ra), statusOf(rb)]).toEqual([
          409,
          'OCCURRENCE_NOT_ELIGIBLE',
          201,
        ]);
        expect(await confirmations(s.id)).toEqual([]);
      } else {
        expect([statusOf(ra), statusOf(rb)], rb.text.slice(0, 300)).toEqual([201, 201]);
        const [c] = await confirmations(s.id);
        expect(c).toMatchObject({
          segmentRole: 'COVERAGE',
          coverageAssignmentId: cover.id,
          assignmentId: s.masjid,
        });
        // The recorded expectation is exactly the original derivation of the published state.
        const ref = await prisma.$transaction((tx) =>
          referencePresenceResponsibility(tx, s.id, occ.id),
        );
        expect(Buffer.from(c?.segmentFingerprint as Uint8Array)).toEqual(ref?.fingerprint);
      }
    }
  });

  it('race: a holder’s confirmation versus publication of a mid-duty release, both orders', async () => {
    for (const first of ['confirmation', 'publication'] as const) {
      const date = nextDay();
      const h = await world.member();
      const s = await world.member({ supply: true });
      const occ = await world.duty(h.masjid, date, '13:15', '13:45');
      await world.publish(world.masjid, date);
      await world.releaseAndCover(occ.id, s.masjid, { from: '13:25', to: '13:35' });
      moveTo(edt(date, '13:05'));
      const body = await world.publicationBody(world.masjid, date);
      const th = await world.token(k1, h.cred);
      const before = await prisma.$transaction((tx) =>
        referencePresenceResponsibility(tx, h.id, occ.id),
      );
      // Only the confirming Person is held (see the previous race).
      await lockPersons(h.id);
      const a =
        first === 'confirmation' ? confirm(k1, th, occ.id) : send(world.sendPublication(body));
      await waiting(1);
      const b =
        first === 'confirmation' ? send(world.sendPublication(body)) : confirm(k1, th, occ.id);
      await waiting(2);
      await release();
      const [ra, rb] = await Promise.all([a, b]);
      const [c] = await confirmations(h.id);
      if (first === 'confirmation') {
        expect(statusOf(ra)).toBe(201);
        refusedForNewEvidence(rb, occ.id);
        // Captured against the published state before the release: one whole segment.
        expect((c?.segmentContext as { segments: unknown[] }).segments).toHaveLength(1);
        expect(Buffer.from(c?.segmentFingerprint as Uint8Array)).toEqual(before?.fingerprint);
        await world.publish(world.masjid, date);
      } else {
        expect([statusOf(ra), statusOf(rb)]).toEqual([201, 201]);
        const after = await prisma.$transaction((tx) =>
          referencePresenceResponsibility(tx, h.id, occ.id),
        );
        expect((c?.segmentContext as { segments: unknown[] }).segments).toHaveLength(2);
        expect(Buffer.from(c?.segmentFingerprint as Uint8Array)).toEqual(after?.fingerprint);
        expect(after?.fingerprint).toEqual(
          presenceFingerprint(h.id, occ.id, after?.context as never),
        );
      }
    }
  });

  it('O2 differential after the races: every (Person, occurrence) pair still equal', async () => {
    const r = await presenceDifferentialSweep(prisma);
    expect(r.pairs).toBeGreaterThan(30);
  }, 600_000);
});
