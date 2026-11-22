import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { dropDatabase } from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration on `main` at Batch 4.2 acceptance (rahilashraf/iok-hrms#43). */
const LAST_4_2 = '20261127130000_kiosk_authentication';

/**
 * Batch 4.3A migration (`20261128120000_attendance_capture`): an upgrade of a populated Batch 4.2
 * database (synthetic data only). Existing rows are unchanged, the new evidence tables start
 * empty and guarded, the invariant view stays empty, and a repeat deploy is a no-op.
 */
describe('Batch 4.3A attendance capture migration (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.2 database without changing existing rows, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_captureupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_2, env));
    const db = client(target.toString());

    // Synthetic pre-existing data: a Person, a user, audit rows and a kiosk security event.
    const person = randomUUID();
    const user = randomUUID();
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Upgrade', 'synthetic|upgrade', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`capture.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
    await db.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_user_id, actor_label, action, outcome, source)
      VALUES (${randomUUID()}::uuid, 'USER', ${user}::uuid, NULL, 'synthetic.user', 'SUCCESS', 'API'),
             (${randomUUID()}::uuid, 'SYSTEM', NULL, 'synthetic', 'synthetic.system', 'SUCCESS', 'SYSTEM')`;
    await db.$executeRaw`INSERT INTO kiosk_security_events (id, type, person_id, details)
      VALUES (${randomUUID()}::uuid, 'PERSON_LOCKED', ${person}::uuid, '{}')`;
    const fingerprint = async () =>
      db.$queryRaw<{ p: string; u: string; a: string; k: string }[]>`
        SELECT (SELECT md5(string_agg(id::text || legal_given_names || version, ',' ORDER BY id)) FROM persons) AS p,
               (SELECT md5(string_agg(id::text || email::text || version, ',' ORDER BY id)) FROM users) AS u,
               (SELECT md5(string_agg(id::text || actor_type::text || action, ',' ORDER BY id)) FROM audit_events) AS a,
               (SELECT md5(string_agg(id::text || type::text, ',' ORDER BY id)) FROM kiosk_security_events) AS k`;
    const before = await fingerprint();

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);

    const tables = await db.$queryRaw<{ t: string; n: bigint }[]>`
      SELECT c.relname AS t, c.reltuples::bigint AS n FROM pg_class c
      JOIN pg_namespace s ON s.oid = c.relnamespace AND s.nspname = 'public'
      WHERE c.relkind = 'r' AND c.relname IN ('attendance_events', 'timed_sessions', 'session_breaks',
        'attendance_exceptions', 'attendance_recompute_requests', 'attendance_request_keys')
      ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual([
      'attendance_events',
      'attendance_exceptions',
      'attendance_recompute_requests',
      'attendance_request_keys',
      'session_breaks',
      'timed_sessions',
    ]);
    for (const t of tables.map((r) => r.t)) {
      const [row] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`);
      expect(Number(row?.n)).toBe(0);
    }
    // Evidence rules hold from the first row: a KIOSK event needs its device and signed key.
    await expect(
      db.$executeRaw`INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'CLOCK_IN', 'KIOSK', now(), now(), attendance_local_date(now()))`,
    ).rejects.toThrow(/attendance_events_source_check/);
    // A system event is accepted only as SESSION_UNRESOLVED, and is then append-only.
    await expect(
      db.$executeRaw`INSERT INTO attendance_events (id, person_id, type, source, occurred_at, received_at, local_date)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'CLOCK_IN', 'SYSTEM', now(), now(), attendance_local_date(now()))`,
    ).rejects.toThrow(/attendance_events_source_check/);
    await expect(db.$executeRaw`TRUNCATE attendance_events CASCADE`).rejects.toThrow(/append-only/);
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
