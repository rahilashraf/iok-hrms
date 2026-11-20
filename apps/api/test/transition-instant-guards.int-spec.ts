import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { connect } from './support/schedule-sql.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays } from './support/work.js';

/**
 * Owner decision 4.1A-Q2 (2026-11-20): the Phase 3 deferred guards evaluate "not yet started"
 * for a transfer at the validated authoritative transition instant (`assignment_transition_cut`).
 *
 * Deterministic boundary: a draft duty starts at S (a real minute boundary). Each transaction
 * begins before S (so the transaction start says "not started") and transfers the assignment
 * after S (so the transition instant says "started"). Only a transition instant that is this
 * transaction's own TRANSITION, backed by its revision and inside the transaction's database
 * time, may move the cut; everything else keeps the previous behaviour (transaction start,
 * refused). Synthetic data only.
 */
describe('transition instant in the Phase 3 guards (PostgreSQL)', () => {
  const clock = new ManualClock(Date.now());
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let programA: string;
  let programB: string;
  let position: string;
  let start: Date;
  const cases: Record<'valid' | 'future' | 'savepoint' | 'direct', { id: string; person: string }> =
    {} as never;

  const toronto = (d: Date) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    );
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      time: `${parts.hour}:${parts.minute}`,
    };
  };

  beforeAll(async () => {
    scratch = await createScratchDatabase('txcut');
    app = await startApp(testConfig({ DATABASE_URL: scratch.url, RATE_LIMIT_MAX: '100000' }), {
      clock,
    });
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    programA = await s.program(owner, `Cut A ${s.letters()}`);
    programB = await s.program(owner, `Cut B ${s.letters()}`);
    position = await s.position(owner, `Cut position ${s.letters()}`);
    // The next minute boundary at least 20 s away, kept clear of local midnight.
    const now = Date.now();
    start = new Date(Math.ceil((now + 20_000) / 60_000) * 60_000);
    if (toronto(start).time >= '23:00') start = new Date(start.getTime() + 2 * 3_600_000);
    const local = toronto(start);
    const end = toronto(new Date(start.getTime() + 30 * 60_000));
    const today = toronto(new Date(now)).date;
    for (const key of ['valid', 'future', 'savepoint', 'direct'] as const) {
      const person = await s.person(owner);
      const e = await s.engagement(owner, person, {
        kind: 'EMPLOYMENT',
        startDate: addDays(today, -10),
      });
      const a = await s.assignment(owner, e.id, {
        positionId: position,
        programId: programA,
        startDate: addDays(today, -10),
      });
      await s.duty(owner, {
        assignmentId: a.id,
        localDate: local.date,
        localStartTime: local.time,
        localEndTime: end.time,
      });
      cases[key] = { id: a.id, person };
    }
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  const transfer = async (
    db: pg.Client,
    c: { id: string; person: string },
    mode: 'valid' | 'future' | 'savepoint' | 'direct',
  ) => {
    const t = (
      await db.query<{ t: string }>(
        `SELECT to_char(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`,
      )
    ).rows[0]!.t;
    const instant = mode === 'future' ? new Date(Date.parse(t) + 86_400_000).toISOString() : t;
    if (mode === 'savepoint') await db.query('SAVEPOINT s1');
    if (mode !== 'direct') {
      await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [instant]);
    }
    await db.query(`UPDATE assignments SET program_id = $2, version = version + 1 WHERE id = $1`, [
      c.id,
      programB,
    ]);
    if (mode === 'savepoint') {
      await db.query('RELEASE SAVEPOINT s1');
      await db.query(`UPDATE assignments SET updated_at = now() WHERE id = $1`, [c.id]);
    }
    await db.query(
      `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                        change_kind, snapshot, subject_age_protected, recorded_at)
       VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
               (SELECT max(revision) + 1 FROM workforce_revisions
                WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
               'transferred', jsonb_build_object('positionId', $4::text, 'programId', $3::text),
               false, coalesce($5::timestamptz, now()))`,
      [c.id, c.person, programB, position, mode === 'direct' ? null : instant],
    );
    const cut = (
      await db.query<{ cut: Date }>(`SELECT assignment_transition_cut($1) AS cut`, [c.id])
    ).rows[0]!.cut;
    return { instant, cut };
  };

  it('one boundary, four transactions: only the validated instant moves the cut; nothing else weakens a guard', async () => {
    const clients = await Promise.all([0, 1, 2, 3].map(() => connect(scratch.url)));
    try {
      // Begin every transaction before S, then let the clock pass S.
      const wait = start.getTime() - 1_500 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      for (const db of clients) await db.query('BEGIN');
      // Each transaction's own start (they begin a few milliseconds apart).
      const began = await Promise.all(
        clients.map(
          async (db) =>
            (await db.query<{ t: Date }>('SELECT transaction_timestamp() AS t')).rows[0]!.t,
        ),
      );
      for (const b of began) expect(b.getTime()).toBeLessThan(start.getTime());
      await Promise.all(clients.map((db) => db.query('SELECT pg_sleep(2.5)')));
      const modes = ['valid', 'future', 'savepoint', 'direct'] as const;
      const results = await Promise.all(
        modes.map(async (mode, i) => {
          const db = clients[i]!;
          const r = await transfer(db, cases[mode], mode);
          let committed = true;
          let error = '';
          try {
            await db.query('COMMIT');
          } catch (e) {
            committed = false;
            error = (e as Error).message;
            await db.query('ROLLBACK').catch(() => undefined);
          }
          return { mode, ...r, committed, error, began: began[i]! };
        }),
      );
      const by = Object.fromEntries(results.map((r) => [r.mode, r]));
      // Valid: the cut is the transition instant (after S), so the duty counts as started and
      // stays in the old program, exactly as the API's TR cut decides; the commit succeeds.
      expect(by.valid!.cut.toISOString()).toBe(by.valid!.instant);
      expect(by.valid!.cut.getTime()).toBeGreaterThan(start.getTime());
      expect(by.valid!.committed, by.valid!.error).toBe(true);
      // A future (substituted) instant, a transition inside a savepoint, or no instant: the
      // guard keeps the transaction start (before S) and refuses, as before 4.1A-Q2.
      for (const mode of ['future', 'savepoint', 'direct'] as const) {
        expect(by[mode]!.cut.getTime(), mode).toBe(by[mode]!.began.getTime());
        expect(by[mode]!.committed, mode).toBe(false);
        expect(by[mode]!.error, mode).toMatch(/schedule_impact/);
      }
    } finally {
      await Promise.all(clients.map((db) => db.end()));
    }
    const rows = await prisma.$queryRaw<{ id: string; program_id: string }[]>`
      SELECT id, program_id FROM assignments
      WHERE id = ANY(${Object.values(cases).map((c) => c.id)}::uuid[])`;
    const program = Object.fromEntries(rows.map((r) => [r.id, r.program_id]));
    expect(program[cases.valid.id]).toBe(programB);
    for (const mode of ['future', 'savepoint', 'direct'] as const) {
      expect(program[cases[mode].id]).toBe(programA);
    }
    expect(await s.violations()).toEqual([]);
  }, 120_000);

  it('the cut function ignores a malformed, past or unrelated instant', async () => {
    const db = await connect(scratch.url);
    try {
      await db.query('BEGIN');
      const started = (await db.query<{ t: Date }>('SELECT transaction_timestamp() AS t')).rows[0]!
        .t;
      const cut = async (value: string) => {
        await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [value]);
        return (
          await db.query<{ c: Date }>('SELECT assignment_transition_cut($1) AS c', [
            cases.direct.id,
          ])
        ).rows[0]!.c;
      };
      expect((await cut('not a timestamp')).getTime()).toBe(started.getTime());
      expect((await cut('2020-01-01T00:00:00.000Z')).getTime()).toBe(started.getTime());
      // Inside the window but with no TRANSITION of this assignment in this transaction.
      const now = (await db.query<{ t: string }>(`SELECT clock_timestamp()::text AS t`)).rows[0]!.t;
      expect((await cut(now)).getTime()).toBe(started.getTime());
      // A TRANSITION of this assignment in this transaction, inside the window, but without its
      // revision yet: not trusted. With the revision at the same instant: trusted.
      const t = (
        await db.query<{ t: string }>(
          `SELECT to_char(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`,
        )
      ).rows[0]!.t;
      await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [t]);
      await db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [
        cases.direct.id,
        programB,
      ]);
      const cutNow = async () =>
        (
          await db.query<{ c: Date }>('SELECT assignment_transition_cut($1) AS c', [
            cases.direct.id,
          ])
        ).rows[0]!.c;
      expect((await cutNow()).getTime()).toBe(started.getTime());
      await db.query(
        `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                          change_kind, snapshot, subject_age_protected, recorded_at)
         VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
                 (SELECT max(revision) + 1 FROM workforce_revisions
                  WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
                 'transferred', jsonb_build_object('positionId', $4::text, 'programId', $3::text),
                 false, $5::timestamptz)`,
        [cases.direct.id, cases.direct.person, programB, position, t],
      );
      expect((await cutNow()).toISOString()).toBe(t);
    } finally {
      await db.query('ROLLBACK');
      await db.end();
    }
  });
});
