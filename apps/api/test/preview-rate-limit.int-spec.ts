import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  attendanceRecalculationPreviewSchema,
  moveFutureDutiesPreviewSchema,
  problemDetailsSchema,
  publicationPreviewSchema,
  publicationSchema,
} from '@iok/contracts';
import type pg from 'pg';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_CONTROL_LOCK_KEY } from '../src/access/delegation.js';
import { ManualClock } from '../src/common/clock.js';
import { APP_CONFIG, type AppConfig } from '../src/config/app-config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { signIn } from './support/identity.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { connect } from './support/schedule-sql.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3 production control P38C-L2: the expensive previews are limited per authenticated user
 * and per route (`PREVIEW_RATE_LIMIT_MAX` per `PREVIEW_RATE_LIMIT_WINDOW_MS`, and
 * `PREVIEW_CONCURRENCY_MAX` in progress). This suite runs with the defaults approved by the Owner
 * on 2026-12-25 (10 per minute, one at a time), which also apply to the publication preview
 * (Owner decision 2026-12-25). A refusal is the existing `429 RATE_LIMITED`
 * problem with `Retry-After`; it takes no lock and writes nothing. Synthetic data only.
 */
describe('preview rate limit (P38C-L2; PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let setup: Actor;
  let teacher: string;
  let senior: string;
  // The policy is created ten days back (a revision must start after the organization's today),
  // then the clock moves to the present so that the recalculation can be retroactive.
  const SETUP_LEAD_MS = 10 * 86_400_000;
  const clock = new ManualClock(Date.now() - SETUP_LEAD_MS);
  const today = torontoToday();
  const d = (n: number) => addDays(today, n);
  const LIMIT = 10;
  const rules = {
    rounding: 'NONE' as const,
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: null as number | null,
      graceEarlyDepartureMinutes: null,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  };
  let policy: { id: string; version: number };

  const owner = () => actorWith(app, ['OWNER'], 'Synthetic Preview Owner');

  async function world() {
    const program = await s.program(setup, `Synthetic Limit ${s.letters()}`);
    const person = await s.person(setup);
    const e = await s.engagement(setup, person, { kind: 'EMPLOYMENT', startDate: d(-30) });
    const source = (
      await s.assignment(setup, e.id, {
        positionId: teacher,
        programId: program,
        startDate: d(-30),
      })
    ).id;
    const dest = (
      await s.assignment(setup, e.id, { positionId: senior, programId: program, startDate: d(-30) })
    ).id;
    await s.duty(setup, {
      assignmentId: source,
      localDate: d(12),
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    return { program, source, dest };
  }

  const movePreview = (actor: Actor, w: { source: string; dest: string }) =>
    s.call(
      actor,
      'get',
      `/schedules/assignments/${w.source}/move-future-duties/preview?toAssignmentId=${w.dest}&fromDate=${d(10)}`,
    );
  const impactPreview = (actor: Actor, assignmentId: string) =>
    s.call(actor, 'get', `/assignments/${assignmentId}/schedule-impact?change=CANCEL`);
  /** The publication preview of the world's pending duty (its program, on its date). */
  const publicationPreview = (actor: Actor, w: { program: string }) =>
    s.call(
      actor,
      'get',
      `/schedules/publications/preview?programId=${w.program}&from=${d(12)}&to=${d(12)}`,
    );

  /** The existing 429 shape: problem+json, code RATE_LIMITED, and a Retry-After in seconds. */
  function limited(res: request.Response, detail: RegExp): number {
    expect({ status: res.status, body: res.text.slice(0, 400) }).toMatchObject({ status: 429 });
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(body.detail).toMatch(detail);
    const retry = Number(res.headers['retry-after']);
    expect(Number.isInteger(retry) && retry >= 1 && retry <= 60).toBe(true);
    return retry;
  }

  /** Everything the previews or the move could write, as one fingerprint. */
  const fingerprint = async () =>
    (
      await prisma.$queryRaw<{ f: string }[]>`
        SELECT concat_ws(':',
          (SELECT count(*) FROM shift_occurrences), (SELECT sum(version) FROM shift_occurrences),
          (SELECT count(*) FROM schedule_templates), (SELECT count(*) FROM notifications),
          (SELECT count(*) FROM audit_events), (SELECT count(*) FROM idempotency_keys),
          (SELECT count(*) FROM attendance_recalculations),
          (SELECT count(*) FROM attendance_policy_revisions)) AS f`
    )[0]?.f;

  /** Holds the access-control lock shared, so any request reaching the move preview would wait. */
  async function holdAccessLock(): Promise<pg.Client> {
    const c = await connect(scratch.url);
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock_shared($1::bigint)', [
      ACCESS_CONTROL_LOCK_KEY.toString(),
    ]);
    return c;
  }

  async function release(c: pg.Client): Promise<void> {
    await c.query('ROLLBACK');
    await c.end();
  }

  beforeAll(async () => {
    // A pristine database: a new policy is refused when attendance is already recorded on or
    // after its effective date, which other suites leave in the shared test database.
    scratch = await createScratchDatabase('b3c_previewlimit');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        // The approved defaults, not the raised test value (helpers.ts).
        PREVIEW_RATE_LIMIT_MAX: undefined,
        PREVIEW_RATE_LIMIT_WINDOW_MS: undefined,
        PREVIEW_CONCURRENCY_MAX: undefined,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
      { clock },
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    setup = await owner();
    teacher = await s.position(setup, `Teacher ${s.letters()}`);
    senior = await s.position(setup, `Senior Teacher ${s.letters()}`);
    policy = s.ok(
      await s.call(
        setup,
        'post',
        '/attendance/policies',
        {
          name: `Synthetic Limit Policy ${s.letters()}`,
          reason: 'Synthetic test policy',
          revision: { mode: 'TIMED', rules, effectiveFrom: d(-8) },
        },
        randomUUID(),
      ),
      201,
    ).body as { id: string; version: number };
    clock.advance(Date.now() - clock.nowMs());
    setup = { user: setup.user, session: await signIn(app, setup.user) };
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  it('runs with the approved defaults: 10 per user per route per minute, one at a time', () => {
    expect(app.get<AppConfig>(APP_CONFIG).previewRateLimit).toEqual({
      max: LIMIT,
      windowMs: 60_000,
      concurrency: 1,
    });
  });

  it('move-future-duties preview: the 11th in the window is 429 without taking the lock or writing; other users, other routes and the move are unaffected; the window resets', async () => {
    const a = await owner();
    const b = await owner();
    const w = await world();
    let token: string | null = null;
    for (let i = 0; i < LIMIT; i += 1) {
      const res = s.ok(await movePreview(a, w), 200);
      token = moveFutureDutiesPreviewSchema.parse(res.body).previewToken;
    }
    expect(token).not.toBeNull();

    const before = await fingerprint();
    const lock = await holdAccessLock();
    try {
      const started = Date.now();
      const res = await movePreview(a, w);
      // Refused before the service: it never waited for the access lock held above.
      expect(Date.now() - started).toBeLessThan(5_000);
      limited(res, /Too many previews/);
    } finally {
      await release(lock);
    }
    expect(await fingerprint()).toBe(before);

    // Another user, and another preview route of the same user, are not limited by it.
    s.ok(await movePreview(b, w), 200);
    s.ok(await impactPreview(a, w.source), 200);

    // The move itself keeps only the global limit.
    const moved = await s.call(
      a,
      'post',
      `/schedules/assignments/${w.source}/move-future-duties`,
      {
        version: moveFutureDutiesPreviewSchema.parse((await movePreview(b, w)).body).version,
        toAssignmentId: w.dest,
        fromDate: d(10),
        previewToken: token,
        reason: 'Synthetic position change',
        acknowledgeWarnings: [UNDELIVERABLE],
      },
      randomUUID(),
    );
    s.ok(moved, 200);

    // Still limited within the window; allowed again once it has elapsed.
    clock.advance(30_000);
    expect(limited(await movePreview(a, w), /Too many previews/)).toBeLessThanOrEqual(30);
    clock.advance(30_000);
    s.ok(await movePreview(a, w), 200);
  });

  it('schedule-impact preview: the 11th in the window is 429; another user and the move preview are unaffected', async () => {
    const a = await owner();
    const b = await owner();
    const w = await world();
    for (let i = 0; i < LIMIT; i += 1) s.ok(await impactPreview(a, w.source), 200);
    const before = await fingerprint();
    limited(await impactPreview(a, w.source), /Too many previews/);
    expect(await fingerprint()).toBe(before);
    s.ok(await impactPreview(b, w.source), 200);
    s.ok(await movePreview(a, w), 200);
    clock.advance(60_000);
    s.ok(await impactPreview(a, w.source), 200);
  });

  it('attendance recalculation preview: the 11th in the window is 429 and writes no audit row; the commit is unaffected', async () => {
    const a = await owner();
    const b = await owner();
    const proposal = {
      policyId: policy.id,
      version: policy.version,
      mode: 'TIMED',
      rules: { ...rules, timed: { ...rules.timed, graceLateMinutes: 5 } },
      effectiveFrom: d(-5),
      reason: 'Synthetic retroactive grace period',
    };
    const preview = (actor: Actor) =>
      s.call(actor, 'post', '/attendance/recalculations/preview', proposal);
    const previewed = (actor: Actor) =>
      prisma.auditEvent.count({
        where: { action: 'attendance.recalculation.previewed', actorUserId: actor.user.id },
      });

    let last = attendanceRecalculationPreviewSchema.parse(s.ok(await preview(a), 200).body);
    for (let i = 1; i < LIMIT; i += 1) {
      last = attendanceRecalculationPreviewSchema.parse(s.ok(await preview(a), 200).body);
    }
    expect(await previewed(a)).toBe(LIMIT);

    const before = await fingerprint();
    limited(await preview(a), /Too many previews/);
    expect(await fingerprint()).toBe(before);
    expect(await previewed(a)).toBe(LIMIT);

    s.ok(await preview(b), 200);
    const committed = await s.call(
      a,
      'post',
      '/attendance/recalculations',
      { ...proposal, previewToken: last.previewToken, counts: last.counts },
      randomUUID(),
    );
    s.ok(committed, 201);
  });

  it('allows one preview in progress per user and route: a second one is 429 at once, without waiting', async () => {
    const a = await owner();
    const w = await world();
    const lock = await holdAccessLock();
    // The first preview starts and waits for the access lock held above.
    const first = movePreview(a, w).then((res) => res);
    try {
      await waitForLockWaiter();
      const started = Date.now();
      const second = await movePreview(a, w);
      expect(Date.now() - started).toBeLessThan(5_000);
      limited(second, /already running/);
      // Another route of the same user is not held up by it.
      s.ok(await impactPreview(a, w.source), 200);
    } finally {
      await release(lock);
    }
    s.ok(await first, 200);
    // The slot is released: the next preview runs.
    s.ok(await movePreview(a, w), 200);
  });

  it('publication preview (Owner decision 2026-12-25): the 11th in the window is 429 and writes nothing; other users, other routes and the publication are unaffected; the window resets', async () => {
    const a = await owner();
    const b = await owner();
    const w = await world();
    let token: string | null = null;
    for (let i = 0; i < LIMIT; i += 1) {
      const res = s.ok(await publicationPreview(a, w), 200);
      const preview = publicationPreviewSchema.parse(res.body);
      expect(preview.added).toHaveLength(1);
      token = preview.previewToken;
    }
    expect(token).not.toBeNull();

    const before = await fingerprint();
    const auditBefore = await prisma.auditEvent.count({ where: { actorUserId: a.user.id } });
    limited(await publicationPreview(a, w), /Too many previews/);
    expect(await fingerprint()).toBe(before);
    expect(await prisma.auditEvent.count({ where: { actorUserId: a.user.id } })).toBe(auditBefore);

    // Another user, and another preview route of the same user, are not limited by it.
    s.ok(await publicationPreview(b, w), 200);
    s.ok(await impactPreview(a, w.source), 200);
    s.ok(await movePreview(a, w), 200);

    // The publication itself keeps only the global limit: the over-limit publisher publishes the
    // changes reviewed in the last admitted preview.
    const published = await s.call(
      a,
      'post',
      '/schedules/publications',
      ackUndeliverable({ programId: w.program, from: d(12), to: d(12), previewToken: token }),
      randomUUID(),
    );
    expect(publicationSchema.parse(s.ok(published, 201).body).itemCount).toBe(1);

    // Still limited within the window; allowed again once it has elapsed.
    clock.advance(30_000);
    expect(limited(await publicationPreview(a, w), /Too many previews/)).toBeLessThanOrEqual(30);
    clock.advance(30_000);
    const after = publicationPreviewSchema.parse(s.ok(await publicationPreview(a, w), 200).body);
    expect(after.added).toHaveLength(0);
  });

  it('publication preview: one in progress per user; a second one is 429 at once with Retry-After 1 and does not use the window', async () => {
    const a = await owner();
    const b = await owner();
    const w = await world();
    // The preview takes no lock, so the first one is held by a table lock on the first table it
    // reads (the pending timetable slots); nothing before the limiter reads that table.
    const hold = await connect(scratch.url);
    await hold.query('BEGIN');
    await hold.query('LOCK TABLE responsibility_slots IN ACCESS EXCLUSIVE MODE');
    const first = publicationPreview(a, w).then((res) => res);
    try {
      await waitForLockWaiter('relation');
      // Three refusals while the first is running: each at once, with Retry-After 1.
      for (let i = 0; i < 3; i += 1) {
        const started = Date.now();
        const second = await publicationPreview(a, w);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(limited(second, /already running/)).toBe(1);
      }
    } finally {
      await hold.query('ROLLBACK');
      await hold.end();
    }
    s.ok(await first, 200);
    // The refusals did not use the window: nine more are admitted (ten in all), then the window
    // is full. Another user is unaffected throughout.
    for (let i = 1; i < LIMIT; i += 1) s.ok(await publicationPreview(a, w), 200);
    limited(await publicationPreview(a, w), /Too many previews/);
    s.ok(await publicationPreview(b, w), 200);
  });

  /** Waits until a backend is waiting for a lock of the given type (the first preview). */
  async function waitForLockWaiter(locktype: 'advisory' | 'relation' = 'advisory'): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const rows = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = ${locktype} AND NOT granted AND database = (
          SELECT oid FROM pg_database WHERE datname = current_database())`;
      if ((rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`the first preview never waited for the ${locktype} lock`);
  }
});
