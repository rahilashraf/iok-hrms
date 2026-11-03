import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import globalSetup from '../test/global-setup.js';
import {
  assertSafeTestDatabase,
  checkTestDatabaseTarget,
  UnsafeTestDatabaseError,
} from './test-database-guard.js';

const SAFE_URL = 'postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test';
const SECRET = 'TopSecret-Pa55word';

function problemsFor(env: NodeJS.ProcessEnv): readonly string[] {
  const result = checkTestDatabaseTarget(env);
  return result.ok ? [] : result.problems;
}

describe('checkTestDatabaseTarget: accepted targets', () => {
  it.each([
    ['local PostgreSQL / GitHub Actions service', SAFE_URL],
    ['IPv4 loopback', 'postgresql://iok:pw@127.0.0.1:5432/iok_hrms_test'],
    ['IPv6 loopback', 'postgresql://iok:pw@[::1]:5432/iok_hrms_test'],
    ['postgres:// scheme and default port', 'postgres://iok:pw@localhost/iok_hrms_ci_test'],
    ['harmless query parameters', `${SAFE_URL}?schema=public&sslmode=disable`],
  ])('%s', (_label, url) => {
    expect(checkTestDatabaseTarget({ DATABASE_URL: url, NODE_ENV: 'test' }).ok).toBe(true);
  });

  it('accepts an explicitly allowlisted container hostname', () => {
    const env = {
      DATABASE_URL: 'postgresql://iok:pw@db:5432/iok_hrms_test',
      TEST_DATABASE_ALLOWED_HOSTS: 'db, postgres',
    };
    expect(checkTestDatabaseTarget(env).ok).toBe(true);
  });
});

describe('checkTestDatabaseTarget: rejected targets', () => {
  it('requires DATABASE_URL', () => {
    expect(problemsFor({})).toEqual([
      'DATABASE_URL is required and must point at a local *_test database.',
    ]);
  });

  it.each([
    ['a development database', 'postgresql://iok:pw@localhost:5432/iok_hrms_dev'],
    ['the production database name', 'postgresql://iok:pw@localhost:5432/iok_hrms'],
    ['the postgres maintenance database', 'postgresql://iok:pw@localhost:5432/postgres'],
    ['no database name', 'postgresql://iok:pw@localhost:5432/'],
    ['"_test" not at the end', 'postgresql://iok:pw@localhost:5432/iok_test_prod'],
    ['a mixed-case look-alike', 'postgresql://iok:pw@localhost:5432/IOK_HRMS_TEST'],
  ])('database name: %s', (_label, url) => {
    expect(problemsFor({ DATABASE_URL: url }).join('\n')).toMatch(
      /must be a lowercase name ending in "_test"/,
    );
  });

  it.each([
    ['a remote host', 'postgresql://iok:pw@db.example.org:5432/iok_hrms_test'],
    ['a private-network IP', 'postgresql://iok:pw@10.0.0.5:5432/iok_hrms_test'],
    ['a container name that is not allowlisted', 'postgresql://iok:pw@db:5432/iok_hrms_test'],
  ])('host: %s', (_label, url) => {
    expect(problemsFor({ DATABASE_URL: url }).join('\n')).toMatch(/is not a local test host/);
  });

  it.each([
    'postgresql://iok:pw@postgres.railway.internal:5432/iok_hrms_test',
    'postgresql://iok:pw@containers-us-west-1.railway.app:6543/iok_hrms_test',
    'postgresql://iok:pw@shuttle.proxy.rlwy.net:41234/iok_hrms_test',
  ])('known Railway production host %s, even when allowlisted', (url) => {
    const host = new URL(url).hostname;
    const problems = problemsFor({ DATABASE_URL: url, TEST_DATABASE_ALLOWED_HOSTS: host });
    expect(problems.join('\n')).toMatch(/known production\/hosted database target/);
  });

  it.each(['host', 'hostaddr', 'dbname', 'service', 'HOST'])(
    'the redirecting "%s" connection parameter',
    (param) => {
      const url = `${SAFE_URL}?${param}=prod-db.example.org`;
      expect(problemsFor({ DATABASE_URL: url }).join('\n')).toMatch(/can redirect the target/);
    },
  );

  it.each([
    ['NODE_ENV', 'production'],
    ['NODE_ENV', 'PRODUCTION'],
    ['APP_ENV', 'prod'],
    ['RAILWAY_ENVIRONMENT_NAME', 'production'],
    ['RAILWAY_ENVIRONMENT', 'production'],
  ])('production environment %s=%s', (name, value) => {
    expect(problemsFor({ DATABASE_URL: SAFE_URL, [name]: value }).join('\n')).toMatch(
      /production environment/,
    );
  });

  it.each(['RAILWAY_PROJECT_ID', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_SERVICE_ID'])(
    'running on Railway (%s set)',
    (name) => {
      expect(problemsFor({ DATABASE_URL: SAFE_URL, [name]: 'abc' }).join('\n')).toMatch(
        /never run on a Railway deployment/,
      );
    },
  );

  it.each([
    ['non-PostgreSQL scheme', 'mysql://iok:pw@localhost:3306/iok_hrms_test'],
    ['unparseable value', 'not a url'],
    ['missing host', 'postgresql:///iok_hrms_test'],
  ])('malformed target: %s', (_label, url) => {
    expect(problemsFor({ DATABASE_URL: url }).length).toBeGreaterThan(0);
  });

  it('also validates SHADOW_DATABASE_URL when present', () => {
    const env = {
      DATABASE_URL: SAFE_URL,
      SHADOW_DATABASE_URL: 'postgresql://iok:pw@localhost:5432/iok_hrms_shadow',
    };
    expect(problemsFor(env).join('\n')).toMatch(/SHADOW_DATABASE_URL database/);
  });

  it('never includes passwords in its messages', () => {
    const env = {
      NODE_ENV: 'production',
      DATABASE_URL: `postgresql://iok:${SECRET}@prod.railway.internal:5432/iok_hrms?host=x`,
    };
    const problems = problemsFor(env);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).not.toContain(SECRET);
  });
});

describe('assertSafeTestDatabase and the Vitest global setup', () => {
  it('throws UnsafeTestDatabaseError for unsafe targets', () => {
    expect(() =>
      assertSafeTestDatabase({ DATABASE_URL: 'postgresql://u:p@localhost/iok_hrms' }),
    ).toThrow(UnsafeTestDatabaseError);
  });

  it('global setup refuses when Vitest is started directly against an unsafe target', () => {
    const original = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://iok:pw@localhost:5432/iok_hrms_dev';
    try {
      expect(() => globalSetup()).toThrow(UnsafeTestDatabaseError);
    } finally {
      if (original === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = original;
    }
  });
});

/**
 * Regression for the original ordering bug: the guard used to run inside Vitest, AFTER
 * `prisma migrate deploy`. These tests execute the real script strings from package.json
 * with stand-in `prisma` and `vitest` commands that record any invocation.
 */
describe('package.json database scripts run the guard first', () => {
  const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const scripts = (
    JSON.parse(readFileSync(join(apiDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    }
  ).scripts;

  let shimDir: string;
  let logFile: string;

  beforeEach(() => {
    shimDir = mkdtempSync(join(tmpdir(), 'iok-guard-'));
    logFile = join(shimDir, 'invocations.log');
    for (const tool of ['prisma', 'tsc', 'vitest']) {
      const shim = join(shimDir, tool);
      writeFileSync(shim, `#!/bin/sh\necho "${tool} $*" >> "${logFile}"\n`);
      chmodSync(shim, 0o755);
    }
  });

  afterEach(() => {
    rmSync(shimDir, { recursive: true, force: true });
  });

  function runScript(name: string, env: Record<string, string>) {
    const command = scripts[name];
    if (!command) throw new Error(`package.json has no "${name}" script`);
    const result = spawnSync('sh', ['-c', command], {
      cwd: apiDir,
      encoding: 'utf8',
      // Minimal environment: only our shims, the real node binary and the variables under test.
      env: { PATH: `${shimDir}:${dirname(process.execPath)}:/usr/bin:/bin`, ...env },
    });
    const invocations = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n') : [];
    return { status: result.status, stderr: result.stderr, invocations };
  }

  const unsafeTargets: Record<string, Record<string, string>> = {
    'development database': { DATABASE_URL: 'postgresql://iok:pw@localhost:5432/iok_hrms_dev' },
    'remote host': { DATABASE_URL: 'postgresql://iok:pw@db.example.org:5432/iok_hrms_test' },
    'Railway production host': {
      DATABASE_URL: 'postgresql://iok:pw@postgres.railway.internal:5432/iok_hrms_test',
    },
    'production NODE_ENV': { DATABASE_URL: SAFE_URL, NODE_ENV: 'production' },
    'missing DATABASE_URL': {},
  };

  for (const scriptName of ['test:integration', 'db:migrate:deploy:test', 'db:guard:test']) {
    for (const [label, env] of Object.entries(unsafeTargets)) {
      it(`${scriptName}: ${label} is rejected before prisma or vitest run`, () => {
        const { status, stderr, invocations } = runScript(scriptName, env);
        expect(status).not.toBe(0);
        expect(stderr).toContain('Refusing to use this database for integration tests');
        expect(invocations).toEqual([]);
      });
    }
  }

  it('test:integration with a safe target runs migrations, builds (for the CLI tests), then tests', () => {
    const { status, invocations } = runScript('test:integration', { DATABASE_URL: SAFE_URL });
    expect(status).toBe(0);
    expect(invocations).toEqual([
      'prisma migrate deploy',
      'tsc -p tsconfig.build.json',
      'vitest run --config vitest.integration.config.ts',
    ]);
  });

  it('db:migrate:deploy:test with a safe target runs migrations only', () => {
    const { status, invocations } = runScript('db:migrate:deploy:test', { DATABASE_URL: SAFE_URL });
    expect(status).toBe(0);
    expect(invocations).toEqual(['prisma migrate deploy']);
  });
});
