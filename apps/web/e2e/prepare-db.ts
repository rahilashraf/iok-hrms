/**
 * Recreate the disposable e2e database and apply the real migrations, then start the API.
 * Refuses (via the same guard as the API's integration tests) any target that is not a
 * local `*_test` database.
 */
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertSafeTestDatabase } from '../../api/scripts/test-database-guard.ts';
import { API_ENV, E2E_DATABASE_URL } from './env.ts';

const apiDir = join(dirname(fileURLToPath(import.meta.url)), '../../api');
const env = { ...process.env, ...API_ENV };
assertSafeTestDatabase(env);

const admin = new URL(E2E_DATABASE_URL);
const name = admin.pathname.slice(1);
admin.pathname = '/postgres';
const client = new pg.Client({ connectionString: admin.toString() });
await client.connect();
await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
await client.query(`CREATE DATABASE "${name}"`);
await client.end();

execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
  cwd: apiDir,
  env,
  stdio: 'inherit',
});

const api = spawn('node', ['dist/main.js'], { cwd: apiDir, env, stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => api.kill(signal));
api.on('exit', (code) => process.exit(code ?? 0));
