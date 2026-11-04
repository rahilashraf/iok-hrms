import type { INestApplication } from '@nestjs/common';
import { assignmentListResponseSchema, personListResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

const PEOPLE = 5_000;
const PROGRAMS = 10;

/**
 * Work data at the design's scale (ARCHITECTURE §6: ~5,000 Persons, ~15,000 assignments across
 * ~10 programs), in a scratch database: historical, current and future records, several
 * engagements per Person, protected Persons. Checks bounded paging, SQL filtering before
 * counting, one directory row per Person, and the query plans. Smoke limits, not benchmarks.
 */
describe('engagement and assignment performance (PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let programId: string;
  const today = torontoToday();

  beforeAll(async () => {
    scratch = await createScratchDatabase('workperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER']);
    admin = await actorWith(app, ['ADMIN']);
    const past = addDays(today, -400);
    const old = addDays(today, -800);
    const future = addDays(today, 60);
    await prisma.$executeRaw`
      INSERT INTO programs (id, name, updated_at)
      SELECT gen_random_uuid(), 'Perf Program ' || n, now() FROM generate_series(1, ${PROGRAMS}) n`;
    await prisma.$executeRaw`
      INSERT INTO positions (id, title, updated_at)
      SELECT gen_random_uuid(), 'Perf Position ' || n, now() FROM generate_series(1, 20) n`;
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      SELECT gen_random_uuid(), 'Given' || n, 'Family' || (n % 997), 'given' || n || '|family' || (n % 997),
             (CASE WHEN n % 10 = 0 THEN 'KNOWN_MINOR' WHEN n % 10 = 1 THEN 'UNKNOWN' ELSE 'KNOWN_ADULT' END)::age_category,
             now()
      FROM generate_series(1, ${PEOPLE}) n`;
    await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons`;
    // One paid engagement each; a volunteer engagement for every third Person.
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'EMPLOYMENT', (SELECT id FROM legal_employers LIMIT 1), ${old}::date, now()
      FROM persons p`;
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'VOLUNTEER', ${past}::date, now()
      FROM persons p WHERE right(p.legal_given_names, 1) IN ('0', '3', '6')`;
    // Three assignments per paid engagement: ended (history), current, upcoming.
    await prisma.$executeRaw`
      WITH e AS (
        SELECT e.id, e.person_id, row_number() OVER (ORDER BY e.id) AS n
        FROM engagements e WHERE e.kind = 'EMPLOYMENT'),
      pr AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM programs),
      po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions)
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, end_date, updated_at)
      SELECT gen_random_uuid(), e.id, e.person_id,
             (SELECT id FROM po WHERE k = (e.n + s) % 20),
             (SELECT id FROM pr WHERE k = (e.n + s) % ${PROGRAMS}),
             CASE s WHEN 0 THEN ${old}::date WHEN 1 THEN ${past}::date ELSE ${future}::date END,
             CASE s WHEN 0 THEN ${past}::date - 1 ELSE NULL END,
             now()
      FROM e, generate_series(0, 2) s`;
    await prisma.$executeRaw`ANALYZE`;
    programId = (await prisma.program.findFirstOrThrow({ orderBy: { id: 'asc' } })).id;
  }, 240_000);

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
  });

  const get = (actor: Actor, path: string) =>
    request(httpServer(app)).get(`/api/v1${path}`).set('cookie', actor.session.cookie);

  async function timed(actor: Actor, path: string) {
    const start = performance.now();
    const res = await get(actor, path);
    const ms = performance.now() - start;
    expect(res.status).toBe(200);
    return { body: res.body as unknown, ms };
  }

  it('lists assignments and the directory within bounds, filtering before counting', async () => {
    expect(await prisma.assignment.count()).toBe(PEOPLE * 3);
    const current = await timed(admin, `/assignments?programId=${programId}&pageSize=100`);
    const currentBody = assignmentListResponseSchema.parse(current.body);
    expect(currentBody.items.length).toBeLessThanOrEqual(100);
    // Admin sees adults only: the total excludes minors and unknown-age Persons.
    const all = assignmentListResponseSchema.parse(
      (await timed(owner, `/assignments?programId=${programId}&pageSize=1`)).body,
    );
    expect(currentBody.total).toBeLessThan(all.total);
    const upcoming = await timed(admin, '/assignments?phase=upcoming&sort=person&pageSize=100');
    const ended = await timed(admin, '/assignments?phase=ended&sort=program&page=10&pageSize=100');
    const directory = await timed(admin, `/people?programId=${programId}&pageSize=100`);
    const dir = personListResponseSchema.parse(directory.body);
    const ids = dir.items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length); // one row per Person
    expect(dir.items.every((i) => i.assignments.length <= 20)).toBe(true);
    const kinds = await timed(admin, '/people?engagementKind=VOLUNTEER&pageSize=100');
    const timings = [current, upcoming, ended, directory, kinds].map((r) => Math.round(r.ms));
    for (const ms of timings) expect(ms).toBeLessThan(2_000);
    process.stdout.write(`work lists (${PEOPLE * 3} assignments): ${timings.join('ms, ')}ms\n`);
  });

  it('uses the work indexes (EXPLAIN)', async () => {
    const plan = async (sql: string) =>
      (await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${sql}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const byProgram = await plan(`
      SELECT a.id FROM assignments a
      WHERE a.program_id = '${programId}' AND a.status = 'ACTIVE'
        AND (a.end_date IS NULL OR a.end_date >= '${today}'::date)`);
    process.stdout.write(`assignments by program:\n${byProgram}\n`);
    expect(byProgram).toMatch(/assignments_program_idx/);
    const byPerson = await plan(`
      SELECT a.id FROM assignments a WHERE a.person_id = '00000000-0000-7000-8000-000000000000'
        AND a.status = 'ACTIVE'`);
    expect(byPerson).toMatch(/assignments_person_idx/);
    const engagements = await plan(`
      SELECT e.id FROM engagements e WHERE e.person_id = '00000000-0000-7000-8000-000000000000'
        AND e.status = 'ACTIVE'`);
    expect(engagements).toMatch(/engagements_person_idx/);
    const byEngagement = await plan(`
      SELECT a.id FROM assignments a WHERE a.engagement_id = '00000000-0000-7000-8000-000000000000'`);
    expect(byEngagement).toMatch(/assignments_engagement_idx/);
  });
});
