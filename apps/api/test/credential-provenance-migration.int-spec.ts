import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { assertSafeTestDatabase } from '../scripts/test-database-guard.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TEST_ENV } from './helpers.js';
import { deployMigrationsThrough } from './support/partial-migrations.js';
import { dropDatabase } from './support/scratch-database.js';

const run = promisify(execFile);
/** The last migration before decision B13-8. */
const BEFORE_B13_8 = '20261114120000_documents_truncate_guards';

const OWNER = '0193c000-0000-7000-8000-00000000b801';
const LINKED = '0193c000-0000-7000-8000-00000000b802';
const UNLINKED = '0193c000-0000-7000-8000-00000000b803';
const PERSON = '0193c000-0000-7000-8000-00000000b8a1';
const PERSON_2 = '0193c000-0000-7000-8000-00000000b8a2';

/**
 * Migration `20261115120000_credential_provenance` (decision B13-8) on a database populated as
 * the previous release left it: every existing credential is untrusted (unknown provenance), so
 * linked accounts fail closed (RESET_REQUIRED, links revoked or expired); unlinked accounts are
 * unchanged. It refuses to run if no unlinked, usable Owner would remain to recover the others.
 */
describe('credential provenance migration (B13-8, PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  function client(url: string): PrismaClient {
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    cleanups.push(() => prisma.$disconnect());
    return prisma;
  }

  /** A scratch database migrated up to the release before B13-8. */
  async function previousRelease(label: string) {
    assertSafeTestDatabase(process.env);
    const base = new URL(process.env.DATABASE_URL ?? '');
    const name = `iok_${label}_${randomBytes(4).toString('hex')}_test`;
    const target = new URL(base);
    target.pathname = `/${name}`;
    const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
    assertSafeTestDatabase(env);
    const admin = client(base.toString());
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    cleanups.push(async () => {
      await dropDatabase(admin, name);
    });
    cleanups.push(await deployMigrationsThrough(BEFORE_B13_8, env));
    return { env, prisma: client(target.toString()) };
  }

  async function seed(prisma: PrismaClient, options: { ownerLinked: boolean }) {
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at) VALUES
        (${PERSON}::uuid, 'Amina', 'Provenance', 'amina|provenance', 'KNOWN_ADULT', now()),
        (${PERSON_2}::uuid, 'Omar', 'Provenance', 'omar|provenance', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name, status, credential_state, version, updated_at) VALUES
        (${OWNER}::uuid, 'owner.b138@example.test', 'Synthetic Owner', 'ACTIVE', 'PASSWORD_SET', 2, now()),
        (${LINKED}::uuid, 'linked.b138@example.test', 'Synthetic Linked', 'ACTIVE', 'PASSWORD_SET', 4, now()),
        (${UNLINKED}::uuid, 'unlinked.b138@example.test', 'Synthetic Unlinked', 'ACTIVE', 'PASSWORD_SET', 1, now())`;
    await prisma.$executeRaw`
      INSERT INTO user_role_grants (id, user_id, role_id, scope_type, valid_from, granted_at)
      SELECT gen_random_uuid(), ${OWNER}::uuid, id, 'ORGANIZATION'::scope_type, now(), now()
      FROM roles WHERE key = 'OWNER'`;
    await prisma.$executeRaw`UPDATE users SET person_id = ${PERSON}::uuid WHERE id = ${LINKED}::uuid`;
    if (options.ownerLinked) {
      await prisma.$executeRaw`UPDATE users SET person_id = ${PERSON_2}::uuid WHERE id = ${OWNER}::uuid`;
    }
    await prisma.$executeRaw`
      INSERT INTO password_reset_tokens (id, user_id, token_hash, status, created_at, expires_at, issued_by_id)
      VALUES (gen_random_uuid(), ${LINKED}::uuid, ${randomBytes(32)}, 'PENDING', now(), now() + interval '1 day', ${OWNER}::uuid),
             (gen_random_uuid(), ${UNLINKED}::uuid, ${randomBytes(32)}, 'PENDING', now(), now() + interval '1 day', ${OWNER}::uuid)`;
  }

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  it('fails closed for linked accounts; unlinked accounts and their links are unchanged', async () => {
    const { env, prisma } = await previousRelease('provenance');
    await seed(prisma, { ownerLinked: false });

    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });

    const users = await prisma.$queryRaw<
      { id: string; credential_state: string; credential_trusted: boolean; version: number }[]
    >`SELECT id, credential_state::text AS credential_state, credential_trusted, version
      FROM users ORDER BY id`;
    expect(users).toEqual([
      { id: OWNER, credential_state: 'PASSWORD_SET', credential_trusted: false, version: 2 },
      { id: LINKED, credential_state: 'RESET_REQUIRED', credential_trusted: false, version: 5 },
      { id: UNLINKED, credential_state: 'PASSWORD_SET', credential_trusted: false, version: 1 },
    ]);
    const tokens = await prisma.$queryRaw<{ user_id: string; status: string; trusted: boolean }[]>`
      SELECT user_id, status::text AS status, issuer_trusted AS trusted
      FROM password_reset_tokens ORDER BY user_id`;
    expect(tokens).toEqual([
      { user_id: LINKED, status: 'REVOKED', trusted: false },
      { user_id: UNLINKED, status: 'PENDING', trusted: false },
    ]);
    // The invariant is enforced from now on.
    await expect(
      prisma.$executeRaw`UPDATE users SET credential_state = 'PASSWORD_SET' WHERE id = ${LINKED}::uuid`,
    ).rejects.toThrow(/users_linked_credential_trusted/);
    expect(
      await prisma.$queryRaw<{ v: string }[]>`
        SELECT enumlabel AS v FROM pg_enum
        WHERE enumtypid = 'session_revocation_reason'::regtype AND enumlabel = 'ACCOUNT_LINKED'`,
    ).toEqual([{ v: 'ACCOUNT_LINKED' }]);
    const status = await run('pnpm', ['exec', 'prisma', 'migrate', 'status'], {
      env,
      cwd: process.cwd(),
    });
    expect(status.stdout).toMatch(/up to date/i);
  });

  it('refuses to run when no unlinked, usable Owner would remain; nothing changes', async () => {
    const { env, prisma } = await previousRelease('provenanceabort');
    await seed(prisma, { ownerLinked: true });
    const before = await prisma.$queryRaw`
      SELECT id, credential_state::text AS s, version FROM users ORDER BY id`;

    const failed = await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env,
      cwd: process.cwd(),
    }).then(
      () => null,
      (error: { stdout?: string; stderr?: string }) => `${error.stdout ?? ''}${error.stderr ?? ''}`,
    );
    expect(failed).toMatch(/B13-8: no active, unlinked Owner would remain able to sign in/);
    // The migration ran in one transaction: no column, no change.
    expect(
      await prisma.$queryRaw`
      SELECT id, credential_state::text AS s, version FROM users ORDER BY id`,
    ).toEqual(before);
    expect(
      await prisma.$queryRaw`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'credential_trusted'`,
    ).toEqual([{ n: 0 }]);
  });
});
