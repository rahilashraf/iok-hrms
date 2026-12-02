import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
  coverageBoardResponseSchema,
  coverageCandidatesResponseSchema,
  materializeResponseSchema,
  occurrenceListResponseSchema,
  publicationPreviewSchema,
  publicationSchema,
  templateCreatedResponseSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TimingGate, timingModeFrom } from '../scripts/perf-timing-gate.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { publishedProjection } from '../src/scheduling/coverage-projection.js';
import { evaluateDuties } from '../src/scheduling/eligibility.js';
import { forPerson } from '../src/scheduling/expected-work.js';
import { overlapPairs, publicationOverlapCheck } from '../src/scheduling/overlap-detection.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';
import { ackUndeliverable, UNDELIVERABLE } from './support/notifications.js';
import { withPreviewToken } from './support/publication.js';

const PERSONS = 400;
const PROGRAMS = 20;
const TEMPLATES = 1_500;
/** Days of history per assignment: 800 × 1,062 ≈ 850,000 historical duties (S31). */
const HISTORY_DAYS = Number(process.env.SCHEDULE_PERF_HISTORY_DAYS ?? 1_062);
const HORIZON_DAYS = 182;
const RUNS = 20;

/**
 * Phase 3, Batch 3.1A performance smoke at the S31 volumes (ARCHITECTURE §16; approved as test
 * targets, not forecasts): 400 Persons, 800 assignments in 20 programs, 1,500 templates,
 * ≈150,000 duties in the 26-week horizon and ≈850,000 historical, in a scratch database
 * seeded by SQL. The seed disables the scratch database's USER triggers for speed (the table
 * owner may; the exclusion constraints stay on), re-enables them, and checks the invariant
 * view. Limits are generous smoke limits (×3 the §16 targets); the measured p50/p95 are
 * printed for docs/perf/phase-3-3.1a.md. Synthetic data only.
 *
 * Absolute timing thresholds go through `timing()` (scripts/perf-timing-gate.ts): enforced by
 * default, diagnostic only when PERF_TIMING_MODE=diagnostic (CI on shared runners). Every
 * functional, integrity and plan assertion is a plain `expect` and always enforced. Policy:
 * docs/perf/PERF-TIMING-POLICY.md.
 */
describe('core scheduling performance (PostgreSQL, S31 volumes)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  let program: string;
  let person: string;
  let assignment: string;
  const today = torontoToday();
  const results: Record<string, { p50: number; p95: number; rows?: number }> = {};
  const gate = new TimingGate(timingModeFrom(process.env));

  /**
   * An absolute timing threshold (limits unchanged). Enforce mode asserts it exactly as before;
   * diagnostic mode records a miss for the report and fails only beyond the gross-regression
   * backstop.
   */
  function timing(label: string, metric: string, actual: number, limit: number, inclusive = false) {
    const verdict = gate.check(label, metric, actual, limit, inclusive);
    if (verdict.kind === 'pass' || verdict.kind === 'diagnostic-miss') return;
    const message =
      verdict.kind === 'gross-miss'
        ? `${label} ${metric}: beyond the diagnostic gross-regression backstop`
        : `${label} ${metric}`;
    if (inclusive) expect(actual, message).toBeLessThanOrEqual(limit);
    else expect(actual, message).toBeLessThan(limit);
    // Unreachable for a miss; guards against a verdict/assertion mismatch.
    throw new Error(`timing gate verdict ${verdict.kind} did not fail for ${message}`);
  }

  async function timed(label: string, fn: () => Promise<number | undefined>) {
    const samples: number[] = [];
    let rows: number | undefined;
    for (let i = 0; i < RUNS; i++) {
      const start = performance.now();
      rows = await fn();
      samples.push(performance.now() - start);
    }
    // Diagnostics: the samples in run order (PERF_SAMPLES=1).
    if (process.env.PERF_SAMPLES) {
      process.stdout.write(
        `perf samples ${label}: ${samples.map((x) => Math.round(x)).join(',')}\n`,
      );
    }
    samples.sort((x, y) => x - y);
    const p50 = samples[Math.floor(RUNS * 0.5)] ?? 0;
    const p95 = samples[Math.min(RUNS - 1, Math.floor(RUNS * 0.95))] ?? 0;
    results[label] = { p50: Math.round(p50), p95: Math.round(p95), rows };
    return { p50, p95 };
  }

  beforeAll(async () => {
    process.stdout.write(`${gate.banner()}\n`);
    scratch = await createScratchDatabase('schedperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER']);
    const start = addDays(today, -HISTORY_DAYS - 10);
    const seedStart = performance.now();
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at)
      SELECT gen_random_uuid(), 'Perf Program ' || n, now() FROM generate_series(1, ${PROGRAMS}) n`;
    await prisma.$executeRaw`
      INSERT INTO positions (id, title, updated_at)
      SELECT gen_random_uuid(), 'Perf Position ' || n, now() FROM generate_series(1, 10) n`;
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      SELECT gen_random_uuid(), 'Given' || n, 'Family' || n, 'given' || n || '|family' || n,
             (CASE WHEN n % 20 = 0 THEN 'KNOWN_MINOR' ELSE 'KNOWN_ADULT' END)::age_category, now()
      FROM generate_series(1, ${PERSONS}) n`;
    await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'VOLUNTEER', ${start}::date, now() FROM persons p`;
    // Two assignments per Person (800), in two different programs.
    await prisma.$executeRaw`
      WITH e AS (SELECT id, person_id, row_number() OVER (ORDER BY id) AS n FROM engagements),
      pr AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM programs),
      po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions)
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      SELECT gen_random_uuid(), e.id, e.person_id, (SELECT id FROM po WHERE k = (e.n + s) % 10),
             (SELECT id FROM pr WHERE k = (e.n * 2 + s) % ${PROGRAMS}), ${start}::date, now()
      FROM e, generate_series(0, 1) s`;
    // Autovacuum on ~1M freshly inserted rows outlives the test and blocks the scratch drop
    // (its worker belongs to another role); this database is analyzed explicitly instead.
    for (const table of ['shift_occurrences', 'shift_occurrence_revisions']) {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    }
    await prisma.$executeRawUnsafe('ALTER TABLE schedule_templates DISABLE TRIGGER USER');
    await prisma.$executeRawUnsafe('ALTER TABLE shift_occurrences DISABLE TRIGGER USER');
    try {
      // 1,500 weekly templates (two per assignment, minus 100), each with its revision.
      await prisma.$executeRaw`
        WITH a AS (SELECT id, person_id, program_id, row_number() OVER (ORDER BY id) AS n FROM assignments)
        INSERT INTO schedule_templates (id, assignment_id, person_id, program_id, weekdays,
          interval_weeks, anchor_date, start_date, local_start_time, local_end_time, status,
          materialized_through, updated_at)
        SELECT gen_random_uuid(), a.id, a.person_id, a.program_id,
               ARRAY[1 + (a.n + t) % 7]::smallint[], 1, ${start}::date, ${start}::date,
               TIME '06:00', TIME '07:00', 'ACTIVE', ${addDays(today, HORIZON_DAYS)}::date, now()
        FROM a, generate_series(0, 1) t WHERE (a.n - 1) * 2 + t < ${TEMPLATES}`;
      await prisma.$executeRaw`
        INSERT INTO schedule_template_revisions (template_id, revision, snapshot, change_reason)
        SELECT id, 1, '{}'::jsonb, 'CREATED' FROM schedule_templates`;
      // One duty a day per assignment: history and the 26-week horizon (≈1,000,000 rows).
      await prisma.$executeRaw`
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        SELECT gen_random_uuid(), a.id, a.person_id, a.program_id, a.position_id, 'ONE_OFF', d::date,
               TIME '09:00', TIME '12:00',
               (d::date + TIME '09:00') AT TIME ZONE 'America/Toronto',
               (d::date + TIME '12:00') AT TIME ZONE 'America/Toronto', now()
        FROM assignments a,
             generate_series(${addDays(today, -HISTORY_DAYS)}::date, ${addDays(today, HORIZON_DAYS - 1)}::date, INTERVAL '1 day') d`;
      await prisma.$executeRaw`
        INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
          program_id, position_id, origin, local_date, local_start_time, local_end_time,
          end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
        SELECT id, 1, assignment_id, person_id, program_id, position_id, origin, local_date,
               local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
               detached, status, self_prepared, 'CREATED' FROM shift_occurrences`;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE schedule_templates ENABLE TRIGGER USER');
      await prisma.$executeRawUnsafe('ALTER TABLE shift_occurrences ENABLE TRIGGER USER');
    }
    await prisma.$executeRawUnsafe('ANALYZE');
    process.stdout.write(`schedule perf seed: ${Math.round(performance.now() - seedStart)} ms\n`);
    const pick = await prisma.$queryRaw<{ program_id: string; person_id: string; id: string }[]>`
      SELECT a.program_id, a.person_id, a.id FROM assignments a JOIN persons p ON p.id = a.person_id
      WHERE p.age_category = 'KNOWN_ADULT' ORDER BY a.id LIMIT 1`;
    program = pick[0]?.program_id ?? '';
    person = pick[0]?.person_id ?? '';
    assignment = pick[0]?.id ?? '';
  }, 900_000);

  afterAll(async () => {
    process.stdout.write(`schedule perf (ms): ${JSON.stringify(results)}\n`);
    process.stdout.write(`${gate.banner()}\n${gate.report()}\n`);
    for (const line of gate.annotations()) process.stdout.write(`${line}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        gate.summaryMarkdown('Scheduling performance smoke'),
      );
    }
    await app?.close();
    await scratch?.drop();
  });

  it('holds the S31 volumes with no invariant violation', async () => {
    const counts = await prisma.$queryRaw<{ a: number; t: number; o: number; h: number }[]>`
      SELECT (SELECT count(*)::int FROM assignments) AS a,
             (SELECT count(*)::int FROM schedule_templates) AS t,
             (SELECT count(*)::int FROM shift_occurrences WHERE local_date >= ${today}::date) AS o,
             (SELECT count(*)::int FROM shift_occurrences WHERE local_date < ${today}::date) AS h`;
    expect(counts[0]?.a).toBe(800);
    expect(counts[0]?.t).toBe(TEMPLATES);
    expect(counts[0]?.o).toBeGreaterThanOrEqual(145_000);
    process.stdout.write(`schedule perf volumes: ${JSON.stringify(counts[0])}\n`);
    const start = performance.now();
    expect(await prisma.$queryRaw`SELECT * FROM schedule_invariant_violations LIMIT 5`).toEqual([]);
    results['invariant view (full scan)'] = {
      p50: Math.round(performance.now() - start),
      p95: Math.round(performance.now() - start),
    };
  }, 300_000);

  it('serves a program week calendar (§16: ≤ 250 / 600 ms)', async () => {
    const to = addDays(today, 6);
    const { p50, p95 } = await timed('program week', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/occurrences?from=${today}&to=${to}&programId=${program}&limit=500`,
        ),
        200,
      );
      return occurrenceListResponseSchema.parse(res.body).items.length;
    });
    timing('program week', 'p50', p50, 750);
    timing('program week', 'p95', p95, 1_800);
  });

  it('serves an organization-wide week page of 500 duties', async () => {
    const { p95 } = await timed('organization week page (500)', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/occurrences?from=${today}&to=${addDays(today, 6)}&limit=500`,
        ),
        200,
      );
      return occurrenceListResponseSchema.parse(res.body).items.length;
    });
    timing('organization week page (500)', 'p95', p95, 1_800);
  });

  it('serves a Person 4-week schedule (§16: ≤ 100 / 250 ms)', async () => {
    const { p50, p95 } = await timed('person 4 weeks', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/occurrences?from=${today}&to=${addDays(today, 27)}&personId=${person}`,
        ),
        200,
      );
      return occurrenceListResponseSchema.parse(res.body).items.length;
    });
    timing('person 4 weeks', 'p50', p50, 300);
    timing('person 4 weeks', 'p95', p95, 750);
  });

  it('checks overlaps per mutation on the index (§16: ≤ 20 ms)', async () => {
    const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN (ANALYZE, FORMAT TEXT) SELECT o.id FROM shift_occurrences o
       WHERE o.assignment_id = '${assignment}'::uuid AND o.status <> 'CANCELLED'
         AND tstzrange(o.start_at, o.end_at, '[)') && tstzrange(now(), now() + interval '3 hours', '[)')`,
    );
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).not.toMatch(/Seq Scan on shift_occurrences/);
    const exec = Number(/Execution Time: ([\d.]+) ms/.exec(text)?.[1] ?? '999');
    results['overlap check (SQL)'] = { p50: Math.round(exec), p95: Math.round(exec) };
    timing('overlap check (SQL)', 'execution', exec, 60);
    // A whole one-off creation through the API (locks, checks, insert, revision, audit).
    let n = 0;
    const { p95 } = await timed('create one-off duty (API)', async () => {
      n += 1;
      s.ok(
        await s.call(owner, 'post', '/schedules/occurrences', {
          assignmentId: assignment,
          localDate: addDays(today, n),
          localStartTime: '18:00',
          localEndTime: '19:00',
          reason: 'Perf smoke',
        }),
        201,
      );
      return 1;
    });
    timing('create one-off duty (API)', 'p95', p95, 750);
  });

  it('materializes one daily template for 26 weeks, 20 runs on S31 data (§16: ≤ 300 ms)', async () => {
    // 20 different adult assignments (each already holding ≈1,240 duties), a daily template
    // from tomorrow (183 duties each), one activation per run: the whole API request.
    const targets = await prisma.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM assignments a JOIN persons p ON p.id = a.person_id
      WHERE p.age_category = 'KNOWN_ADULT' AND a.id <> ${assignment}::uuid
      ORDER BY a.id LIMIT ${RUNS}`;
    const samples: number[] = [];
    let rows = 0;
    for (const target of targets) {
      const created = templateCreatedResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', '/schedules/templates', {
            assignmentId: target.id,
            weekdays: [1, 2, 3, 4, 5, 6, 7],
            startDate: addDays(today, 1),
            localStartTime: '20:00',
            localEndTime: '21:00',
          }),
          201,
        ).body,
      );
      const start = performance.now();
      const activated = materializeResponseSchema.parse(
        s.ok(
          await s.call(owner, 'post', `/schedules/templates/${created.template.id}/activate`, {
            version: 1,
          }),
          200,
        ).body,
      );
      samples.push(performance.now() - start);
      rows = activated.materialized;
      expect(activated.materialized).toBeGreaterThanOrEqual(180);
    }
    samples.sort((x, y) => x - y);
    const p50 = samples[Math.floor(samples.length * 0.5)] ?? 0;
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? 0;
    results['materialize 26 weeks (daily, API, 20 runs)'] = {
      p50: Math.round(p50),
      p95: Math.round(p95),
      rows,
    };
    // The §16 target is asserted at p50; p95 keeps the ×3 smoke margin used for every check.
    timing('materialize 26 weeks (daily, API, 20 runs)', 'p50', p50, 300, true);
    timing('materialize 26 weeks (daily, API, 20 runs)', 'p95', p95, 900);
  }, 300_000);

  it('serves a dense program week of ≈ 1,500 duties (§16: ≤ 250 / 600 ms)', async () => {
    // Densify one week of the chosen program to ≈ 1,500 duties: extra one-hour duties in the
    // afternoon for its assignments (no overlap with the seeded 09:00–12:00 duties).
    const to = addDays(today, 6);
    const existing = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM shift_occurrences
      WHERE program_id = ${program}::uuid AND local_date BETWEEN ${today}::date AND ${to}::date`;
    const extra = 1_500 - (existing[0]?.n ?? 0);
    await prisma.$executeRaw`
      WITH c AS (
        SELECT a.id, a.person_id, a.program_id, a.position_id, d::date AS day, h
        FROM assignments a, generate_series(${today}::date, ${to}::date, INTERVAL '1 day') d,
             generate_series(13, 18) h
        WHERE a.program_id = ${program}::uuid
        ORDER BY h, a.id, d LIMIT ${extra}),
      ins AS (
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        SELECT gen_random_uuid(), c.id, c.person_id, c.program_id, c.position_id, 'ONE_OFF', c.day,
               make_time(c.h, 0, 0), make_time(c.h, 30, 0),
               (c.day + make_time(c.h, 0, 0)) AT TIME ZONE 'America/Toronto',
               (c.day + make_time(c.h, 30, 0)) AT TIME ZONE 'America/Toronto', now()
        FROM c RETURNING *)
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, origin, local_date, local_start_time, local_end_time,
        end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
      SELECT id, 1, assignment_id, person_id, program_id, position_id, origin, local_date,
             local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
             detached, status, self_prepared, 'CREATED' FROM ins`;
    await prisma.$executeRawUnsafe('ANALYZE shift_occurrences');
    // The calendar reads the whole week: pages of 500 until the cursor ends.
    const { p50, p95 } = await timed('dense program week (all pages)', async () => {
      let cursor: string | null = null;
      let total = 0;
      do {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/occurrences?from=${today}&to=${to}&programId=${program}&limit=500${
              cursor ? `&cursor=${cursor}` : ''
            }`,
          ),
          200,
        );
        const page = occurrenceListResponseSchema.parse(res.body);
        total += page.items.length;
        cursor = page.nextCursor;
      } while (cursor);
      return total;
    });
    expect(results['dense program week (all pages)']?.rows).toBe(1_500);
    timing('dense program week (all pages)', 'p50', p50, 750);
    timing('dense program week (all pages)', 'p95', p95, 1_800);
  });
  it('previews and publishes a program month of ≈ 3,000 pending changes in one transaction (§16: ≤ 5 s)', async () => {
    // Batch 3.2. The S31 seed leaves every horizon duty as a draft; densify one program month
    // to ≈ 3,000 pending duties (evening half-hours, clear of the seeded and dense-week duties).
    const from = addDays(today, 7);
    const to = addDays(today, 36);
    const existing = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM shift_occurrences
      WHERE program_id = ${program}::uuid AND local_date BETWEEN ${from}::date AND ${to}::date
        AND published_revision IS DISTINCT FROM revision`;
    const extra = Math.max(0, 3_000 - (existing[0]?.n ?? 0));
    await prisma.$executeRaw`
      WITH c AS (
        SELECT a.id, a.person_id, a.program_id, a.position_id, d::date AS day, h
        FROM assignments a, generate_series(${from}::date, ${to}::date, INTERVAL '1 day') d,
             generate_series(19, 22) h
        WHERE a.program_id = ${program}::uuid
          -- Clear of every live duty of the assignment (earlier tests in this file add some).
          AND NOT EXISTS (
            SELECT 1 FROM shift_occurrences x
            WHERE x.assignment_id = a.id AND x.status <> 'CANCELLED'
              AND tstzrange(x.start_at, x.end_at, '[)') && tstzrange(
                (d::date + make_time(h, 0, 0)) AT TIME ZONE 'America/Toronto',
                (d::date + make_time(h, 30, 0)) AT TIME ZONE 'America/Toronto', '[)'))
        ORDER BY h, a.id, d LIMIT ${extra}),
      ins AS (
        INSERT INTO shift_occurrences (id, assignment_id, person_id, program_id, position_id,
          origin, local_date, local_start_time, local_end_time, start_at, end_at, updated_at)
        SELECT gen_random_uuid(), c.id, c.person_id, c.program_id, c.position_id, 'ONE_OFF', c.day,
               make_time(c.h, 0, 0), make_time(c.h, 30, 0),
               (c.day + make_time(c.h, 0, 0)) AT TIME ZONE 'America/Toronto',
               (c.day + make_time(c.h, 30, 0)) AT TIME ZONE 'America/Toronto', now()
        FROM c RETURNING *)
      INSERT INTO shift_occurrence_revisions (occurrence_id, revision, assignment_id, person_id,
        program_id, position_id, origin, local_date, local_start_time, local_end_time,
        end_day_offset, start_at, end_at, dst_flags, detached, status, self_prepared, change_reason)
      SELECT id, 1, assignment_id, person_id, program_id, position_id, origin, local_date,
             local_start_time, local_end_time, end_day_offset, start_at, end_at, dst_flags,
             detached, status, self_prepared, 'CREATED' FROM ins`;
    await prisma.$executeRawUnsafe('ANALYZE shift_occurrences');
    const query = `programId=${program}&from=${from}&to=${to}`;
    const preview = await timed('publication preview (program month)', async () => {
      const res = s.ok(await s.call(owner, 'get', `/schedules/publications/preview?${query}`), 200);
      const body = publicationPreviewSchema.parse(res.body);
      return body.added.length + body.changed.length + body.cancelled.length;
    });
    const pending = results['publication preview (program month)']?.rows ?? 0;
    // Batch 3.3: the overlap gate alone over the month's pending duties.
    const monthIds = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM shift_occurrences WHERE program_id = ${program}::uuid
          AND local_date BETWEEN ${from}::date AND ${to}::date
          AND published_revision IS DISTINCT FROM revision`
    ).map((r) => r.id);
    const overlapGate = await timed('overlap gate, program month (3,000 duties)', async () => {
      const r = await publicationOverlapCheck(prisma, monthIds, monthIds);
      return r.unauthorized.length;
    });
    timing('overlap gate, program month (3,000 duties)', 'p95', overlapGate.p95, 1_500);
    expect(pending).toBeGreaterThanOrEqual(2_900);
    timing('publication preview (program month)', 'p95', preview.p95, 2_500);
    // One publication: it consumes the pending set, so it is measured once.
    // Batch 3.6 (G7): the token comes from a preview taken first (not timed); the publication
    // itself recomputes and compares the reviewed state under its locks, and that is timed.
    const monthBody = await withPreviewToken(
      s,
      owner,
      ackUndeliverable({ programId: program, from, to }),
    );
    const start = performance.now();
    const res = s.ok(
      await s.call(owner, 'post', '/schedules/publications', monthBody, randomUUID()),
      201,
    );
    const elapsed = Math.round(performance.now() - start);
    const published = publicationSchema.parse(res.body);
    results['publish program month (one transaction)'] = {
      p50: elapsed,
      p95: elapsed,
      rows: published.itemCount,
    };
    expect(published.itemCount).toBe(pending);
    timing('publish program month (one transaction)', 'once', elapsed, 5_000);
    expect(await prisma.$queryRaw`SELECT * FROM schedule_invariant_violations LIMIT 5`).toEqual([]);
  }, 300_000);

  it('resolves an assignment end over 26 weeks of future duties in one transaction', async () => {
    // Batch 3.2 (R4.7): the impact token, then the end with CANCEL (≈ 180 duties, published
    // ones published-cancelled), on S31 data, under the exclusive access lock.
    const pick = await prisma.$queryRaw<{ id: string; version: number }[]>`
      SELECT a.id, a.version FROM assignments a JOIN persons p ON p.id = a.person_id
      WHERE p.age_category = 'KNOWN_ADULT' AND a.program_id <> ${program}::uuid
        -- Never the overlap tests' subject Person (random ids made this collide, 2026-11-20).
        AND a.person_id <> ${person}::uuid
      ORDER BY a.id DESC LIMIT 1`;
    const target = pick[0];
    const body = {
      version: target?.version,
      endDate: today,
      endReasonCategory: 'COMPLETED',
      reason: 'Synthetic perf end',
    };
    const refusal = s.problem(
      await s.call(owner, 'post', `/assignments/${target?.id}/end`, body),
      409,
      'SCHEDULE_IMPACT',
    );
    const start = performance.now();
    s.ok(
      await s.call(
        owner,
        'post',
        `/assignments/${target?.id}/end`,
        {
          ...body,
          scheduleResolution: {
            acknowledgeWarnings: [UNDELIVERABLE],
            impactToken: refusal.scheduleImpact?.impactToken,
            uncovered: { action: 'CANCEL' },
          },
        },
        randomUUID(),
      ),
      200,
    );
    const elapsed = Math.round(performance.now() - start);
    results['assignment end with impact resolution'] = {
      p50: elapsed,
      p95: elapsed,
      rows: refusal.scheduleImpact?.occurrences,
    };
    expect(refusal.scheduleImpact?.occurrences).toBeGreaterThan(150);
    timing('assignment end with impact resolution', 'once', elapsed, 5_000);
  }, 300_000);

  it('detects and classifies one Person’s overlaps for a mutation (Batch 3.3; §16: ≤ 20 ms)', async () => {
    // The S31 seed gives every Person two assignments with daily 09:00–12:00 duties: a
    // cross-assignment overlap every day (≈ 400 × 1,000 working overlaps in all).
    // One duty and the overlapping duty of the Person's other assignment, both being published.
    const ids = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM shift_occurrences WHERE person_id = ${person}::uuid
          AND local_date = ${addDays(today, 20)}::date AND local_start_time = TIME '09:00'
        ORDER BY assignment_id = ${assignment}::uuid DESC`
    ).map((r) => r.id);
    expect(ids).toHaveLength(2);
    const { p50, p95 } = await timed('overlap check, one duty (POST_PUBLICATION)', async () => {
      const r = await publicationOverlapCheck(prisma, ids, ids.slice(0, 1));
      return r.unauthorized.length;
    });
    expect(results['overlap check, one duty (POST_PUBLICATION)']?.rows).toBe(1);
    timing('overlap check, one duty (POST_PUBLICATION)', 'p50', p50, 20);
    timing('overlap check, one duty (POST_PUBLICATION)', 'p95', p95, 60);
    const week = await timed(
      'overlap detection, one Person, 4 weeks (WORKING)',
      async () =>
        (
          await overlapPairs(
            prisma,
            { kind: 'WORKING' },
            {
              personIds: [person],
              from: new Date(`${today}T00:00:00Z`),
              to: new Date(`${addDays(today, 28)}T00:00:00Z`),
            },
          )
        ).length,
    );
    timing('overlap detection, one Person, 4 weeks (WORKING)', 'p95', week.p95, 60);
  });

  it('lists a week of organization-wide overlaps (Batch 3.3; GET /schedules/overlaps)', async () => {
    const from = addDays(today, 40);
    const to = addDays(today, 46);
    const { p95 } = await timed('overlaps list, organization week (500 page)', async () => {
      const res = s.ok(
        await s.call(owner, 'get', `/schedules/overlaps?from=${from}&to=${to}&limit=500`),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    expect(results['overlaps list, organization week (500 page)']?.rows).toBe(500);
    timing('overlaps list, organization week (500 page)', 'p95', p95, 1_800);
    const one = await timed('overlaps list, one Person, 93 days', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/overlaps?from=${today}&to=${addDays(today, 92)}&personId=${person}&limit=500`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    expect(results['overlaps list, one Person, 93 days']?.rows).toBeGreaterThan(80);
    timing('overlaps list, one Person, 93 days', 'p95', one.p95, 750);
  });

  it('evaluates eligibility at S31 volumes (Batch 3.4A: engine, preflight report, activation counts)', async () => {
    // One requirement per program (a synthetic type), so every duty has an applicable
    // requirement; a qualification for every other Person (verified), the rest unmet.
    await prisma.$executeRaw`INSERT INTO qualification_types (id, name)
      VALUES ('0193c000-0000-7000-8000-00000000aa01'::uuid, 'Perf check')`;
    await prisma.$executeRaw`
      INSERT INTO eligibility_requirements (id, qualification_type_id, program_id, start_date,
        enforcement, updated_at)
      SELECT gen_random_uuid(), '0193c000-0000-7000-8000-00000000aa01'::uuid, p.id,
             ${addDays(today, -400)}::date, 'BLOCKING', now() FROM programs p`;
    await prisma.$executeRaw`ANALYZE eligibility_requirements`;
    const ids = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM shift_occurrences WHERE program_id = ${program}::uuid
          AND local_date BETWEEN ${addDays(today, 7)}::date AND ${addDays(today, 36)}::date
          AND status <> 'CANCELLED' LIMIT 3000`
    ).map((r) => r.id);
    const engine = await timed(
      'eligibility engine, 3,000 duties',
      async () => (await evaluateDuties(prisma, ids)).length,
    );
    expect(results['eligibility engine, 3,000 duties']?.rows).toBe(ids.length);
    timing('eligibility engine, 3,000 duties', 'p95', engine.p95, 1_500);
    const one = await timed(
      'eligibility engine, one duty',
      async () => (await evaluateDuties(prisma, ids.slice(0, 1))).length,
    );
    timing('eligibility engine, one duty', 'p95', one.p95, 60);
    const report = await timed('classification report (20 requirements)', async () => {
      const res = s.ok(
        await s.call(owner, 'get', '/organization/eligibility-requirements/classification-report'),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    timing('classification report (20 requirements)', 'p95', report.p95, 10_000);
    const state = await timed('scheduling eligibility state with counts', async () => {
      s.ok(await s.call(owner, 'get', '/organization/scheduling-eligibility'), 200);
      return 1;
    });
    timing('scheduling eligibility state with counts', 'p95', state.p95, 5_000);
  }, 600_000);

  it('serves coverage at S31 volumes (Batch 3.4B: board, candidates, R12.3 projection, publication)', async () => {
    // Another program's month (its seeded duties are still drafts): one RELEASED request on the
    // first hour of 600 duties, each with one DRAFT coverage by one of 20 new supply substitutes
    // (new Persons with no duties, so I5 and I7 hold).
    const pick = await prisma.$queryRaw<{ id: string }[]>`
      SELECT a.program_id AS id FROM assignments a WHERE a.program_id <> ${program}::uuid
      GROUP BY a.program_id ORDER BY count(*) DESC, a.program_id LIMIT 1`;
    const p2 = pick[0]?.id ?? '';
    const from = addDays(today, 40);
    const to = addDays(today, 69);
    // Deterministic fixture (BATCH-3.5-NOTES §10.2): the substitutes take the position of the
    // duties they cover, read from those duties, instead of the lowest-id position. Before, the
    // position matched only when `p2` happened to hold position rank 0, so in about 1 run in 20
    // every coverage carried POSITION_DIFFERENT and the publication was (correctly) refused.
    // POSITION_DIFFERENT and its acknowledgement are covered by coverage.int-spec.ts (S13 tier 3).
    const p2Positions = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT o.position_id AS id FROM shift_occurrences o
      WHERE o.program_id = ${p2}::uuid AND o.local_date BETWEEN ${from}::date AND ${to}::date
        AND o.status <> 'CANCELLED' AND o.local_start_time = TIME '09:00'`;
    // Fixture precondition: the covered duties share one position, so a single substitute
    // position matches every one. A seed change that breaks this fails here, not as a 409.
    expect(p2Positions, 'covered duties of p2 must share one position').toHaveLength(1);
    const coveredPosition = p2Positions[0]?.id ?? '';
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          WITH np AS (
            INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
            SELECT gen_random_uuid(), 'Supply' || n, 'Cover' || n, 'supply' || n || '|cover' || n,
                   'KNOWN_ADULT', now() FROM generate_series(1, 20) n RETURNING id),
          pd AS (INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM np RETURNING person_id),
          ne AS (
            INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
            SELECT gen_random_uuid(), person_id, 'VOLUNTEER', ${addDays(today, -30)}::date, now() FROM pd RETURNING id, person_id)
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, kind, start_date, updated_at)
          SELECT gen_random_uuid(), ne.id, ne.person_id, ${coveredPosition}::uuid,
                 ${p2}::uuid, 'SUPPLY_POOL', ${addDays(today, -30)}::date, now() FROM ne`;
        await tx.$executeRaw`
          WITH d AS (
            SELECT o.id, o.program_id, o.assignment_id, o.person_id, o.start_at,
                   row_number() OVER (PARTITION BY o.local_date ORDER BY o.id) AS k
            FROM shift_occurrences o
            WHERE o.program_id = ${p2}::uuid AND o.local_date BETWEEN ${from}::date AND ${to}::date
              AND o.status <> 'CANCELLED' AND o.local_start_time = TIME '09:00'),
          sel AS (SELECT * FROM d WHERE k <= 20),
          q AS (
            INSERT INTO coverage_requirements (id, occurrence_id, program_id, holder_assignment_id,
              holder_person_id, start_at, end_at, reason_category, release_state, updated_at)
            SELECT gen_random_uuid(), id, program_id, assignment_id, person_id, start_at,
                   start_at + interval '1 hour', 'TRAINING', 'RELEASED', now() FROM sel
            RETURNING *),
          qr AS (
            INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
              start_at, end_at, reason_category, release_state, self_prepared, change_reason)
            SELECT id, 1, occurrence_id, start_at, end_at, reason_category, release_state, false, 'CREATED'
            FROM q RETURNING requirement_id),
          subs AS (
            SELECT id, person_id, row_number() OVER (ORDER BY id) AS k FROM assignments
            WHERE program_id = ${p2}::uuid AND kind = 'SUPPLY_POOL'),
          c AS (
            INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
              holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
              pay_arrangement, status, updated_at)
            SELECT gen_random_uuid(), q.id, q.occurrence_id, q.program_id, q.holder_person_id,
                   subs.id, subs.person_id, q.start_at, q.end_at, 'TO_BE_DETERMINED', 'DRAFT', now()
            FROM q JOIN sel ON sel.id = q.occurrence_id JOIN subs ON subs.k = sel.k
            RETURNING *)
          INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
            substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
            status, self_prepared, change_reason)
          SELECT id, 1, requirement_id, substitute_assignment_id, substitute_person_id, start_at,
                 end_at, pay_arrangement, status, false, 'CREATED' FROM c`;
      },
      { timeout: 120_000 },
    );
    await prisma.$executeRawUnsafe('ANALYZE coverage_requirements');
    await prisma.$executeRawUnsafe('ANALYZE coverage_assignments');
    const counts = await prisma.$queryRaw<{ q: number; c: number }[]>`
      SELECT (SELECT count(*)::int FROM coverage_requirements) AS q,
             (SELECT count(*)::int FROM coverage_assignments) AS c`;
    expect(counts[0]).toEqual({ q: 600, c: 600 });
    // Regression (§10.2): every coverage's substitute holds the covered duty's position.
    const mismatched = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM coverage_assignments c
      JOIN assignments sa ON sa.id = c.substitute_assignment_id
      JOIN shift_occurrences o ON o.id = c.occurrence_id
      WHERE sa.position_id IS DISTINCT FROM o.position_id`;
    expect(mismatched[0]?.n).toBe(0);
    const board = await timed(
      'coverage board, program month (600 requests, page of 200)',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/coverage?programId=${p2}&from=${from}&to=${to}&limit=200`,
          ),
          200,
        );
        return coverageBoardResponseSchema.parse(res.body).items.length;
      },
    );
    expect(results['coverage board, program month (600 requests, page of 200)']?.rows).toBe(200);
    timing('coverage board, program month (600 requests, page of 200)', 'p95', board.p95, 2_500);
    const requirement = (
      await prisma.$queryRaw<
        { id: string }[]
      >`SELECT id FROM coverage_requirements ORDER BY id LIMIT 1`
    )[0]?.id;
    const cands = await timed('coverage candidates, one request (page of 100)', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/coverage-requirements/${requirement}/candidates?limit=100`,
        ),
        200,
      );
      return coverageCandidatesResponseSchema.parse(res.body).items.length;
    });
    expect(results['coverage candidates, one request (page of 100)']?.rows).toBeGreaterThan(20);
    timing('coverage candidates, one request (page of 100)', 'p95', cands.p95, 2_500);
    const query = `programId=${p2}&from=${from}&to=${to}`;
    const preview = await timed('publication preview with coverage (program month)', async () => {
      const res = s.ok(await s.call(owner, 'get', `/schedules/publications/preview?${query}`), 200);
      const body = publicationPreviewSchema.parse(res.body);
      return body.added.length + body.changed.length + body.cancelled.length;
    });
    timing('publication preview with coverage (program month)', 'p95', preview.p95, 2_500);
    // Regression (§10.2): with the deterministic fixture the preview carries no
    // POSITION_DIFFERENT; the only warning the publication below acknowledges is the
    // undeliverable-recipients notice. Any other warning fails here, by name, instead of as an
    // unexplained 409 (which is still asserted against below and never suppressed).
    const coveragePreview = publicationPreviewSchema.parse(
      s.ok(await s.call(owner, 'get', `/schedules/publications/preview?${query}`), 200).body,
    );
    expect(coveragePreview.warnings.map((w) => w.code).filter((c) => c !== UNDELIVERABLE)).toEqual(
      [],
    );
    const coverageBody = await withPreviewToken(
      s,
      owner,
      ackUndeliverable({ programId: p2, from, to }),
    );
    const start = performance.now();
    const raw = await s.call(owner, 'post', '/schedules/publications', coverageBody, randomUUID());
    // Diagnostic (Batch 3.5): an intermittent 409 was seen twice in five runs and could not be
    // reproduced; the body is printed if it ever happens again.
    if (raw.status !== 201)
      process.stdout.write(`coverage publish ${raw.status}: ${raw.text.slice(0, 3000)}\n`);
    const res = s.ok(raw, 201);
    const elapsed = Math.round(performance.now() - start);
    const pub = publicationSchema.parse(res.body);
    results['publish program month with 1,200 coverage items (one transaction)'] = {
      p50: elapsed,
      p95: elapsed,
      rows: pub.itemCount,
    };
    expect(pub.items.filter((i) => i.subjectType === 'COVERAGE')).toHaveLength(600);
    expect(pub.items.filter((i) => i.subjectType === 'COVERAGE_REQUIREMENT')).toHaveLength(600);
    timing(
      'publish program month with 1,200 coverage items (one transaction)',
      'once',
      elapsed,
      5_000,
    );
    const ids = (
      await prisma.$queryRaw<
        { id: string }[]
      >`SELECT occurrence_id AS id FROM coverage_requirements`
    ).map((r) => r.id);
    const proj = await timed(
      'R12.3 published projection, 600 duties',
      async () =>
        (await publishedProjection(prisma, ids)).filter((x) => x.substitutes.length === 1).length,
    );
    expect(results['R12.3 published projection, 600 duties']?.rows).toBe(600);
    timing('R12.3 published projection, 600 duties', 'p95', proj.p95, 1_500);
    expect(await prisma.$queryRaw`SELECT * FROM schedule_invariant_violations LIMIT 5`).toEqual([]);
  }, 600_000);

  it('serves Batch 3.5 self-service and expected work at S31 volumes', async () => {
    // Uses the state the earlier tests left: the published program month (3,000 duties, each
    // notified) and the other program's month with 600 published one-hour coverages.
    const busiest = await prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT recipient_person_id AS id, count(*)::int AS n FROM notifications
      GROUP BY recipient_person_id ORDER BY count(*) DESC, recipient_person_id LIMIT 1`;
    const reader = busiest[0];
    if (!reader) throw new Error('no notifications');
    const substitute = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT substitute_person_id AS id FROM coverage_assignments
        WHERE published_status = 'CONFIRMED'
        GROUP BY substitute_person_id ORDER BY count(*) DESC, substitute_person_id LIMIT 1`
    )[0]?.id as string;
    const holder = (
      await prisma.$queryRaw<{ id: string; d: Date }[]>`
        SELECT c.holder_person_id AS id, o.local_date AS d FROM coverage_assignments c
        JOIN shift_occurrences o ON o.id = c.occurrence_id
        WHERE c.published_status = 'CONFIRMED' ORDER BY c.id LIMIT 1`
    )[0];
    if (!holder) throw new Error('no covered holder');
    const holderDay = holder.d.toISOString().slice(0, 10);
    // A linked Employee for the notification reader (fixture link, trusted credential).
    const user = await createTestUser(app, { displayName: 'Synthetic Perf Employee' });
    await grantRole(app, user.id, 'EMPLOYEE');
    await prisma.$executeRaw`UPDATE users SET person_id = ${reader.id}::uuid, version = version + 1
                             WHERE id = ${user.id}::uuid`;
    const employee = { user, session: await signIn(app, user) };

    // ARCHITECTURE §16: expected segments, one Person, one day ≤ 30 ms / 80 ms (the internal
    // Phase 4 service, no HTTP).
    const oneDay = await timed(
      'expected segments, one Person, one day (internal)',
      async () => (await forPerson(prisma, holder.id, holderDay, holderDay)).length,
    );
    expect(results['expected segments, one Person, one day (internal)']?.rows).toBeGreaterThan(0);
    timing('expected segments, one Person, one day (internal)', 'p95', oneDay.p95, 80);
    const month = await timed('expected segments endpoint, substitute, 31 days', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/expected-segments?personId=${substitute}&from=${addDays(today, 40)}&to=${addDays(today, 70)}`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    expect(results['expected segments endpoint, substitute, 31 days']?.rows).toBeGreaterThan(10);
    timing('expected segments endpoint, substitute, 31 days', 'p95', month.p95, 2_500);
    // ARCHITECTURE §16: a Person's 4-week schedule ≤ 100 ms / 250 ms.
    const mine = await timed('/me/schedule, 4 weeks', async () => {
      const res = s.ok(
        await s.call(employee, 'get', `/me/schedule?from=${today}&to=${addDays(today, 27)}`),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    timing('/me/schedule, 4 weeks', 'p95', mine.p95, 250);
    const page = await timed(
      `/me/notifications, first page of 50 (history ${reader.n})`,
      async () => {
        const res = s.ok(await s.call(employee, 'get', '/me/notifications?limit=50'), 200);
        return (res.body as { items: unknown[] }).items.length;
      },
    );
    timing('/me/notifications, first page of 50', 'p95', page.p95, 2_500);
    const first = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM notifications WHERE recipient_person_id = ${reader.id}::uuid
        ORDER BY created_at DESC, id DESC LIMIT 1`
    )[0]?.id;
    const read = await timed('/me/notifications/:id/read (idempotent)', async () => {
      s.ok(await s.call(employee, 'post', `/me/notifications/${first}/read`, {}), 200);
      return 1;
    });
    timing('/me/notifications/:id/read (idempotent)', 'p95', read.p95, 2_500);
    const start = performance.now();
    s.ok(await s.call(employee, 'post', '/me/notifications/read-all', {}), 200);
    results[`/me/notifications/read-all (${reader.n} notices)`] = {
      p50: Math.round(performance.now() - start),
      p95: Math.round(performance.now() - start),
      rows: reader.n,
    };
    expect(await prisma.$queryRaw`SELECT * FROM schedule_invariant_violations LIMIT 5`).toEqual([]);
  }, 600_000);
});
