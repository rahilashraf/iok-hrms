import type { INestApplication } from '@nestjs/common';
import { assignmentListResponseSchema, personListResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PeopleService } from '../src/workforce/people.service.js';
import { assignmentVisibleSql, personVisibleSql } from '../src/workforce/scope-coverage.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { customRole } from './support/scoped-world.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

const PEOPLE = 5_000;
const PROGRAMS = 10;

/**
 * Scoped reads at the approved workload (DATA-MODEL §6: ~5,000 Persons, ~15,000 assignments
 * across ~10 programs, ~3,000 supervision rows; minors and unknown-age Persons included), in a
 * scratch database. Compares PROGRAM and ASSIGNED_PEOPLE list timings with the organization-wide
 * baseline, checks bounded pages and SQL-side filtering, and records the query plans. Smoke
 * limits, not benchmarks.
 */
describe('scoped authorization performance (PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let manager: Actor;
  let supervisor: Actor;
  let programId: string;
  let anchor: string;
  const today = torontoToday();

  beforeAll(async () => {
    scratch = await createScratchDatabase('scopedperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER']);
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
    await prisma.$executeRaw`
      INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at)
      SELECT gen_random_uuid(), p.id, 'EMPLOYMENT', (SELECT id FROM legal_employers LIMIT 1), ${old}::date, now()
      FROM persons p`;
    // Three assignments each: ended (history), current, upcoming, across programs.
    await prisma.$executeRaw`
      WITH e AS (SELECT e.id, e.person_id, row_number() OVER (ORDER BY e.id) AS n FROM engagements e),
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
    // ~3,000 supervision rows by 100 adult supervisors whose own assignments are not targets.
    await prisma.$executeRaw`
      WITH sup AS (
        SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM persons
        WHERE age_category = 'KNOWN_ADULT' ORDER BY id LIMIT 100),
      target AS (
        SELECT a.id, row_number() OVER (ORDER BY a.id) AS n FROM assignments a
        WHERE a.person_id NOT IN (SELECT id FROM sup) AND a.end_date IS NULL)
      INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
      SELECT gen_random_uuid(), sup.id, target.id, 'SECONDARY',
             (SELECT start_date FROM assignments WHERE id = target.id)
      FROM target JOIN sup ON sup.k = target.n % 100
      WHERE target.n <= 3000`;
    await prisma.$executeRaw`ANALYZE`;
    programId = (await prisma.program.findFirstOrThrow({ orderBy: { id: 'asc' } })).id;
    anchor = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT supervisor_person_id AS id FROM supervision_relationships
        GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`
    )[0]!.id;
    const pm = await customRole(
      app,
      'Perf program manager',
      ['workforce.read', 'assignments.manage'],
      ['PROGRAM'],
    );
    const sv = await customRole(app, 'Perf supervisor', ['workforce.read'], ['ASSIGNED_PEOPLE']);
    // A realistic grant volume: 2,000 accounts with PROGRAM grants across the programs.
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      SELECT gen_random_uuid(), 'perf-grantee-' || n || '@example.test', 'Perf Grantee ' || n,
             'ACTIVE', 'NONE', now()
      FROM generate_series(1, 2000) n`;
    await prisma.$executeRaw`
      WITH u AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM users WHERE email LIKE 'perf-grantee-%'),
      pr AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM programs)
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from, granted_at)
      SELECT gen_random_uuid(), u.id, ${pm}::uuid, 'PROGRAM',
             (SELECT id FROM pr WHERE k = u.n % ${PROGRAMS}), now(), now()
      FROM u`;
    await prisma.$executeRaw`ANALYZE user_role_grants`;
    const m = await createTestUser(app, { displayName: 'Perf Program Manager' });
    await grantRole(app, m.id, { id: pm }, 'PROGRAM', { scopeId: programId });
    manager = { user: m, session: await signIn(app, m) };
    const s = await createTestUser(app, { displayName: 'Perf Supervisor' });
    await prisma.user.update({ where: { id: s.id }, data: { personId: anchor } });
    await grantRole(app, s.id, { id: sv }, 'ASSIGNED_PEOPLE', { scopeId: anchor });
    supervisor = { user: s, session: await signIn(app, s) };
  }, 300_000);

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

  it('scoped lists stay bounded and comparable to the organization-wide baseline', async () => {
    const orgDir = await timed(owner, '/people?pageSize=100');
    const orgAssignments = await timed(owner, `/assignments?pageSize=100&programId=${programId}`);
    const pmDir = await timed(manager, '/people?pageSize=100');
    const pmAssignments = await timed(manager, '/assignments?pageSize=100');
    const svDir = await timed(supervisor, '/people?pageSize=100');
    const svAssignments = await timed(supervisor, '/assignments?pageSize=100');
    const pm = personListResponseSchema.parse(pmDir.body);
    const pa = assignmentListResponseSchema.parse(pmAssignments.body);
    const sd = personListResponseSchema.parse(svDir.body);
    expect(pm.items.length).toBeLessThanOrEqual(100);
    expect(pa.items.every((a) => a.program.id === programId)).toBe(true);
    // Filtering happens before counting: the totals are the scoped totals.
    expect(pm.total).toBeLessThan(personListResponseSchema.parse(orgDir.body).total);
    expect(sd.total).toBeGreaterThan(0);
    expect(sd.total).toBeLessThan(100);
    const timings = {
      orgDirectory: Math.round(orgDir.ms),
      orgAssignments: Math.round(orgAssignments.ms),
      programDirectory: Math.round(pmDir.ms),
      programAssignments: Math.round(pmAssignments.ms),
      supervisorDirectory: Math.round(svDir.ms),
      supervisorAssignments: Math.round(svAssignments.ms),
    };
    for (const ms of Object.values(timings)) expect(ms).toBeLessThan(2_000);
    process.stdout.write(`scoped reads (${PEOPLE * 3} assignments): ${JSON.stringify(timings)}\n`);
  });

  it('uses the program, person, supervisor and grant-scope indexes (EXPLAIN)', async () => {
    const people = app.get(PeopleService);
    const plan = async (sql: Prisma.Sql) =>
      (await prisma.$queryRaw<{ 'QUERY PLAN': string }[]>(Prisma.sql`EXPLAIN ${sql}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const program = { org: false, programs: [programId], anchor: null };
    const supervised = { org: false, programs: [], anchor };
    const none = { org: false, programs: [], anchor: null };
    const programPeople = await plan(Prisma.sql`
      SELECT p.id FROM persons p WHERE p.status = 'ACTIVE'
        AND ${personVisibleSql(program, none, Prisma.raw('p.id'), today)} LIMIT 100`);
    const programAssignments = await plan(Prisma.sql`
      SELECT a.id FROM assignments a WHERE ${assignmentVisibleSql(program, none, 'a', today)} LIMIT 100`);
    const supervisorPeople = await plan(Prisma.sql`
      SELECT p.id FROM persons p WHERE ${personVisibleSql(supervised, none, Prisma.raw('p.id'), today)} LIMIT 100`);
    const grantScope = await plan(Prisma.sql`
      SELECT 1 FROM user_role_grants WHERE scope_type = 'PROGRAM' AND scope_id = ${programId}::uuid AND revoked_at IS NULL`);
    process.stdout.write(
      `program people:\n${programPeople}\nprogram assignments:\n${programAssignments}\nsupervisor people:\n${supervisorPeople}\ngrant scope:\n${grantScope}\n`,
    );
    expect(programPeople).toMatch(/assignments_person_idx|assignments_program_idx/);
    expect(programAssignments).toMatch(/assignments_program_idx/);
    expect(supervisorPeople).toMatch(/supervision_supervisor_idx/);
    expect(grantScope).toMatch(/user_role_grants_scope_active_idx/);
    expect(people).toBeDefined();
  });
});
