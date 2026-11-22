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
/** The last migration on `main` at Batch 4.1B acceptance (rahilashraf/iok-hrms#42). */
const LAST_4_1B = '20261126120000_assignment_context_history';

/**
 * Batch 4.2 migrations (`20261127120000_kiosk_enums`, `20261127130000_kiosk_authentication`):
 * an upgrade of a populated Batch 4.1B database (synthetic data only). Existing rows are kept
 * unchanged, existing audit actors stay valid, the staged DEVICE refusal is replaced by the
 * device foreign key, notifications keep their schedule shape, and a repeat is a no-op.
 */
describe('Batch 4.2 kiosk migrations (PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  it('upgrades a populated 4.1B database without changing existing rows, and is a no-op when repeated', async () => {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_kioskupgrade_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(LAST_4_1B, env));
    const db = client(target.toString());

    // Synthetic pre-existing data: a Person, a user and audit rows of every existing actor type.
    const person = randomUUID();
    const user = randomUUID();
    await db.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${person}::uuid, 'Synthetic', 'Upgrade', 'synthetic|upgrade', 'KNOWN_ADULT', now())`;
    await db.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, updated_at)
      VALUES (${user}::uuid, ${`upgrade.${randomBytes(3).toString('hex')}@example.test`}, 'Synthetic', 'ACTIVE', 'NONE', now())`;
    await db.$executeRaw`
      INSERT INTO audit_events (id, actor_type, actor_user_id, actor_label, action, outcome, source)
      VALUES (${randomUUID()}::uuid, 'USER', ${user}::uuid, NULL, 'synthetic.user', 'SUCCESS', 'API'),
             (${randomUUID()}::uuid, 'SYSTEM', NULL, 'synthetic', 'synthetic.system', 'SUCCESS', 'SYSTEM')`;
    const fingerprint = async () =>
      db.$queryRaw<{ p: string; u: string; a: string; n: bigint }[]>`
        SELECT (SELECT md5(string_agg(id::text || legal_given_names || version, ',' ORDER BY id)) FROM persons) AS p,
               (SELECT md5(string_agg(id::text || email::text || version, ',' ORDER BY id)) FROM users) AS u,
               (SELECT md5(string_agg(id::text || actor_type::text || action, ',' ORDER BY id)) FROM audit_events) AS a,
               (SELECT count(*) FROM notifications) AS n`;
    const before = await fingerprint();

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
    expect(await fingerprint()).toEqual(before);

    const tables = await db.$queryRaw<{ t: string }[]>`
      SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'
        AND (tablename LIKE 'kiosk_%' OR tablename LIKE 'attendance_identit%' OR tablename = 'attendance_number_reservations')
      ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual([
      'attendance_identities',
      'attendance_number_reservations',
      'kiosk_auth_attempts',
      'kiosk_device_health',
      'kiosk_devices',
      'kiosk_interaction_tokens',
      'kiosk_location_networks',
      'kiosk_nonces',
      'kiosk_person_device_locks',
      'kiosk_security_events',
    ]);
    const audit = await db.$queryRaw<{ c: string }[]>`
      SELECT conname AS c FROM pg_constraint WHERE conrelid = 'audit_events'::regclass
        AND conname LIKE 'audit_events_%actor%' ORDER BY 1`;
    expect(audit.map((r) => r.c)).toEqual([
      'audit_events_actor_check',
      'audit_events_actor_device_id_fkey',
    ]);
    // A DEVICE actor must now name a registered device; existing actor shapes still validate.
    await expect(
      db.$executeRaw`INSERT INTO audit_events (id, actor_type, actor_device_id, action, outcome, source)
        VALUES (${randomUUID()}::uuid, 'DEVICE', ${randomUUID()}::uuid, 'synthetic.device', 'SUCCESS', 'API')`,
    ).rejects.toThrow(/foreign key/);
    await db.$executeRaw`INSERT INTO audit_events (id, actor_type, actor_user_id, action, outcome, source)
      VALUES (${randomUUID()}::uuid, 'USER', ${user}::uuid, 'synthetic.after', 'SUCCESS', 'API')`;
    // Notifications: schedule notices still need a duty, date and publication.
    await expect(
      db.$executeRaw`INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type, subject_id)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'DELIVERABLE', 'DUTY_PUBLISHED', 'OCCURRENCE', ${randomUUID()}::uuid)`,
    ).rejects.toThrow();
    // A kiosk notice needs an existing security event of the matching kind.
    await expect(
      db.$executeRaw`INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type, subject_id)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'DELIVERABLE', 'KIOSK_SECURITY_NOTICE', 'KIOSK_SECURITY_EVENT', ${randomUUID()}::uuid)`,
    ).rejects.toThrow(/security event does not exist/);
    const event = randomUUID();
    await db.$executeRaw`INSERT INTO kiosk_security_events (id, type, person_id, details)
      VALUES (${event}::uuid, 'PERSON_LOCKED', ${person}::uuid, '{}')`;
    await expect(
      db.$executeRaw`INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type, subject_id)
        VALUES (${randomUUID()}::uuid, ${person}::uuid, 'DELIVERABLE', 'KIOSK_SECURITY_NOTICE', 'KIOSK_SECURITY_EVENT', ${event}::uuid)`,
    ).rejects.toThrow(/follows its event/);
    await db.$executeRaw`INSERT INTO notifications (id, recipient_person_id, delivery_state, kind, subject_type, subject_id)
      VALUES (${randomUUID()}::uuid, ${person}::uuid, 'DELIVERABLE', 'KIOSK_PIN_LOCKOUT_NOTICE', 'KIOSK_SECURITY_EVENT', ${event}::uuid)`;
    // A null column can never be changed into something else afterwards.
    await expect(
      db.$executeRaw`UPDATE notifications SET local_date = DATE '2027-01-01' WHERE subject_id = ${event}::uuid`,
    ).rejects.toThrow(/immutable/);
    expect(await db.$queryRaw`SELECT invariant FROM attendance_invariant_violations`).toEqual([]);

    const { stdout } = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    });
    expect(stdout).toMatch(/No pending migrations to apply/);
  }, 180_000);
});
