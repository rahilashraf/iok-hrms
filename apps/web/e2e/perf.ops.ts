import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, type } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type APIRequestContext, expect, test } from '@playwright/test';
import {
  closeDb,
  createAccount,
  db,
  enrollViaApi,
  PASSWORD,
  signedInAccount,
} from './support/fixtures';
import { useSession } from './support/ui';

/**
 * Bounded performance smoke test (Batch 10) on the disposable e2e database with synthetic
 * data. Measures real requests through the web app's forwarder to the API (the path a
 * browser takes), full page loads, and PostgreSQL query plans, at two data volumes.
 * It is a smoke test for regressions and obviously unbounded work, not a capacity test.
 * Results are written to docs/perf/phase-1-batch-10.md.
 */
const OUT = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/perf');
test.setTimeout(900_000);
test.afterAll(async () => {
  await closeDb();
});

interface Row {
  readonly volume: string;
  readonly name: string;
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}
const rows: Row[] = [];
const plans: string[] = [];

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
}

async function measure(volume: string, name: string, n: number, fn: (i: number) => Promise<void>) {
  await fn(-1); // warm-up, not recorded
  const samples: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  const s = stats(samples);
  rows.push({ volume, name, n, p50: s.p50, p95: s.p95, max: s.max });
}

async function ok(api: APIRequestContext, path: string) {
  const res = await api.get(path);
  expect(res.status(), path).toBe(200);
  return res;
}

async function seed(users: number, events: number) {
  await db().query(
    `INSERT INTO users (id, email, display_name, status, credential_state)
     SELECT gen_random_uuid(), 'perf.' || g || '.' || $3 || '@example.test', 'Perf Person ' || g,
       'ACTIVE', 'NONE'
     FROM generate_series($1::int, $2::int) g`,
    [1, users, randomUUID().slice(0, 6)],
  );
  await db().query(
    `INSERT INTO audit_events (id, occurred_at, actor_type, actor_label, action, outcome, source,
       subject_type, subject_id, correlation_id)
     SELECT gen_random_uuid(), now() - (g || ' seconds')::interval, 'SYSTEM', 'perf-seed',
       (ARRAY['auth.login.succeeded','auth.login.failed','identity.user.updated','access.grant.created'])[1 + g % 4],
       (ARRAY['SUCCESS','FAILURE','SUCCESS','SUCCESS'])[1 + g % 4]::audit_outcome, 'SYSTEM',
       'user', gen_random_uuid()::text, 'perf-' || g
     FROM generate_series(1, $1::int) g`,
    [events],
  );
  await db().query('ANALYZE users; ANALYZE audit_events; ANALYZE user_role_grants;');
}

async function explain(volume: string, label: string, sql: string, params: unknown[] = []) {
  const res = await db().query<{ 'QUERY PLAN': string }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`,
    params,
  );
  const lines = res.rows.map((r) => r['QUERY PLAN']);
  plans.push(`#### ${volume}: ${label}\n\n\`\`\`\n${lines.join('\n')}\n\`\`\``);
}

test('performance smoke test', async ({ browser, playwright }) => {
  const owner = await signedInAccount(['OWNER'], { displayName: 'Perf Owner' });
  const employee = await createAccount(['EMPLOYEE'], { displayName: 'Perf Employee' });
  // One enrolled account per sample: unfinished MFA sign-ins count toward the lockout
  // (pessimistic accounting), so reusing one account would measure the lockout instead.
  const mfaUsers = [];
  for (let i = 0; i < 24; i += 1) {
    const user = await createAccount(['ADMIN'], { displayName: `Perf Mfa ${i}` });
    await enrollViaApi(user);
    mfaUsers.push(user);
  }
  const base = 'http://localhost:3100';
  const anon = await playwright.request.newContext({ baseURL: base });
  const authed = await playwright.request.newContext({
    baseURL: base,
    extraHTTPHeaders: { cookie: `iok_session=${owner.cookieValue}` },
  });

  for (const [volume, users, events] of [
    ['V1: ~1k accounts, 10k audit events', 1_000, 10_000],
    ['V2: ~6k accounts, 100k audit events', 5_000, 90_000],
  ] as const) {
    await seed(users, events);
    const counts = await db().query<{ users: number; events: number }>(
      'SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM audit_events) AS events',
    );
    const v = `${volume} (actual ${counts.rows[0]?.users} accounts, ${counts.rows[0]?.events} events)`;

    // Sign-in: password-only (Argon2id verification dominates by design).
    await measure(v, 'POST /auth/login (password only, 200)', 10, async () => {
      const res = await anon.post('/api/v1/auth/login', {
        headers: { origin: base },
        data: { email: employee.email, password: PASSWORD },
      });
      expect(res.status()).toBe(200);
    });
    // MFA: the password step for an enrolled account (202 + challenge), then the code check.
    const pool = volume.startsWith('V1') ? mfaUsers.slice(0, 12) : mfaUsers.slice(12);
    const challenges: string[] = [];
    await measure(v, 'POST /auth/login (MFA account, 202 challenge)', 10, async (i) => {
      const res = await anon.post('/api/v1/auth/login', {
        headers: { origin: base },
        data: { email: pool[i + 1]?.email, password: PASSWORD },
      });
      expect(res.status(), await res.text()).toBe(202);
      challenges.push(
        ((await res.json()) as { mfaChallenge: { token: string } }).mfaChallenge.token,
      );
    });
    // A rejected code exercises the same decrypt + constant-time check + attempt update as a
    // valid one (valid codes are single-use per 30-second step, so they cannot be repeated).
    await measure(v, 'POST /auth/mfa/challenge/verify (code checked, 401)', 8, async (i) => {
      const res = await anon.post('/api/v1/auth/mfa/challenge/verify', {
        headers: { origin: base },
        data: { challengeToken: challenges[i + 2], code: '000000' },
      });
      expect(res.status()).toBe(401);
    });

    await measure(v, 'GET /auth/me (session lookup)', 30, () =>
      ok(authed, '/api/v1/auth/me').then(() => undefined),
    );
    await measure(v, 'GET /users page 1 (25, by name)', 20, () =>
      ok(authed, '/api/v1/users?pageSize=25').then(() => undefined),
    );
    const last = Math.ceil(counts.rows[0]!.users / 100);
    await measure(v, `GET /users last page (100 per page, page ${last})`, 10, () =>
      ok(authed, `/api/v1/users?pageSize=100&page=${last}`).then(() => undefined),
    );
    await measure(v, 'GET /users search q=Person 42', 20, () =>
      ok(authed, '/api/v1/users?q=Person%2042&pageSize=25').then(() => undefined),
    );
    await measure(v, 'GET /access/roles', 20, () =>
      ok(authed, '/api/v1/access/roles').then(() => undefined),
    );
    await measure(v, 'GET /access/permissions', 20, () =>
      ok(authed, '/api/v1/access/permissions').then(() => undefined),
    );
    await measure(v, 'GET /audit/events first page (50)', 20, () =>
      ok(authed, '/api/v1/audit/events?pageSize=50').then(() => undefined),
    );
    // Deep keyset paging: follow 20 cursors, then time the 21st page.
    let cursor = '';
    for (let i = 0; i < 20; i += 1) {
      const res = await ok(
        authed,
        `/api/v1/audit/events?pageSize=100${cursor ? `&cursor=${cursor}` : ''}`,
      );
      cursor = ((await res.json()) as { nextCursor: string }).nextCursor;
    }
    await measure(v, 'GET /audit/events page 21 (cursor, 100)', 20, () =>
      ok(authed, `/api/v1/audit/events?pageSize=100&cursor=${cursor}`).then(() => undefined),
    );
    await measure(v, 'GET /audit/events filtered (action + outcome)', 20, () =>
      ok(authed, '/api/v1/audit/events?action=auth.login.failed&outcome=FAILURE&pageSize=50').then(
        () => undefined,
      ),
    );

    // Full page loads in Chromium (server render + client data load), from navigation start.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await useSession(page, owner.cookieValue);
    for (const [path, ready] of [
      ['/', 'Welcome'],
      ['/users', 'Showing 1–'],
      ['/audit', 'events shown'],
      [`/users/${owner.account.id}`, 'Role history'],
    ] as const) {
      await measure(
        v,
        `page ${path === `/users/${owner.account.id}` ? '/users/[id]' : path} (until content shown)`,
        5,
        async () => {
          await page.goto(path);
          await expect(page.getByText(ready).first()).toBeVisible();
        },
      );
    }
    await context.close();

    await explain(
      v,
      'audit first page (ORDER BY occurred_at DESC, id DESC LIMIT 51)',
      'SELECT id FROM audit_events ORDER BY occurred_at DESC, id DESC LIMIT 51',
    );
    await explain(
      v,
      'audit filtered by action',
      `SELECT id FROM audit_events WHERE action = 'auth.login.failed' AND outcome = 'FAILURE' ORDER BY occurred_at DESC, id DESC LIMIT 51`,
    );
    await explain(
      v,
      'users directory page (lower(display_name), id)',
      'SELECT u.id FROM users u ORDER BY lower(u.display_name) ASC NULLS LAST, u.id ASC LIMIT 25 OFFSET 0',
    );
    await explain(v, 'users directory count', 'SELECT count(*) FROM users u');
  }

  const env = `${type()} · ${cpus().length} × ${cpus()[0]?.model ?? 'CPU'} · ${Math.round(totalmem() / 2 ** 30)} GiB RAM · PostgreSQL 16 (local) · API and web as production builds on the same machine`;
  const table = rows
    .map(
      (r) =>
        `| ${r.volume} | ${r.name} | ${r.n} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.max.toFixed(1)} |`,
    )
    .join('\n');
  mkdirSync(OUT, { recursive: true });
  writeFileSync(
    join(OUT, 'phase-1-batch-10.md'),
    `# Phase 1 performance smoke test (Batch 10)

Generated by \`apps/web/e2e/perf.ops.ts\` on ${new Date().toISOString().slice(0, 10)}. Synthetic data in the
disposable e2e database; timings in milliseconds, measured by the test client through the
web app's same-origin forwarder (browser path), after one warm-up request.

**Environment:** ${env}.
These are observations on one development machine, not capacity figures for production.

| Volume | Operation | n | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- |
${table}

## Query plans (EXPLAIN ANALYZE)

${plans.join('\n\n')}
`,
  );
});
