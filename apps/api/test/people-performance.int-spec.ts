import type { INestApplication } from '@nestjs/common';
import { personListResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const PEOPLE = 5_000;

/**
 * Directory performance with a representative synthetic population (ARCHITECTURE §6: about
 * 5,000 Persons), in a scratch database. Checks that paging is bounded, that totals and pages
 * are computed in SQL (one page query + one count, no per-row round trips), and records the
 * query plans for review. Thresholds are generous smoke limits, not benchmarks.
 */
describe('people directory performance (PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;

  beforeAll(async () => {
    scratch = await createScratchDatabase('peopleperf');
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
    // Synthetic population: 80% adults, 10% minors, 10% unknown; half have a work email.
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      SELECT gen_random_uuid(), 'Given' || n, 'Family' || (n % 997),
             'given' || n || '|family' || (n % 997),
             (CASE WHEN n % 10 = 0 THEN 'KNOWN_MINOR' WHEN n % 10 = 1 THEN 'UNKNOWN' ELSE 'KNOWN_ADULT' END)::age_category,
             now()
      FROM generate_series(1, ${PEOPLE}) AS n`;
    await prisma.$executeRaw`
      INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons`;
    await prisma.$executeRaw`
      INSERT INTO person_contact_points (id, person_id, kind, purpose, value, is_primary, updated_at)
      SELECT gen_random_uuid(), id, 'EMAIL', 'WORK',
             lower(legal_given_names) || '@example.test', true, now()
      FROM persons WHERE right(legal_given_names, 1) IN ('0', '2', '4', '6', '8')`;
    await prisma.$executeRaw`
      INSERT INTO workforce_revisions (id, entity_type, entity_id, person_id, revision, change_kind,
                                       snapshot, subject_age_protected)
      SELECT gen_random_uuid(), 'person', id, id, 1, 'created', '{}', age_category <> 'KNOWN_ADULT'
      FROM persons`;
    await prisma.$executeRaw`ANALYZE`;
  }, 180_000);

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
    return { body: personListResponseSchema.parse(res.body), ms };
  }

  it('pages, counts and searches the directory within bounds, filtering age protection in SQL', async () => {
    const all = await timed(owner, '/people?pageSize=100');
    expect(all.body.total).toBe(PEOPLE);
    expect(all.body.items).toHaveLength(100);
    // 4,000 visible adults: page 40 is the last full page, page 41 is empty.
    const adults = await timed(admin, '/people?pageSize=100&page=40');
    expect(adults.body.total).toBe(PEOPLE * 0.8);
    expect(adults.body.items).toHaveLength(100);
    expect((await timed(admin, '/people?pageSize=100&page=41')).body.items).toHaveLength(0);
    const last = await timed(admin, '/people?pageSize=100&page=39&sort=createdAt&order=desc');
    expect(last.body.items.length).toBeGreaterThan(0);
    const search = await timed(admin, '/people?q=given12');
    expect(search.body.items.every((i) => i.displayName.toLowerCase().includes('given12'))).toBe(
      true,
    );
    const email = await timed(admin, '/people?q=given1234%40example.test');
    expect(email.body.total).toBe(1);
    // A page size above 100 is refused, so a page is always bounded.
    expect((await get(admin, '/people?pageSize=101')).status).toBe(400);
    for (const { ms } of [all, adults, last, search, email]) expect(ms).toBeLessThan(1_500);
    process.stdout.write(
      `people directory (${PEOPLE} persons): ${[all, adults, last, search, email]
        .map((r) => `${Math.round(r.ms)}ms`)
        .join(', ')}\n`,
    );
  });

  it('uses the indexes for the sort, the primary work email and history (EXPLAIN)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const plan = async (sql: string) =>
      (await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${sql}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const directory = await plan(`
      SELECT p.id, (SELECT c.value FROM person_contact_points c
                    WHERE c.person_id = p.id AND c.kind = 'EMAIL' AND c.purpose = 'WORK' AND c.status = 'ACTIVE'
                    ORDER BY c.is_primary DESC, c.created_at, c.id LIMIT 1)
      FROM persons p LEFT JOIN person_protected_details d ON d.person_id = p.id
      WHERE NOT person_age_protected(p.age_category, d.date_of_birth, '${today}'::date)
        AND p.status = 'ACTIVE'
      ORDER BY lower(person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name)) ASC, p.id ASC
      LIMIT 25 OFFSET 0`);
    process.stdout.write(`directory plan:\n${directory}\n`);
    expect(directory).toMatch(/persons_display_name_idx/);
    expect(directory).toMatch(/person_contact_points_person_idx/);
    const history = await plan(`
      SELECT r.id FROM workforce_revisions r
      WHERE r.person_id = '00000000-0000-7000-8000-000000000000'
      ORDER BY r.recorded_at DESC, r.id DESC LIMIT 26`);
    expect(history).toMatch(/workforce_revisions_person_idx/);
    const duplicates = await plan(`SELECT id FROM persons WHERE name_key = 'given1|family1'`);
    expect(duplicates).toMatch(/persons_name_key_idx/);
  });
});
