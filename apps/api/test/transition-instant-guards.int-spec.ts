import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { ackUndeliverable } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';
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
  type Mode = 'valid' | 'future' | 'savepoint' | 'direct';
  type Case = { id: string; person: string; guard: 'schedule' | 'coverage'; mode: Mode };
  /** Schedule cases transfer a duty holder; coverage cases transfer a substitute. */
  const cases: Record<string, Case> = {};
  let skipReason: string | null = null;
  let programC: string;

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
    programC = await s.program(owner, `Cut C ${s.letters()}`);
    position = await s.position(owner, `Cut position ${s.letters()}`);
    const today = toronto(new Date()).date;
    const assignment = async (
      programId: string,
      kind: 'EMPLOYMENT' | 'TEMPORARY_PAID',
      pool = false,
    ) => {
      const person = await s.person(owner);
      const e = await s.engagement(owner, person, { kind, startDate: addDays(today, -10) });
      const a = await s.assignment(owner, e.id, {
        positionId: position,
        programId,
        startDate: addDays(today, -10),
        ...(pool ? { kind: 'SUPPLY_POOL' } : {}),
      });
      return { id: a.id, person };
    };
    // Every person and assignment first (review FR5), then the boundary.
    for (const mode of ['valid', 'future', 'savepoint', 'direct'] as const) {
      cases[`schedule-${mode}`] = {
        ...(await assignment(programA, 'EMPLOYMENT')),
        guard: 'schedule',
        mode,
      };
    }
    const holders: Record<string, { id: string; person: string }> = {};
    for (const mode of ['valid', 'future', 'savepoint'] as const) {
      holders[mode] = await assignment(programC, 'EMPLOYMENT');
      cases[`coverage-${mode}`] = {
        ...(await assignment(programC, 'TEMPORARY_PAID', true)),
        guard: 'coverage',
        mode,
      };
    }
    // The next minute boundary at least 60 s away; 5-minute duties never cross local midnight
    // (review FR1: near midnight the test is skipped rather than waiting for hours).
    start = new Date(Math.ceil((Date.now() + 60_000) / 60_000) * 60_000);
    const local = toronto(start);
    if (local.time >= '23:45') {
      skipReason = `the boundary would fall at ${local.time} Toronto time, too close to midnight`;
      return;
    }
    const end = toronto(new Date(start.getTime() + 5 * 60_000)).time;
    for (const c of Object.values(cases).filter((x) => x.guard === 'schedule')) {
      await s.duty(owner, {
        assignmentId: c.id,
        localDate: local.date,
        localStartTime: local.time,
        localEndTime: end,
      });
    }
    // Coverage: each substitute covers a published duty of a holder in program C, from S.
    const occurrences: string[] = [];
    for (const mode of ['valid', 'future', 'savepoint'] as const) {
      occurrences.push(
        (
          await s.duty(owner, {
            assignmentId: holders[mode]!.id,
            localDate: local.date,
            localStartTime: local.time,
            localEndTime: end,
          })
        ).id,
      );
    }
    const body = await withPreviewToken(
      s,
      owner,
      ackUndeliverable({ programId: programC, from: local.date, to: local.date }),
    );
    s.ok(await s.call(owner, 'post', '/schedules/publications', body, randomUUID()), 201);
    for (const [k, mode] of (['valid', 'future', 'savepoint'] as const).entries()) {
      const q = s.ok(
        await s.call(
          owner,
          'post',
          `/schedules/occurrences/${occurrences[k]}/coverage-requirements`,
          {
            reasonCategory: 'TRAINING',
            releaseState: 'RELEASED',
          },
        ),
        201,
      ).body as { id: string };
      s.ok(
        await s.call(owner, 'post', `/schedules/coverage-requirements/${q.id}/assignments`, {
          payArrangement: 'SEPARATELY_PAID',
          substituteAssignmentId: cases[`coverage-${mode}`]!.id,
          localStartTime: local.time,
          localEndTime: end,
        }),
        201,
      );
    }
    expect(Date.now()).toBeLessThan(start.getTime() - 5_000);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  const transfer = async (db: pg.Client, c: Case) => {
    const mode = c.mode;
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
    if (c.guard === 'coverage') {
      // Touch the substitute's coverage so the coverage-side commit check (S12) runs too.
      // A legitimate unchanged re-write: the next revision copies the current one.
      await db.query(
        `INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
           substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
           status, self_prepared, released_reason_category, change_reason, change_note,
           actor_user_id, correlation_id)
         SELECT r.coverage_id, r.revision + 1, r.requirement_id, r.substitute_assignment_id,
                r.substitute_person_id, r.start_at, r.end_at, r.pay_arrangement, r.status,
                r.self_prepared, r.released_reason_category, r.change_reason, r.change_note,
                r.actor_user_id, r.correlation_id
         FROM coverage_assignments a JOIN coverage_assignment_revisions r
           ON r.coverage_id = a.id AND r.revision = a.revision
         WHERE a.substitute_assignment_id = $1`,
        [c.id],
      );
      await db.query(
        `UPDATE coverage_assignments SET revision = revision + 1, version = version + 1
         WHERE substitute_assignment_id = $1`,
        [c.id],
      );
    }
    const cut = (
      await db.query<{ cut: Date }>(`SELECT assignment_transition_cut($1) AS cut`, [c.id])
    ).rows[0]!.cut;
    return { instant, cut };
  };

  it('one boundary, seven concurrent transactions: only the validated instant moves the cut, in the schedule and coverage guards; nothing else weakens a guard', async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const list = Object.entries(cases);
    const clients = await Promise.all(list.map(() => connect(scratch.url)));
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
      const results = await Promise.all(
        list.map(async ([key, c], i) => {
          const db = clients[i]!;
          const r = await transfer(db, c);
          let committed = true;
          let error = '';
          try {
            await db.query('COMMIT');
          } catch (e) {
            committed = false;
            error = (e as Error).message;
            await db.query('ROLLBACK').catch(() => undefined);
          }
          return { key, c, ...r, committed, error, began: began[i]! };
        }),
      );
      for (const r of results) {
        if (r.c.mode === 'valid') {
          // The cut is the transition instant (after S): the duty or coverage has started and
          // stays in the old program, as the API's TR cut decides; the commit succeeds.
          expect(r.cut.toISOString(), r.key).toBe(r.instant);
          expect(r.cut.getTime(), r.key).toBeGreaterThan(start.getTime());
          expect(r.committed, `${r.key}: ${r.error}`).toBe(true);
        } else {
          // A future (substituted) instant, a savepoint transition, or no instant: the guard
          // keeps the transaction start (before S) and refuses, as before 4.1A-Q2.
          expect(r.cut.getTime(), r.key).toBe(r.began.getTime());
          expect(r.committed, r.key).toBe(false);
          expect(r.error, r.key).toMatch(
            r.c.guard === 'schedule' ? /leave scheduled duties/ : /leave coverage it provides/,
          );
        }
      }
    } finally {
      await Promise.all(clients.map((db) => db.end()));
    }
    const rows = await prisma.$queryRaw<{ id: string; program_id: string }[]>`
      SELECT id, program_id FROM assignments
      WHERE id = ANY(${Object.values(cases).map((c) => c.id)}::uuid[])`;
    const program = Object.fromEntries(rows.map((r) => [r.id, r.program_id]));
    for (const c of Object.values(cases)) {
      const original = c.guard === 'schedule' ? programA : programC;
      expect(program[c.id], `${c.guard}-${c.mode}`).toBe(c.mode === 'valid' ? programB : original);
    }
    expect(await s.violations()).toEqual([]);
  }, 180_000);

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
            cases['schedule-direct']!.id,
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
        cases['schedule-direct']!.id,
        programB,
      ]);
      const cutNow = async () =>
        (
          await db.query<{ c: Date }>('SELECT assignment_transition_cut($1) AS c', [
            cases['schedule-direct']!.id,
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
        [cases['schedule-direct']!.id, cases['schedule-direct']!.person, programB, position, t],
      );
      expect((await cutNow()).toISOString()).toBe(t);
    } finally {
      await db.query('ROLLBACK');
    }
    // A TRANSITION and revision at an instant before the transaction start (lower bound), and a
    // revision written inside a savepoint (not the assignment row's writer): never trusted.
    const revise = (id: string, person: string, at: string) =>
      db.query(
        `INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, program_id, revision,
                                          change_kind, snapshot, subject_age_protected, recorded_at)
         VALUES (gen_random_uuid(), 'assignment', $1::uuid, $2::uuid, $3::uuid,
                 (SELECT max(revision) + 1 FROM workforce_revisions
                  WHERE entity_type = 'assignment' AND entity_id = $1::uuid),
                 'transferred', jsonb_build_object('positionId', $4::text, 'programId', $3::text),
                 false, $5::timestamptz)`,
        [id, person, programB, position, at],
      );
    const c = cases['schedule-direct']!;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_sleep(0.05)');
      const tx = (
        await db.query<{ before: string; started: Date }>(
          `SELECT to_char(date_trunc('milliseconds', transaction_timestamp() - interval '10 milliseconds')
                          AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS before,
                  transaction_timestamp() AS started`,
        )
      ).rows[0]!;
      await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [tx.before]);
      await db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [c.id, programB]);
      await revise(c.id, c.person, tx.before);
      const cut = (await db.query<{ c: Date }>('SELECT assignment_transition_cut($1) AS c', [c.id]))
        .rows[0]!.c;
      expect(cut.getTime()).toBe(tx.started.getTime());
    } finally {
      await db.query('ROLLBACK');
    }
    try {
      await db.query('BEGIN');
      const started = (await db.query<{ t: Date }>('SELECT transaction_timestamp() AS t')).rows[0]!
        .t;
      await db.query('SELECT pg_sleep(0.01)');
      const t = (
        await db.query<{ t: string }>(
          `SELECT to_char(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC',
                          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`,
        )
      ).rows[0]!.t;
      await db.query(`SELECT set_config('iok.assignment_transition_at', $1, true)`, [t]);
      await db.query(`UPDATE assignments SET program_id = $2 WHERE id = $1`, [c.id, programB]);
      await db.query('SAVEPOINT r');
      await revise(c.id, c.person, t);
      await db.query('RELEASE SAVEPOINT r');
      const cut = (await db.query<{ c: Date }>('SELECT assignment_transition_cut($1) AS c', [c.id]))
        .rows[0]!.c;
      expect(cut.getTime()).toBe(started.getTime());
    } finally {
      await db.query('ROLLBACK');
      await db.end();
    }
  });
});
