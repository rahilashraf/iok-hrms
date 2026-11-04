import type { INestApplication } from '@nestjs/common';
import { accountLinkSuggestionsResponseSchema, personListResponseSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const PEOPLE = 5_000;

/**
 * Account links at representative scale, in a scratch database: 5,000 Persons with work
 * emails, 5,000 accounts (half linked), including minors and unknown-age Persons. Checks
 * that link lookups, suggestions and the `hasAccount` filter use indexes and stay bounded,
 * and that hidden Persons never show in counts. Smoke limits, not benchmarks.
 */
describe('account link performance (PostgreSQL)', () => {
  let scratch: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: Actor;
  let samplePerson: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase('linkperf');
    app = await startApp(
      testConfig({
        DATABASE_URL: scratch.url,
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
      }),
    );
    prisma = app.get(PrismaService);
    admin = await actorWith(app, ['ADMIN']);
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      SELECT gen_random_uuid(), 'Given' || n, 'Family' || (n % 997), 'given' || n || '|family' || (n % 997),
             (CASE WHEN n % 10 = 0 THEN 'KNOWN_MINOR' WHEN n % 10 = 1 THEN 'UNKNOWN' ELSE 'KNOWN_ADULT' END)::age_category,
             now()
      FROM generate_series(1, ${PEOPLE}) n`;
    await prisma.$executeRaw`INSERT INTO person_protected_details (person_id, updated_at) SELECT id, now() FROM persons`;
    await prisma.$executeRaw`
      INSERT INTO person_contact_points (id, person_id, kind, purpose, value, is_primary, updated_at)
      SELECT gen_random_uuid(), p.id, 'EMAIL', 'WORK', lower(p.legal_given_names) || '@perf.example.test', true, now()
      FROM persons p`;
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      SELECT gen_random_uuid(), lower(p.legal_given_names) || '@perf.example.test', 'Account ' || p.legal_given_names,
             'ACTIVE', 'NONE', now()
      FROM persons p`;
    // Link every second Person to its account.
    await prisma.$executeRaw`
      UPDATE users u SET person_id = p.id
      FROM persons p
      WHERE u.email = (lower(p.legal_given_names) || '@perf.example.test')::citext
        AND right(p.legal_given_names, 1) IN ('0', '2', '4', '6', '8')`;
    await prisma.$executeRaw`ANALYZE`;
    samplePerson = (
      await prisma.$queryRaw<{ id: string }[]>`
        SELECT p.id FROM persons p WHERE p.age_category = 'KNOWN_ADULT'
          AND NOT EXISTS (SELECT 1 FROM users u WHERE u.person_id = p.id) LIMIT 1`
    )[0]!.id;
  }, 240_000);

  afterAll(async () => {
    await app.close();
    await scratch.drop();
  });

  const get = async (path: string) => {
    const start = performance.now();
    const res = await request(httpServer(app))
      .get(`/api/v1${path}`)
      .set('cookie', admin.session.cookie);
    expect(res.status).toBe(200);
    return { body: res.body as unknown, ms: performance.now() - start };
  };

  it('suggestions, hasAccount filters and user detail stay fast and bounded', async () => {
    const suggestions = await get(`/people/${samplePerson}/account-link/suggestions`);
    expect(accountLinkSuggestionsResponseSchema.parse(suggestions.body).items).toHaveLength(1);
    const linked = await get('/people?hasAccount=true&pageSize=100');
    const unlinked = await get('/people?hasAccount=false&pageSize=100');
    const a = personListResponseSchema.parse(linked.body);
    const b = personListResponseSchema.parse(unlinked.body);
    // Hidden (minor and unknown-age) Persons are excluded before counting.
    expect(a.total + b.total).toBe(PEOPLE * 0.8);
    expect(a.items.every((i) => i.hasAccount)).toBe(true);
    const user = (
      await prisma.user.findFirstOrThrow({
        where: { personId: { not: null } },
        select: { id: true },
      })
    ).id;
    const detail = await get(`/users/${user}`);
    const timings = [suggestions, linked, unlinked, detail].map((r) => Math.round(r.ms));
    for (const ms of timings) expect(ms).toBeLessThan(2_000);
    process.stdout.write(`account link reads (${PEOPLE} people): ${timings.join('ms, ')}ms\n`);
  });

  it('uses the link and email indexes (EXPLAIN)', async () => {
    const plan = async (sql: string) =>
      (await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${sql}`))
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    const byPerson = await plan(`SELECT id FROM users WHERE person_id = '${samplePerson}'`);
    expect(byPerson).toMatch(/users_person_id_key/);
    const suggestions = await plan(`
      SELECT u.id FROM person_contact_points c JOIN users u ON u.email = c.value::citext
      WHERE c.person_id = '${samplePerson}' AND c.kind = 'EMAIL' AND c.status = 'ACTIVE'
        AND u.person_id IS NULL AND u.status <> 'DEACTIVATED'`);
    process.stdout.write(`suggestions:\n${suggestions}\n`);
    expect(suggestions).toMatch(/users_email_key/);
    expect(suggestions).toMatch(/person_contact_points/);
    expect(suggestions).not.toMatch(/Seq Scan on users/);
  });
});
