import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import { assertSafeTestDatabase } from '../../scripts/test-database-guard.js';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { TEST_ENV } from '../helpers.js';

const run = promisify(execFile);

export interface ScratchDatabase {
  readonly url: string;
  readonly env: NodeJS.ProcessEnv;
  drop(): Promise<void>;
}

/**
 * A new, empty, migrated database next to the guarded test database (same server, a
 * `…_test` name), for tests that need a pristine installation, e.g. "no Owner exists yet".
 * Both the base and the scratch target pass the test-database guard before anything runs,
 * and migrations are applied with `prisma migrate deploy` exactly as in deployment.
 */
export async function createScratchDatabase(label: string): Promise<ScratchDatabase> {
  assertSafeTestDatabase(process.env);
  const base = new URL(process.env.DATABASE_URL ?? '');
  const name = `iok_${label}_${randomBytes(4).toString('hex')}_test`;
  const target = new URL(base);
  target.pathname = `/${name}`;
  const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, DATABASE_URL: target.toString() };
  assertSafeTestDatabase(env);
  const split = roleSplit();
  // Role-split mode: the administrator creates and drops; the application keeps DATABASE_URL.
  const adminBase = split ? split.admin : base;

  const admin = new PrismaClient({
    adapter: new PrismaPg({ connectionString: adminBase.toString() }),
  });
  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }
  if (split) {
    await applyRoles(split, name);
    const owner = new URL(split.owner);
    owner.pathname = `/${name}`;
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      env: { ...env, DATABASE_URL: owner.toString() },
      cwd: process.cwd(),
    });
    await applyRoles(split, name);
  } else {
    await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env, cwd: process.cwd() });
  }

  return {
    url: target.toString(),
    env,
    async drop() {
      // Local backup-rehearsal aid (docs/BACKUP-RECOVERY.md, PR-2): keep the synthetic data a
      // spec produced so that scripts/backup-restore-rehearsal.sh can dump and restore it. Off
      // unless set explicitly; the kept database is a guarded local *_test database and is
      // dropped by the operator afterwards.
      if (process.env.IOK_KEEP_SCRATCH_DATABASES === '1') {
        process.stderr.write(`Kept scratch database ${name} (IOK_KEEP_SCRATCH_DATABASES=1)\n`);
        return;
      }
      const client = new PrismaClient({
        adapter: new PrismaPg({ connectionString: adminBase.toString() }),
      });
      try {
        await dropDatabase(client, name);
      } finally {
        await client.$disconnect();
      }
    },
  };
}

interface RoleSplit {
  readonly admin: URL;
  readonly owner: URL;
  readonly ownerRole: string;
  readonly appRole: string;
}

/**
 * Optional database role separation for scratch databases (B13-5 / TF3 rehearsal; off unless
 * both variables are set). `TEST_DB_ADMIN_URL` names a superuser on the same server, used only
 * to create and drop databases and to run `prisma/roles/database-roles.sql`;
 * `TEST_DB_OWNER_URL` names the migration owner role. The application under test keeps
 * `DATABASE_URL`, the runtime role, exactly as in production. Every URL passes the guard.
 */
function roleSplit(): RoleSplit | undefined {
  const adminUrl = process.env.TEST_DB_ADMIN_URL;
  const ownerUrl = process.env.TEST_DB_OWNER_URL;
  if (!adminUrl && !ownerUrl) return undefined;
  if (!adminUrl || !ownerUrl) {
    throw new Error('Set both TEST_DB_ADMIN_URL and TEST_DB_OWNER_URL, or neither.');
  }
  for (const url of [adminUrl, ownerUrl]) {
    assertSafeTestDatabase({ ...process.env, DATABASE_URL: url });
  }
  const admin = new URL(adminUrl);
  const owner = new URL(ownerUrl);
  const app = new URL(process.env.DATABASE_URL ?? '');
  if (admin.host !== app.host || owner.host !== app.host) {
    throw new Error('TEST_DB_ADMIN_URL, TEST_DB_OWNER_URL and DATABASE_URL must name one server.');
  }
  return {
    admin,
    owner,
    ownerRole: decodeURIComponent(owner.username),
    appRole: decodeURIComponent(app.username),
  };
}

/** Apply the role script as the administrator (password through the environment only). */
async function applyRoles(split: RoleSplit, database: string): Promise<void> {
  const url = new URL(split.admin);
  const password = decodeURIComponent(url.password);
  url.password = '';
  url.pathname = `/${database}`;
  await run(
    'psql',
    [
      url.toString(),
      '-qX',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `owner_role=${split.ownerRole}`,
      '-v',
      `app_role=${split.appRole}`,
      '-f',
      'prisma/roles/database-roles.sql',
    ],
    { env: { ...process.env, PGPASSWORD: password }, cwd: process.cwd() },
  );
}

/**
 * Drop a disposable test database. `WITH (FORCE)` cannot terminate a backend owned by another
 * role (for example an autovacuum worker that has just started on the new database):
 * PostgreSQL answers 42501. Such a worker exits on its own, so retry (up to 30 s) before failing.
 */
export async function dropDatabase(
  client: { $executeRawUnsafe: (query: string) => Promise<unknown> },
  name: string,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      return;
    } catch (error) {
      if (attempt >= 60 || !String(error).includes('42501')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
