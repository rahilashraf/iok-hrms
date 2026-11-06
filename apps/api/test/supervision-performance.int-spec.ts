import type { INestApplication } from '@nestjs/common';
import {
  assignmentListResponseSchema,
  personListResponseSchema,
  personSupervisionResponseSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

const PEOPLE = 5_000;
const PROGRAMS = 10;
const SUPERVISION = 3_000;

/**
 * Supervision at the design's scale (DATA-MODEL §6: ~5,000 Persons, ~15,000 assignments across
 * ~10 programs, ~3,000 supervision rows), in a scratch database. Checks that the assignment
 * list with `primarySupervisor`, `supervisedByMe` and the per-Person supervision view stay
 * bounded, and that the supervision indexes are used. Smoke limits, not benchmarks.
 */
describe('supervision performance (PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let linked: Actor;
  let busySupervisor: string;
  let programId: string;
  const today = torontoToday();

  beforeAll(async () => {
    scratch = await createScratchDatabase('supperf');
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
    linked = await actorWith(app, ['ADMIN'], 'Synthetic Busy Supervisor');
    const past = addDays(today, -400);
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
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'EMPLOYMENT', (SELECT id FROM legal_employers LIMIT 1), ${past}::date, now()
      FROM persons p`;
    await prisma.$executeRaw`
      WITH e AS (SELECT e.id, e.person_id, row_number() OVER (ORDER BY e.id) AS n FROM engagements e),
      pr AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM programs),
      po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions)
      INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, updated_at)
      SELECT gen_random_uuid(), e.id, e.person_id,
             (SELECT id FROM po WHERE k = (e.n + s) % 20),
             (SELECT id FROM pr WHERE k = (e.n + s) % ${PROGRAMS}),
             ${past}::date, now()
      FROM e, generate_series(0, 2) s`;
    // ~3,000 rows: assignment supervision by a pool of 100 adult supervisors whose own
    // assignments are never supervised here (so no same-program mutual pair can arise, P41),
    // plus general supervision of 500 Persons by one supervisor.
    await prisma.$executeRaw`
      WITH sup AS (
        SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM persons
        WHERE age_category = 'KNOWN_ADULT' ORDER BY id LIMIT 100),
      target AS (
        SELECT a.id, a.person_id, row_number() OVER (ORDER BY a.id) AS n FROM assignments a
        WHERE a.person_id NOT IN (SELECT id FROM sup))
      INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
      SELECT gen_random_uuid(), sup.id, target.id, 'PRIMARY', ${past}::date
      FROM target JOIN sup ON sup.k = target.n % 100
      WHERE target.n <= ${SUPERVISION - 500} AND sup.id <> target.person_id`;
    await prisma.$executeRaw`
      WITH sup AS (
        SELECT id FROM persons WHERE age_category = 'KNOWN_ADULT' ORDER BY id DESC LIMIT 1),
      target AS (
        SELECT p.id FROM persons p, sup WHERE p.id <> sup.id ORDER BY p.id LIMIT 500)
      INSERT INTO supervision_relationships (id, supervisor_person_id, supervisee_person_id, kind, start_date)
      SELECT gen_random_uuid(), sup.id, target.id, 'SECONDARY', ${past}::date FROM sup, target`;
    await prisma.$executeRaw`ANALYZE`;
    busySupervisor = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT supervisor_person_id AS id FROM supervision_relationships
        GROUP BY supervisor_person_id ORDER BY count(*) DESC LIMIT 1`
    )[0]!.id;
    await prisma.user.update({ where: { id: linked.user.id }, data: { personId: busySupervisor } });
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

  it('lists with primary supervisors, supervisedByMe and the supervision view within bounds', async () => {
    expect(await prisma.supervisionRelationship.count()).toBeGreaterThanOrEqual(SUPERVISION - 50);
    const list = await timed(admin, `/assignments?programId=${programId}&pageSize=100`);
    const body = assignmentListResponseSchema.parse(list.body);
    expect(body.items.some((i) => i.primarySupervisor)).toBe(true);
    const mine = await timed(linked, '/assignments?supervisedByMe=true&pageSize=100');
    expect(assignmentListResponseSchema.parse(mine.body).total).toBeGreaterThan(0);
    const people = await timed(linked, '/people?supervisedByMe=true&pageSize=100');
    expect(personListResponseSchema.parse(people.body).total).toBeGreaterThan(0);
    const view = await timed(owner, `/people/${busySupervisor}/supervision`);
    expect(personSupervisionResponseSchema.parse(view.body).asSupervisor.length).toBeGreaterThan(
      10,
    );
    const timings = [list, mine, people, view].map((r) => Math.round(r.ms));
    for (const ms of timings) expect(ms).toBeLessThan(2_000);
    process.stdout.write(`supervision reads (${SUPERVISION} rows): ${timings.join('ms, ')}ms\n`);
  });

  it('uses the supervision indexes (EXPLAIN)', async () => {
    const plan = async (sql: string) =>
      (await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${sql}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const bySupervisor = await plan(`
      SELECT r.id FROM supervision_relationships r
      WHERE r.supervisor_person_id = '${busySupervisor}' AND r.status = 'ACTIVE'
        AND (r.end_date IS NULL OR r.end_date >= '${today}'::date)`);
    process.stdout.write(`supervision by supervisor:\n${bySupervisor}\n`);
    expect(bySupervisor).toMatch(/supervision_supervisor_idx/);
    const byAssignment = await plan(`
      SELECT r.id FROM supervision_relationships r
      WHERE r.assignment_id = '00000000-0000-7000-8000-000000000000' AND r.status = 'ACTIVE'`);
    expect(byAssignment).toMatch(/supervision_assignment_idx/);
    const bySupervisee = await plan(`
      SELECT r.id FROM supervision_relationships r
      WHERE r.supervisee_person_id = '00000000-0000-7000-8000-000000000000' AND r.status = 'ACTIVE'`);
    expect(bySupervisee).toMatch(/supervision_supervisee_idx/);
  });
});
