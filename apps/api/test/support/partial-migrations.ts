import { execFile } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * A temporary Prisma config whose migrations folder holds only the committed migrations up to and
 * including `last`. Migration specs for an earlier release use it so that a later, unrelated
 * migration neither runs in their upgrade scenarios nor changes what they assert.
 */
export async function migrationsThrough(
  last: string,
): Promise<{ readonly config: string; readonly cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'iok-migrations-'));
  const source = resolve('prisma/migrations');
  for (const entry of await readdir(source)) {
    if (entry > last || entry === 'migration_lock.toml') continue;
    await cp(join(source, entry), join(dir, 'migrations', entry), { recursive: true });
  }
  const config = join(dir, 'prisma.config.ts');
  await writeFile(
    config,
    `export default { schema: ${JSON.stringify(resolve('prisma/schema.prisma'))}, ` +
      `migrations: { path: ${JSON.stringify(join(dir, 'migrations'))} }, ` +
      `datasource: { url: process.env.DATABASE_URL } };\n`,
  );
  return { config, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * Apply only the committed migrations up to and including `last` (a temporary copy of the
 * migrations folder), to build a database exactly as an earlier release left it. Returns a
 * cleanup function for the temporary folder.
 */
export async function deployMigrationsThrough(
  last: string,
  env: NodeJS.ProcessEnv,
): Promise<() => Promise<void>> {
  const { config, cleanup } = await migrationsThrough(last);
  await run('pnpm', ['exec', 'prisma', 'migrate', 'deploy', '--config', config], {
    env,
    cwd: process.cwd(),
  });
  return cleanup;
}
