import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  coverageBoardResponseSchema,
  coverageCandidatesResponseSchema,
  occurrenceListResponseSchema,
  publicationPreviewSchema,
  publicationSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../src/cli/iok-cli.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { forPerson } from '../src/scheduling/expected-work.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { UNDELIVERABLE } from './support/notifications.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

/**
 * Phase 3, Batch 3.8: S31 full-volume acceptance performance (TEST-AND-ACCEPTANCE-PLAN §5,
 * ARCHITECTURE §16). Unlike the per-batch smoke (`scheduling-performance.perf-spec.ts`, which
 * keeps coverage at 600 requests and has no authorizations), this run seeds the whole S31
 * dataset in one scratch database:
 *
 * - 400 Persons, 800 assignments in 20 programs, 1,500 templates;
 * - ≈ 145,600 horizon duties (26 weeks) and ≈ 850,000 historical;
 * - 10,000 coverage requests with 12,000 coverage assignments (one program-month dense);
 * - 2,000 overlap authorizations (400 active standing, 1,600 revoked temporary);
 * - four published weeks for every program (through the G7 preview-token workflow), with
 *   their notifications.
 *
 * It then measures every Phase 3 read and write path the brief lists, prints every sample
 * (no averaging), and writes the results to `S31_PERF_OUT` (JSON) for docs/perf/phase-3-3.8.md.
 * Assertions keep the approved limits; nothing is relaxed. Synthetic data only.
 */
const PERSONS = 400;
const PROGRAMS = 20;
const TEMPLATES = 1_500;
const HISTORY_DAYS = 1_062;
const HORIZON_DAYS = 182;
const RUNS = Number(process.env.S31_RUNS ?? 20);
const PUBLISHED_DAYS = 28;

interface Result {
  p50: number;
  p95: number;
  max: number;
  runs: number;
  rows?: number;
  samples: number[];
  target?: string;
}

describe('Phase 3 S31 full-volume acceptance performance', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  const today = torontoToday();
  const results: Record<string, Result> = {};
  const facts: Record<string, unknown> = {};
  let programs: string[] = [];
  let dense = '';

  function record(label: string, samples: number[], rows?: number, target?: string): Result {
    const sorted = [...samples].sort((x, y) => x - y);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
    const r: Result = {
      p50: Math.round(at(0.5) ?? 0),
      p95: Math.round(at(0.95) ?? 0),
      max: Math.round(sorted[sorted.length - 1] ?? 0),
      runs: samples.length,
      rows,
      samples: samples.map((x) => Math.round(x)),
      target,
    };
    results[label] = r;
    process.stdout.write(`s31 ${label}: ${JSON.stringify(r)}\n`);
    return r;
  }

  async function timed(
    label: string,
    fn: () => Promise<number | undefined>,
    target?: string,
    runs = RUNS,
  ): Promise<Result> {
    const samples: number[] = [];
    let rows: number | undefined;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      rows = await fn();
      samples.push(performance.now() - start);
    }
    return record(label, samples, rows, target);
  }

  async function once<T>(label: string, fn: () => Promise<T>, target?: string): Promise<T> {
    const start = performance.now();
    const value = await fn();
    record(label, [performance.now() - start], undefined, target);
    return value;
  }

  const violations = () =>
    prisma.$queryRaw<unknown[]>`SELECT * FROM schedule_invariant_violations LIMIT 5`;

  async function publishWindow(programId: string, from: string, to: string) {
    const q = `programId=${programId}&from=${from}&to=${to}`;
    const t0 = performance.now();
    const preview = publicationPreviewSchema.parse(
      s.ok(await s.call(owner, 'get', `/schedules/publications/preview?${q}`), 200).body,
    );
    const previewMs = performance.now() - t0;
    // As an interactive publisher does: acknowledge exactly the warnings the preview lists
    // (e.g. POSITION_DIFFERENT for the seeded supply substitutes), with the reason the
    // eligibility-type warnings require. Blocking problems are never acknowledged.
    const codes = [
      ...new Set(['UNDELIVERABLE_RECIPIENTS', ...preview.warnings.map((w) => w.code)]),
    ];
    const body = {
      programId,
      from,
      to,
      acknowledgeWarnings: codes,
      ...(codes.some((c) => c !== 'UNDELIVERABLE_RECIPIENTS' && c !== 'SELF_PREPARED')
        ? {
            eligibilityAcknowledgementReason:
              'Synthetic S31: the coordinator reviewed the warnings',
          }
        : {}),
      previewToken: preview.previewToken,
    };
    const t1 = performance.now();
    const raw = await s.call(owner, 'post', '/schedules/publications', body, randomUUID());
    if (raw.status !== 201)
      process.stdout.write(`publish ${raw.status}: ${raw.text.slice(0, 2000)}\n`);
    const pub = publicationSchema.parse(s.ok(raw, 201).body);
    return { previewMs, publishMs: performance.now() - t1, items: pub.itemCount };
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('s31');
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
    const t0 = performance.now();
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at)
      SELECT gen_random_uuid(), 'S31 Program ' || lpad(n::text, 2, '0'), now() FROM generate_series(1, ${PROGRAMS}) n`;
    await prisma.$executeRaw`
      INSERT INTO positions (id, title, updated_at)
      SELECT gen_random_uuid(), 'S31 Position ' || n, now() FROM generate_series(1, 10) n`;
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      SELECT gen_random_uuid(), 'Given' || n, 'Family' || n, 'given' || n || '|family' || n,
             (CASE WHEN n % 20 = 0 THEN 'KNOWN_MINOR' ELSE 'KNOWN_ADULT' END)::age_category, now()
      FROM generate_series(1, ${PERSONS}) n`;
    await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'VOLUNTEER', ${start}::date, now() FROM persons p`;
    await prisma.$executeRaw`
      WITH e AS (SELECT id, person_id, row_number() OVER (ORDER BY id) AS n FROM engagements),
      pr AS (SELECT id, row_number() OVER (ORDER BY name) - 1 AS k FROM programs),
      po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions)
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      SELECT gen_random_uuid(), e.id, e.person_id, (SELECT id FROM po WHERE k = (e.n + s) % 10),
             (SELECT id FROM pr WHERE k = (e.n * 2 + s) % ${PROGRAMS}), ${start}::date, now()
      FROM e, generate_series(0, 1) s`;
    for (const table of [
      'shift_occurrences',
      'shift_occurrence_revisions',
      'coverage_requirements',
      'coverage_assignments',
      'notifications',
    ]) {
      await prisma.$executeRawUnsafe(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    }
    await prisma.$executeRawUnsafe('ALTER TABLE schedule_templates DISABLE TRIGGER USER');
    await prisma.$executeRawUnsafe('ALTER TABLE shift_occurrences DISABLE TRIGGER USER');
    try {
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
    // 2,000 overlap authorizations: each Person's two assignments overlap daily (09:00–12:00 in
    // two programs). 400 active standing authorizations make every pair publishable; 1,600
    // revoked temporary ones are history (S31 volume).
    await prisma.$executeRawUnsafe('ALTER TABLE overlap_authorizations DISABLE TRIGGER USER');
    try {
      await prisma.$executeRaw`
        WITH pairs AS (
          SELECT person_id, min(id::text)::uuid AS a, max(id::text)::uuid AS b FROM assignments GROUP BY person_id),
        x AS (
          SELECT pairs.*, (SELECT program_id FROM assignments WHERE id = pairs.a) AS pa,
                 (SELECT program_id FROM assignments WHERE id = pairs.b) AS pb FROM pairs)
        INSERT INTO overlap_authorizations (id, person_id, assignment_a_id, assignment_b_id,
          program_a_id, program_b_id, kind, valid_from, valid_to, compatibility_statement, reason,
          approver_scope, approved_by_id, status, revoked_by_id, revoked_at, revoke_reason)
        SELECT gen_random_uuid(), x.person_id, x.a, x.b, x.pa, x.pb,
               (CASE WHEN g = 0 THEN 'STANDING' ELSE 'TEMPORARY' END)::overlap_authorization_kind,
               CASE WHEN g = 0 THEN NULL ELSE ${addDays(today, -400)}::date + g * 30 END,
               CASE WHEN g = 0 THEN NULL ELSE ${addDays(today, -400)}::date + g * 30 + 20 END,
               'Synthetic compatible duties', 'Synthetic S31 authorization', 'ORGANIZATION',
               ${owner.user.id}::uuid,
               (CASE WHEN g = 0 THEN 'ACTIVE' ELSE 'REVOKED' END)::overlap_authorization_status,
               CASE WHEN g = 0 THEN NULL ELSE ${owner.user.id}::uuid END,
               CASE WHEN g = 0 THEN NULL ELSE now() END,
               CASE WHEN g = 0 THEN NULL ELSE 'Synthetic history' END
        FROM x, generate_series(0, 4) g`;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE overlap_authorizations ENABLE TRIGGER USER');
    }
    await prisma.$executeRawUnsafe('ANALYZE');
    facts.seedBaseMs = Math.round(performance.now() - t0);
    programs = (
      await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM programs ORDER BY name`
    ).map((r) => r.id);
    dense = programs[0] ?? '';
  }, 1_800_000);

  afterAll(async () => {
    const out = { today, facts, results };
    process.stdout.write(`s31 results: ${JSON.stringify(out)}\n`);
    if (process.env.S31_PERF_OUT)
      writeFileSync(process.env.S31_PERF_OUT, JSON.stringify(out, null, 2));
    await app?.close();
    await scratch?.drop();
  });

  it('holds the S31 base volumes with no invariant violation', async () => {
    const [c] = await prisma.$queryRaw<
      { p: number; a: number; t: number; h: number; o: number; oa: number }[]
    >`SELECT (SELECT count(*)::int FROM persons) AS p, (SELECT count(*)::int FROM assignments) AS a,
             (SELECT count(*)::int FROM schedule_templates) AS t,
             (SELECT count(*)::int FROM shift_occurrences WHERE local_date >= ${today}::date) AS h,
             (SELECT count(*)::int FROM shift_occurrences WHERE local_date < ${today}::date) AS o,
             (SELECT count(*)::int FROM overlap_authorizations) AS oa`;
    facts.base = c;
    expect(c).toMatchObject({ p: PERSONS, a: 800, t: TEMPLATES, oa: 2_000 });
    expect(c?.h).toBeGreaterThan(140_000);
    expect(c?.o).toBeGreaterThan(840_000);
    const t0 = performance.now();
    expect(await violations()).toEqual([]);
    facts.invariantViewFullScanMs = Math.round(performance.now() - t0);
  });

  it('publishes four weeks of every program through the G7 preview-token workflow', async () => {
    // 20 programs × ≈ 1,120 duties; every Person's two programs overlap, so the overlap gate
    // must find each standing authorization. Each publication notifies every recipient.
    // From tomorrow: today's 09:00 duties may already have started (STARTED_DUTY warning).
    const from = addDays(today, 1);
    const to = addDays(today, PUBLISHED_DAYS);
    const previews: number[] = [];
    const publishes: number[] = [];
    let items = 0;
    for (const p of programs) {
      const r = await publishWindow(p, from, to);
      previews.push(r.previewMs);
      publishes.push(r.publishMs);
      items += r.items;
    }
    record('G7 preview, program 4 weeks (≈ 1,120 pending), 20 programs', previews, undefined, '—');
    const pub = record(
      'G7 publish (token re-check under locks), program 4 weeks, 20 programs',
      publishes,
      undefined,
      '≤ 5 s per publication (program month ≈ 3,000)',
    );
    facts.published4WeeksItems = items;
    const [n] = await prisma.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM notifications`;
    facts.notificationsAfterPublish = n?.n;
    expect(items).toBeGreaterThan(20_000);
    expect(pub.max).toBeLessThan(5_000);
    expect(await violations()).toEqual([]);
  });

  it('serves calendar, Person and organization reads on the published S31 data', async () => {
    const p = programs[3] ?? '';
    const week = await timed(
      'program week calendar (published + working, one page of 500)',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/occurrences?programId=${p}&from=${addDays(today, 7)}&to=${addDays(today, 13)}&limit=500`,
          ),
          200,
        );
        return occurrenceListResponseSchema.parse(res.body).items.length;
      },
      '≤ 250 / 600 ms',
    );
    expect(week.p95).toBeLessThan(600);
    const person = (
      await prisma.$queryRaw<
        { id: string }[]
      >`SELECT person_id AS id FROM assignments WHERE program_id = ${p}::uuid ORDER BY id LIMIT 1`
    )[0]?.id;
    const four = await timed(
      'Person 4-week schedule (management read)',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/occurrences?personId=${person}&from=${today}&to=${addDays(today, 27)}&limit=500`,
          ),
          200,
        );
        return occurrenceListResponseSchema.parse(res.body).items.length;
      },
      '≤ 100 / 250 ms',
    );
    expect(four.p95).toBeLessThan(250);
    await timed('organization-wide week, first page of 500', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/occurrences?from=${addDays(today, 7)}&to=${addDays(today, 13)}&limit=500`,
        ),
        200,
      );
      return occurrenceListResponseSchema.parse(res.body).items.length;
    });
    // Pagination: walk the whole organization week (≈ 5,600 duties) with the cursor.
    await timed(
      'organization-wide week, all pages (cursor walk)',
      async () => {
        let cursor: string | null = null;
        let rows = 0;
        do {
          const q: string = `/schedules/occurrences?from=${addDays(today, 7)}&to=${addDays(today, 13)}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
          const body = occurrenceListResponseSchema.parse(
            s.ok(await s.call(owner, 'get', q), 200).body,
          );
          rows += body.items.length;
          cursor = body.nextCursor ?? null;
        } while (cursor);
        return rows;
      },
      undefined,
      5,
    );
  });

  it('serves dense overlap detection and authorization reads with 2,000 authorizations', async () => {
    const person = (
      await prisma.$queryRaw<
        { id: string }[]
      >`SELECT person_id AS id FROM overlap_authorizations GROUP BY person_id ORDER BY person_id LIMIT 1`
    )[0]?.id;
    await timed('overlaps, one Person, 93 days (WORKING)', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/overlaps?personId=${person}&from=${today}&to=${addDays(today, 92)}&limit=100`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    await timed('overlaps, organization week, page of 500 (PUBLISHED)', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/overlaps?from=${addDays(today, 7)}&to=${addDays(today, 13)}&view=PUBLISHED&limit=500`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    await timed('overlap authorizations of one Person (5 rows)', async () => {
      const res = s.ok(
        await s.call(owner, 'get', `/schedules/overlap-authorizations?personId=${person}`),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
  });

  it('seeds 10,000 coverage requests and 12,000 coverage assignments (one program-month dense)', async () => {
    // Supply substitutes: 20 for the dense program, 4 for each other program (new Persons with
    // no duties, so I5 holds). Requests are the first hour of 09:00–12:00 duties: up to 20 a day
    // in the dense program for 30 days, up to 3 a day elsewhere across the horizon. 2,000
    // requests are split between two substitutes (09:00–09:30 and 09:30–10:00).
    const t0 = performance.now();
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          WITH slots AS (
            SELECT p.id AS program_id, g AS k FROM programs p,
                   generate_series(1, CASE WHEN p.id = ${dense}::uuid THEN 20 ELSE 4 END) g),
          np AS (
            INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
            SELECT gen_random_uuid(), 'Supply' || row_number() OVER (), 'Cover', 'supply' || row_number() OVER () || '|cover',
                   'KNOWN_ADULT', now() FROM slots RETURNING id),
          numbered AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM np),
          sl AS (SELECT program_id, k, row_number() OVER (ORDER BY program_id, k) AS n FROM slots),
          pd AS (INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM np RETURNING person_id),
          ne AS (
            INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
            SELECT gen_random_uuid(), numbered.id, 'VOLUNTEER', ${addDays(today, -30)}::date, now() FROM numbered
            RETURNING id, person_id)
          INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, kind, start_date, updated_at)
          SELECT gen_random_uuid(), ne.id, ne.person_id, (SELECT id FROM positions ORDER BY id LIMIT 1),
                 sl.program_id, 'SUPPLY_POOL', ${addDays(today, -30)}::date, now()
          FROM ne JOIN numbered ON numbered.id = ne.person_id JOIN sl ON sl.n = numbered.n`;
        // Temporary working tables (utility statements take no bind parameters, so the values
        // are interpolated: they are this test's own dates and database ids).
        const d1 = addDays(today, 1);
        const dEnd = addDays(today, HORIZON_DAYS - 1);
        const dd1 = addDays(today, 60);
        const dd2 = addDays(today, 89);
        await tx.$executeRawUnsafe(`
          CREATE TEMP TABLE s31_subs ON COMMIT DROP AS
          SELECT id, person_id, program_id, row_number() OVER (PARTITION BY program_id ORDER BY id) AS k
          FROM assignments WHERE kind = 'SUPPLY_POOL'`);
        await tx.$executeRawUnsafe(`
          CREATE TEMP TABLE s31_req ON COMMIT DROP AS
          WITH d AS (
            SELECT o.id, o.program_id, o.assignment_id, o.person_id, o.start_at, o.local_date,
                   row_number() OVER (PARTITION BY o.program_id, o.local_date ORDER BY o.id) AS k
            FROM shift_occurrences o
            WHERE o.local_date BETWEEN DATE '${d1}' AND DATE '${dEnd}'
              AND o.local_start_time = TIME '09:00' AND o.status <> 'CANCELLED'),
          pick AS (
            SELECT * FROM d WHERE program_id = '${dense}'::uuid AND k <= 20
              AND local_date BETWEEN DATE '${dd1}' AND DATE '${dd2}'
            UNION ALL
            SELECT * FROM (SELECT * FROM d WHERE program_id <> '${dense}'::uuid AND k <= 3
                           ORDER BY local_date, program_id, k LIMIT 9400) x)
          SELECT gen_random_uuid() AS req_id, pick.*,
                 (pick.k = 1 AND pick.program_id <> '${dense}'::uuid
                  AND row_number() OVER (PARTITION BY (pick.k = 1 AND pick.program_id <> '${dense}'::uuid)
                                         ORDER BY pick.local_date, pick.program_id) <= 2000) AS split
          FROM pick`);
        await tx.$executeRaw`
          INSERT INTO coverage_requirements (id, occurrence_id, program_id, holder_assignment_id,
            holder_person_id, start_at, end_at, reason_category, release_state, updated_at)
          SELECT req_id, id, program_id, assignment_id, person_id, start_at, start_at + interval '1 hour',
                 'TRAINING', 'RELEASED', now() FROM s31_req`;
        await tx.$executeRaw`
          INSERT INTO coverage_requirement_revisions (requirement_id, revision, occurrence_id,
            start_at, end_at, reason_category, release_state, self_prepared, change_reason)
          SELECT req_id, 1, id, start_at, start_at + interval '1 hour', 'TRAINING', 'RELEASED', false, 'CREATED'
          FROM s31_req`;
        await tx.$executeRawUnsafe(`
          CREATE TEMP TABLE s31_cov ON COMMIT DROP AS
          SELECT gen_random_uuid() AS id, r.req_id, r.id AS occurrence_id, r.program_id,
                 r.person_id AS holder_person_id, sub.id AS sub_id, sub.person_id AS sub_person,
                 r.start_at AS s, CASE WHEN r.split THEN r.start_at + interval '30 minutes' ELSE r.start_at + interval '1 hour' END AS e
          FROM s31_req r JOIN s31_subs sub ON sub.program_id = r.program_id AND sub.k = r.k
          UNION ALL
          SELECT gen_random_uuid(), r.req_id, r.id, r.program_id, r.person_id, sub.id, sub.person_id,
                 r.start_at + interval '30 minutes', r.start_at + interval '1 hour'
          FROM s31_req r JOIN s31_subs sub ON sub.program_id = r.program_id AND sub.k = 4
          WHERE r.split`);
        await tx.$executeRaw`
          INSERT INTO coverage_assignments (id, requirement_id, occurrence_id, program_id,
            holder_person_id, substitute_assignment_id, substitute_person_id, start_at, end_at,
            pay_arrangement, status, updated_at)
          SELECT id, req_id, occurrence_id, program_id, holder_person_id, sub_id, sub_person, s, e,
                 'TO_BE_DETERMINED', 'DRAFT', now() FROM s31_cov`;
        await tx.$executeRaw`
          INSERT INTO coverage_assignment_revisions (coverage_id, revision, requirement_id,
            substitute_assignment_id, substitute_person_id, start_at, end_at, pay_arrangement,
            status, self_prepared, change_reason)
          SELECT id, 1, req_id, sub_id, sub_person, s, e, 'TO_BE_DETERMINED', 'DRAFT', false, 'CREATED'
          FROM s31_cov`;
      },
      { timeout: 600_000 },
    );
    await prisma.$executeRawUnsafe('ANALYZE');
    facts.seedCoverageMs = Math.round(performance.now() - t0);
    const [c] = await prisma.$queryRaw<{ q: number; c: number; d: number }[]>`
      SELECT (SELECT count(*)::int FROM coverage_requirements) AS q,
             (SELECT count(*)::int FROM coverage_assignments) AS c,
             (SELECT count(*)::int FROM coverage_requirements WHERE program_id = ${dense}::uuid) AS d`;
    facts.coverage = c;
    expect(c).toEqual({ q: 10_000, c: 12_000, d: 600 });
    expect(await violations()).toEqual([]);
  });

  it('serves the coverage board, candidates and a coverage publication at S31 coverage volume', async () => {
    const from = addDays(today, 60);
    const board = await timed(
      'coverage board, dense program, 2 weeks (280 requests)',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/coverage?programId=${dense}&from=${from}&to=${addDays(from, 13)}&limit=200`,
          ),
          200,
        );
        return coverageBoardResponseSchema.parse(res.body).items.length;
      },
      '≤ 300 / 700 ms',
    );
    expect(board.p95).toBeLessThan(700);
    await timed('coverage board, dense program-month, page of 200 (600 requests)', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/coverage?programId=${dense}&from=${from}&to=${addDays(from, 29)}&limit=200`,
        ),
        200,
      );
      return coverageBoardResponseSchema.parse(res.body).items.length;
    });
    const other = programs[5] ?? '';
    const ordinary = await timed(
      'coverage board, ordinary program, 2 weeks',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/schedules/coverage?programId=${other}&from=${addDays(today, 1)}&to=${addDays(today, 14)}&limit=200`,
          ),
          200,
        );
        return coverageBoardResponseSchema.parse(res.body).items.length;
      },
      '≤ 300 / 700 ms',
    );
    expect(ordinary.p95).toBeLessThan(700);
    const requirement = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM coverage_requirements WHERE program_id = ${dense}::uuid ORDER BY start_at, id LIMIT 1`
    )[0]?.id;
    await timed('coverage candidates, dense program request (page of 100)', async () => {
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
    // Publish the coverage pending in one ordinary program's published window (G7).
    const win = await publishWindow(other, addDays(today, 1), addDays(today, PUBLISHED_DAYS));
    record('G7 preview with coverage, ordinary program 4 weeks', [win.previewMs], win.items);
    record(
      'G7 publish with coverage, ordinary program 4 weeks',
      [win.publishMs],
      win.items,
      '≤ 5 s',
    );
    expect(win.publishMs).toBeLessThan(5_000);
    // And the dense program-month (600 requests, 600 duties to publish with them).
    const dw = await publishWindow(dense, from, addDays(from, 29));
    record('G7 preview, dense program-month with 600 requests', [dw.previewMs], dw.items);
    record('G7 publish, dense program-month with 600 requests', [dw.publishMs], dw.items, '≤ 5 s');
    expect(dw.publishMs).toBeLessThan(5_000);
    expect(await violations()).toEqual([]);
  });

  it('previews and resolves a workforce impact with published coverage at full volume', async () => {
    // A holder in the ordinary program whose published window has confirmed coverage; their
    // assignment holds ≈ 180 future duties (partly covered ones among them).
    const other = programs[5] ?? '';
    const holder = (
      await prisma.$queryRaw<{ id: string; version: number }[]>`
        SELECT a.id, a.version FROM coverage_assignments c
        JOIN coverage_requirements q ON q.id = c.requirement_id
        JOIN assignments a ON a.id = q.holder_assignment_id
        JOIN persons p ON p.id = a.person_id
        WHERE c.published_status = 'CONFIRMED' AND q.program_id = ${other}::uuid AND p.age_category = 'KNOWN_ADULT'
        GROUP BY a.id, a.version ORDER BY count(*) DESC, a.id LIMIT 1`
    )[0];
    expect(holder).toBeTruthy();
    const preview = await timed(
      'workforce impact preview, assignment END (≈ 180 future duties, published coverage)',
      async () => {
        const res = s.ok(
          await s.call(
            owner,
            'get',
            `/assignments/${holder?.id}/schedule-impact?change=END&date=${today}`,
          ),
          200,
        );
        return (res.body as { occurrences?: number }).occurrences;
      },
    );
    facts.impactDuties = preview.rows;
    const body = {
      version: holder?.version,
      endDate: today,
      endReasonCategory: 'COMPLETED',
      reason: 'Synthetic S31 end',
    };
    const refusal = s.problem(
      await s.call(owner, 'post', `/assignments/${holder?.id}/end`, body),
      409,
      'SCHEDULE_IMPACT',
    );
    facts.impactRefusal = refusal.scheduleImpact;
    const res = await once(
      'workforce impact resolution (END, attribute covered parts, cancel the rest; one transaction)',
      () =>
        s.call(
          owner,
          'post',
          `/assignments/${holder?.id}/end`,
          {
            ...body,
            scheduleResolution: {
              acknowledgeWarnings: [UNDELIVERABLE],
              impactToken: refusal.scheduleImpact?.impactToken,
              uncovered: { action: 'CANCEL' },
              partlyCovered: {
                covered: 'ATTRIBUTE_TO_SUBSTITUTE',
                uncovered: { action: 'CANCEL' },
              },
              fullyCovered: { action: 'ATTRIBUTE_TO_SUBSTITUTE' },
            },
          },
          randomUUID(),
        ),
      '≤ 5 s',
    );
    if (res.status !== 200)
      process.stdout.write(`impact ${res.status}: ${res.text.slice(0, 2000)}\n`);
    s.ok(res, 200);
    const [succ] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM shift_occurrences WHERE origin = 'SUCCESSION'`;
    facts.impactSuccessors = succ?.n;
    expect(succ?.n).toBeGreaterThan(0);
    expect(
      results[
        'workforce impact resolution (END, attribute covered parts, cancel the rest; one transaction)'
      ]?.max,
    ).toBeLessThan(5_000);
    expect(await violations()).toEqual([]);
  });

  it('saves a 93-day × 6-series timetable on the S31 database', async () => {
    const t = timetableClient(app);
    const program = await t.program(owner, `S31 Masjid ${t.letters()}`);
    const position = await t.position(owner, `S31 Imam ${t.letters()}`);
    const holders: string[] = [];
    for (let i = 0; i < 7; i++) {
      const person = await t.imamPerson(owner);
      const e = await t.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
      holders.push(
        (
          await t.assignment(owner, e.id, {
            positionId: position,
            programId: program,
            startDate: '2026-01-01',
          })
        ).id,
      );
    }
    const series = [
      ['salah:fajr', '05:30', '06:00'],
      ['salah:dhuhr', '13:15', '13:45'],
      ['salah:asr', '15:30', '16:00'],
      ['salah:maghrib', '17:00', '17:20'],
      ['salah:isha', '19:30', '20:00'],
      ['salah:taraweeh', '20:15', '22:00'],
    ] as const;
    const from = addDays(today, 1);
    const to = addDays(today, 93);
    const cells = (dhuhr?: string) =>
      Array.from({ length: 93 }, (_, n) => addDays(from, n)).flatMap((localDate) =>
        series.map(([seriesKey, localStartTime, localEndTime], i) => ({
          localDate,
          seriesKey,
          localStartTime,
          localEndTime,
          holders: [{ assignmentId: i === 1 && dhuhr ? dhuhr : (holders[i] as string) }],
        })),
      );
    const first = await once('timetable save, 558 cells (93 days × 6)', () =>
      t.save(owner, { programId: program, from, to, cells: cells() }),
    );
    expect(first.summary).toMatchObject({ slotsCreated: 558, holdersAdded: 558 });
    const again = await once('timetable resubmit, 558 cells (no writes)', () =>
      t.save(owner, { programId: program, from, to, cells: cells() }),
    );
    expect(again.summary.unchanged).toBe(558);
    const moved = await once('timetable reassign 93 Dhuhr holders', () =>
      t.save(owner, { programId: program, from, to, cells: cells(holders[6]) }),
    );
    expect(moved.summary).toMatchObject({ holdersReassigned: 93 });
    await timed('timetable read, 93-day grid', async () => {
      const grid = await t.read(owner, `programId=${program}&from=${from}&to=${to}`);
      return grid.slots.length;
    });
    expect(await violations()).toEqual([]);
  });

  it('serves employee self-service, expected work and notifications at S31 volume', async () => {
    // The busiest notification recipient, with 2,000 more historical notices.
    const reader = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT recipient_person_id AS id FROM notifications n JOIN persons p ON p.id = n.recipient_person_id
        WHERE p.age_category = 'KNOWN_ADULT'
        GROUP BY recipient_person_id ORDER BY count(*) DESC, recipient_person_id LIMIT 1`
    )[0]?.id as string;
    await prisma.$executeRawUnsafe('ALTER TABLE notifications DISABLE TRIGGER USER');
    try {
      await prisma.$executeRaw`
        INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type,
          subject_id, occurrence_id, local_date, publication_id, created_at, read_at)
        SELECT gen_random_uuid(), n.recipient_person_id, n.delivery_state, 'DUTY_PUBLISHED',
               'OCCURRENCE', h.id, h.id, h.local_date, n.publication_id,
               n.created_at - (h.k || ' hours')::interval, n.created_at
        FROM (SELECT * FROM notifications WHERE recipient_person_id = ${reader}::uuid LIMIT 1) n,
             (SELECT id, local_date, row_number() OVER (ORDER BY local_date DESC) AS k
              FROM shift_occurrences
              WHERE person_id = ${reader}::uuid AND local_date < ${today}::date
              ORDER BY local_date DESC LIMIT 2000) h`;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE notifications ENABLE TRIGGER USER');
    }
    const [hist] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications WHERE recipient_person_id = ${reader}::uuid`;
    facts.readerNotifications = hist?.n;
    const user = await createTestUser(app, { displayName: 'Synthetic S31 Employee' });
    await grantRole(app, user.id, 'EMPLOYEE');
    await prisma.$executeRaw`UPDATE users SET person_id = ${reader}::uuid, version = version + 1 WHERE id = ${user.id}::uuid`;
    const employee = { user, session: await signIn(app, user) };
    const mine = await timed(
      '/me/schedule, 4 weeks (two programs, published)',
      async () => {
        const res = s.ok(
          await s.call(employee, 'get', `/me/schedule?from=${today}&to=${addDays(today, 27)}`),
          200,
        );
        return (res.body as { items: unknown[] }).items.length;
      },
      '≤ 100 / 250 ms',
    );
    expect(mine.p95).toBeLessThan(250);
    await timed(`/me/notifications, first page of 50 (history ${hist?.n})`, async () => {
      const res = s.ok(await s.call(employee, 'get', '/me/notifications?limit=50'), 200);
      return (res.body as { items: unknown[] }).items.length;
    });
    await timed('/me/notifications, 4th page of 50 (cursor)', async () => {
      let cursor: string | null = null;
      let rows = 0;
      for (let i = 0; i < 4; i++) {
        const q: string = `/me/notifications?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const body = s.ok(await s.call(employee, 'get', q), 200).body as {
          items: unknown[];
          nextCursor: string | null;
        };
        rows = body.items.length;
        cursor = body.nextCursor;
      }
      return rows;
    });
    await once(`/me/notifications/read-all (${hist?.n} notices)`, async () =>
      s.ok(await s.call(employee, 'post', '/me/notifications/read-all', {}), 200),
    );
    // Expected work (Phase 4 contract): a holder with published coverage, and a substitute.
    const cov = (
      await prisma.$queryRaw<{ h: string; sub: string; d: Date }[]>`
        SELECT c.holder_person_id AS h, c.substitute_person_id AS sub, o.local_date AS d
        FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
        WHERE c.published_status = 'CONFIRMED' ORDER BY c.id LIMIT 1`
    )[0];
    const day = cov?.d.toISOString().slice(0, 10) as string;
    const seg = await timed(
      'expected segments, one Person, one day (internal service)',
      async () => (await forPerson(prisma, cov?.h as string, day, day)).length,
      '≤ 30 / 80 ms',
    );
    expect(seg.p95).toBeLessThan(80);
    await timed('expected segments endpoint, substitute, 31 days', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/expected-segments?personId=${cov?.sub}&from=${addDays(today, 50)}&to=${addDays(today, 80)}`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    await timed('expected segments endpoint, holder, 28 days', async () => {
      const res = s.ok(
        await s.call(
          owner,
          'get',
          `/schedules/expected-segments?personId=${cov?.h}&from=${today}&to=${addDays(today, 27)}`,
        ),
        200,
      );
      return (res.body as { items: unknown[] }).items.length;
    });
    expect(await violations()).toEqual([]);
  });

  it('records database size and the invariant view on the final S31 state', async () => {
    const size = await prisma.$queryRaw<{ name: string; bytes: bigint }[]>`
      SELECT relname AS name, pg_total_relation_size(c.oid) AS bytes FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 12`;
    const [db] = await prisma.$queryRaw<
      { bytes: bigint }[]
    >`SELECT pg_database_size(current_database()) AS bytes`;
    facts.databaseBytes = Number(db?.bytes ?? 0);
    facts.largestTables = size.map((r) => ({
      name: r.name,
      mb: Math.round(Number(r.bytes) / 1_048_576),
    }));
    const counts = await prisma.$queryRaw<Record<string, number>[]>`
      SELECT (SELECT count(*)::int FROM shift_occurrences) AS occurrences,
             (SELECT count(*)::int FROM shift_occurrence_revisions) AS revisions,
             (SELECT count(*)::int FROM schedule_publications) AS publications,
             (SELECT count(*)::int FROM schedule_publication_items) AS publication_items,
             (SELECT count(*)::int FROM notifications) AS notifications,
             (SELECT count(*)::int FROM coverage_requirements) AS requirements,
             (SELECT count(*)::int FROM coverage_assignments) AS coverage,
             (SELECT count(*)::int FROM overlap_authorizations) AS authorizations,
             (SELECT count(*)::int FROM audit_events) AS audit_events`;
    facts.finalCounts = counts[0];
    const t0 = performance.now();
    expect(await violations()).toEqual([]);
    facts.invariantViewFinalMs = Math.round(performance.now() - t0);
    // The weekly operator check (F8 item 3) completes at S31 volume (security review M1).
    let out = '';
    const sink = { write: (c: string) => (out += c), isTTY: false };
    const code = await once('iok-cli schedule-invariants-check (full S31 database)', () =>
      runCli(['schedule-invariants-check'], {
        env: { ...scratch.env, NODE_ENV: 'test', LOG_LEVEL: 'error' },
        stdout: sink,
        stderr: { write: () => true, isTTY: false },
      }),
    );
    expect(code).toBe(EXIT.ok);
    expect(JSON.parse(out)).toMatchObject({ violations: 0 });
  });
});
