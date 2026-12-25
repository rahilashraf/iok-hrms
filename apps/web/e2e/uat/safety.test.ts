/**
 * Unit tests of the UAT safety checks, on Node's built-in runner (no browser, no database;
 * `void`: node:test returns promises the runner itself awaits):
 *   node --test apps/web/e2e/uat/safety.test.ts      (or: pnpm uat:selftest)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkLocalOrigin, checkUatDatabase, checkUatTargets, seedDecision } from './safety.ts';

const SAFE = 'postgresql://iok_uat:pw@127.0.0.1:5441/iok_hrms_uat_test';
const ok = { ok: true };

function problems(check: ReturnType<typeof checkUatTargets>): string {
  return check.ok ? '' : check.problems.join('\n');
}

void describe('checkUatDatabase', () => {
  void it('accepts the local UAT database', () => {
    assert.deepEqual(checkUatDatabase({ DATABASE_URL: SAFE, NODE_ENV: 'development' }), ok);
    assert.deepEqual(
      checkUatDatabase({ DATABASE_URL: 'postgresql://u:p@localhost:5441/iok_uat_test' }),
      ok,
    );
  });

  void it('refuses other test databases (e2e, integration, perf) and dev databases', () => {
    for (const name of ['iok_hrms_test', 'iok_hrms_e2e_test', 'iok_perf_test', 'iok_hrms_dev']) {
      const check = checkUatDatabase({ DATABASE_URL: `postgresql://u:p@127.0.0.1:5441/${name}` });
      assert.equal(check.ok, false, name);
    }
  });

  void it('refuses remote, Railway and container hosts, even if allowlisted for tests', () => {
    for (const host of ['db.example.com', 'containers.railway.app', 'db']) {
      const check = checkUatDatabase({
        DATABASE_URL: `postgresql://u:p@${host}:5432/iok_hrms_uat_test`,
        TEST_DATABASE_ALLOWED_HOSTS: 'db,db.example.com',
      });
      assert.equal(check.ok, false, host);
    }
  });

  void it('refuses production markers and redirecting parameters', () => {
    assert.equal(checkUatDatabase({ DATABASE_URL: SAFE, NODE_ENV: 'production' }).ok, false);
    assert.equal(checkUatDatabase({ DATABASE_URL: SAFE, RAILWAY_PROJECT_ID: 'x' }).ok, false);
    assert.equal(checkUatDatabase({ DATABASE_URL: `${SAFE}?host=prod.example.com` }).ok, false);
    assert.equal(checkUatDatabase({}).ok, false);
  });

  void it('never echoes the password', () => {
    const check = checkUatDatabase({
      DATABASE_URL: 'postgresql://u:TopSecret-Pa55@db.example.com/prod',
    });
    assert.equal(problems(check).includes('TopSecret'), false);
  });
});

void describe('checkLocalOrigin', () => {
  void it('accepts loopback http origins', () => {
    for (const origin of ['http://127.0.0.1:3201', 'http://localhost:3200', 'http://[::1]:3200']) {
      assert.deepEqual(checkLocalOrigin('X', origin), ok, origin);
    }
  });

  void it('refuses https, remote hosts, credentials, paths and missing values', () => {
    for (const origin of [
      'https://localhost:3200',
      'http://192.168.1.20:3200',
      'http://hrms.example.org',
      'http://localhost.example.org:3200',
      'http://user:pw@localhost:3200',
      'http://localhost:3200/api',
      'not a url',
      undefined,
    ]) {
      assert.equal(checkLocalOrigin('X', origin).ok, false, String(origin));
    }
  });
});

void describe('checkUatTargets and seedDecision', () => {
  const env = {
    DATABASE_URL: SAFE,
    UAT_API_ORIGIN: 'http://127.0.0.1:3201',
    UAT_WEB_ORIGIN: 'http://localhost:3200',
  };

  void it('needs every target to be local', () => {
    assert.deepEqual(checkUatTargets(env), ok);
    assert.match(
      problems(checkUatTargets({ ...env, UAT_API_ORIGIN: 'https://api.example.org' })),
      /UAT_API_ORIGIN/,
    );
    assert.match(problems(checkUatTargets({ ...env, UAT_WEB_ORIGIN: '' })), /UAT_WEB_ORIGIN/);
  });

  void it('seeds only an empty database', () => {
    assert.deepEqual(seedDecision(0), ok);
    assert.match(problems(seedDecision(3)), /reseed/);
  });
});
