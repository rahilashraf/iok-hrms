import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, type } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type APIRequestContext, expect, test } from '@playwright/test';
import { closeDb, db, signedInAccount, tag } from './support/fixtures';
import { addDays, customRole, scopedAccount, today } from './support/scoped-world';
import { useSession } from './support/ui';

/**
 * Phase 2 performance smoke test (Batch 2.13) at the approved workload (DATA-MODEL §6: about
 * 5,000 Persons, 15,000 assignments across 10 programs, 3,000 supervision rows), plus document
 * and qualification metadata, on the disposable e2e database with synthetic data.
 *
 * The bulk rows are inserted with SQL in transactions, so every constraint and trigger still
 * applies (version counts, committed storage objects, qualification revisions, supervision
 * guards). Requests go through the web app's same-origin forwarder (the browser's path) for an
 * Owner, a PROGRAM-scoped manager and an ASSIGNED_PEOPLE supervisor, with full page loads in
 * Chromium and EXPLAIN ANALYZE plans for the scoped predicates. A smoke test for regressions and
 * unbounded work on one development machine, not a capacity test. Results are written to
 * docs/perf/phase-2-batch-2.13.md.
 */
const OUT = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/perf');
const PEOPLE = 5_000;
const PROGRAMS = 10;
const SUPERVISION = 3_000;
test.setTimeout(1_200_000);
test.afterAll(async () => {
  await closeDb();
});

interface Row {
  readonly actor: string;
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

async function measure(actor: string, name: string, n: number, fn: () => Promise<void>) {
  await fn(); // warm-up, not recorded
  const samples: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  rows.push({ actor, name, n, ...stats(samples) });
}

async function ok(api: APIRequestContext, path: string): Promise<unknown> {
  const res = await api.get(`/api/v1${path}`);
  expect(res.status(), path).toBe(200);
  return res.json();
}

async function explain(label: string, sql: string, params: unknown[] = []) {
  const res = await db().query<{ 'QUERY PLAN': string }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`,
    params,
  );
  plans.push(`#### ${label}\n\n\`\`\`\n${res.rows.map((r) => r['QUERY PLAN']).join('\n')}\n\`\`\``);
}

/** Runs the statements in one transaction (deferred constraint triggers check at commit). */
async function tx(statements: readonly [string, unknown[]][]) {
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    for (const [sql, params] of statements) await client.query(sql, params);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

test('Phase 2 performance smoke test', async ({ browser, playwright }) => {
  const run = tag().replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)] ?? 'x');
  const family = `Perf${run}`;
  const owner = await signedInAccount(['OWNER'], { displayName: `Perf Owner ${run}` });
  const ownerId = owner.account.id;
  const old = addDays(today, -800);
  const past = addDays(today, -400);
  const future = addDays(today, 60);

  // --- Workload -------------------------------------------------------------------------
  const seedStart = performance.now();
  await tx([
    [
      `INSERT INTO programs (id, name, updated_at)
       SELECT gen_random_uuid(), 'Perf Program ' || $1 || ' ' || n, now() FROM generate_series(1, $2::int) n`,
      [run, PROGRAMS],
    ],
    [
      `INSERT INTO positions (id, title, updated_at)
       SELECT gen_random_uuid(), 'Perf Position ' || $1 || ' ' || n, now() FROM generate_series(1, 20) n`,
      [run],
    ],
    // 10% minors and 10% unknown age, as in the API performance tests.
    [
      `INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
       SELECT gen_random_uuid(), 'Given' || n, $1 || (n % 997), lower('given' || n || '|' || $1 || (n % 997)),
              (CASE WHEN n % 10 = 0 THEN 'KNOWN_MINOR' WHEN n % 10 = 1 THEN 'UNKNOWN' ELSE 'KNOWN_ADULT' END)::age_category,
              now()
       FROM generate_series(1, $2::int) n`,
      [family, PEOPLE],
    ],
    [
      `INSERT INTO person_protected_details (person_id, updated_at)
       SELECT id, now() FROM persons WHERE legal_family_name LIKE $1 || '%'`,
      [family],
    ],
    [
      `INSERT INTO engagements (id, person_id, kind, legal_employer_id, start_date, updated_at)
       SELECT gen_random_uuid(), p.id, 'EMPLOYMENT', (SELECT id FROM legal_employers LIMIT 1), $2::date, now()
       FROM persons p WHERE p.legal_family_name LIKE $1 || '%'`,
      [family, old],
    ],
    // Three assignments each (ended, current, upcoming) in different programs: 15,000.
    [
      `WITH e AS (
         SELECT e.id, e.person_id, row_number() OVER (ORDER BY e.id) AS n
         FROM engagements e JOIN persons p ON p.id = e.person_id WHERE p.legal_family_name LIKE $1 || '%'),
       pr AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM programs WHERE name LIKE 'Perf Program ' || $5 || ' %'),
       po AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM positions WHERE title LIKE 'Perf Position ' || $5 || ' %')
       INSERT INTO assignments (id, engagement_id, person_id, position_id, program_id, start_date, end_date, updated_at)
       SELECT gen_random_uuid(), e.id, e.person_id,
              (SELECT id FROM po WHERE k = (e.n + s) % 20),
              (SELECT id FROM pr WHERE k = (e.n + s) % $6::int),
              CASE s WHEN 0 THEN $2::date WHEN 1 THEN $3::date ELSE $4::date END,
              CASE s WHEN 0 THEN $3::date - 1 ELSE NULL END,
              now()
       FROM e, generate_series(0, 2) s`,
      [family, old, past, future, run, PROGRAMS],
    ],
  ]);
  // 3,000 supervision rows: current assignments supervised by a pool of 100 adults whose own
  // assignments are never supervised (no same-program mutual pair can arise, P41).
  await tx([
    [
      `WITH sup AS (
         SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM persons
         WHERE legal_family_name LIKE $1 || '%' AND age_category = 'KNOWN_ADULT' ORDER BY id LIMIT 100),
       target AS (
         SELECT a.id, row_number() OVER (ORDER BY a.id) AS n FROM assignments a
         JOIN persons p ON p.id = a.person_id
         WHERE p.legal_family_name LIKE $1 || '%' AND a.start_date = $2::date
           AND a.person_id NOT IN (SELECT id FROM sup))
       INSERT INTO supervision_relationships (id, supervisor_person_id, assignment_id, kind, start_date)
       SELECT gen_random_uuid(), sup.id, target.id, 'PRIMARY', $2::date
       FROM target JOIN sup ON sup.k = target.n % 100 WHERE target.n <= $3::int`,
      [family, past, SUPERVISION],
    ],
  ]);

  // Documents: three categories (one restricted, one program-visible with expiry), two
  // documents per Person (10,000), one committed version each, about a third expiring within
  // 0–179 days. Storage objects carry metadata only: no bytes are stored or downloaded here.
  const category = async (name: string, restricted: boolean, programVisible: boolean) =>
    (
      await db().query<{ id: string }>(
        `INSERT INTO document_categories (id, name, restricted, program_visible, requires_expiry, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, false, now()) RETURNING id`,
        [`Perf ${name} ${run}`, restricted, programVisible],
      )
    ).rows[0]!.id;
  const categories = [
    await category('Contract', false, false),
    await category('Certificate', false, true),
    await category('Police check', true, false),
  ];
  await tx([
    [
      `CREATE TEMP TABLE perf_docs ON COMMIT DROP AS
       SELECT gen_random_uuid() AS doc_id, gen_random_uuid() AS object_id, gen_random_uuid() AS version_id,
              p.id AS person_id, s AS slot, row_number() OVER (ORDER BY p.id, s) AS n
       FROM persons p, generate_series(0, 1) s WHERE p.legal_family_name LIKE $1 || '%'`,
      [family],
    ],
    [
      `INSERT INTO document_storage_objects (id, provider, object_key, provider_ref, sha256, size_bytes, media_type, state, created_by_id)
       SELECT object_id, 'memory', replace(object_id::text, '-', ''), 'perf-' || n, repeat('a', 64), 2048,
              'application/pdf', 'COMMITTED', $1::uuid
       FROM perf_docs`,
      [ownerId],
    ],
    [
      `INSERT INTO workforce_documents (id, person_id, category_id, title, created_by_id)
       SELECT doc_id, person_id, ($1::uuid[])[1 + (n % 3)::int], 'Perf document ' || n, $2::uuid FROM perf_docs`,
      [categories, ownerId],
    ],
    [
      `INSERT INTO workforce_document_versions (id, document_id, person_id, version_number, storage_object_id,
         sha256, size_bytes, media_type, filename, expires_on, uploaded_by_id)
       SELECT version_id, doc_id, person_id, 1, object_id, repeat('a', 64), 2048, 'application/pdf',
              'perf-' || n || '.pdf',
              CASE WHEN n % 3 = 0 THEN $1::date + (n % 180)::int ELSE NULL END, $2::uuid
       FROM perf_docs`,
      [today, ownerId],
    ],
    [
      `UPDATE workforce_documents d SET version_count = 1 FROM perf_docs x WHERE d.id = x.doc_id`,
      [],
    ],
  ]);

  // Qualifications: three types, one per Person (5,000) with its revision, half expiring within
  // 0–364 days; eligibility requirements on three programs.
  const types: string[] = [];
  for (const name of ['First aid', 'Safeguarding training', 'Food handling']) {
    types.push(
      (
        await db().query<{ id: string }>(
          `INSERT INTO qualification_types (id, name, updated_at) VALUES (gen_random_uuid(), $1, now()) RETURNING id`,
          [`Perf ${name} ${run}`],
        )
      ).rows[0]!.id,
    );
  }
  await tx([
    [
      `CREATE TEMP TABLE perf_quals ON COMMIT DROP AS
       SELECT gen_random_uuid() AS id, p.id AS person_id, row_number() OVER (ORDER BY p.id) AS n
       FROM persons p WHERE p.legal_family_name LIKE $1 || '%'`,
      [family],
    ],
    [
      `INSERT INTO person_qualifications (id, person_id, qualification_type_id, issuer, issued_on, expires_on, created_by_id)
       SELECT id, person_id, ($1::uuid[])[1 + (n % 3)::int], 'Synthetic issuer', $2::date - 30,
              CASE WHEN n % 2 = 0 THEN $2::date + (n % 365)::int ELSE NULL END, $3::uuid
       FROM perf_quals`,
      [types, today, ownerId],
    ],
    [
      `INSERT INTO person_qualification_revisions (id, qualification_id, person_id, version, change_kind,
         issuer, issued_on, expires_on, status, recorded_by_id)
       SELECT gen_random_uuid(), q.id, q.person_id, 1, 'created', q.issuer, q.issued_on, q.expires_on, 'ACTIVE', $1::uuid
       FROM person_qualifications q JOIN perf_quals x ON x.id = q.id`,
      [ownerId],
    ],
  ]);
  const programs = (
    await db().query<{ id: string }>(
      `SELECT id FROM programs WHERE name LIKE 'Perf Program ' || $1 || ' %' ORDER BY id`,
      [run],
    )
  ).rows.map((r) => r.id);
  for (const [i, programId] of programs.slice(0, 3).entries()) {
    await db().query(
      `INSERT INTO eligibility_requirements (id, qualification_type_id, program_id, start_date, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3::date, now())`,
      [types[i], programId, past],
    );
  }
  await db().query('ANALYZE');
  const seedSeconds = (performance.now() - seedStart) / 1000;

  const counts = (
    await db().query<Record<string, number>>(
      `SELECT
         (SELECT count(*)::int FROM persons WHERE legal_family_name LIKE $1 || '%') AS persons,
         (SELECT count(*)::int FROM assignments a JOIN persons p ON p.id = a.person_id WHERE p.legal_family_name LIKE $1 || '%') AS assignments,
         (SELECT count(*)::int FROM supervision_relationships s JOIN assignments a ON a.id = s.assignment_id
            JOIN persons p ON p.id = a.person_id WHERE p.legal_family_name LIKE $1 || '%') AS supervision,
         (SELECT count(*)::int FROM workforce_documents d JOIN persons p ON p.id = d.person_id WHERE p.legal_family_name LIKE $1 || '%') AS documents,
         (SELECT count(*)::int FROM person_qualifications q JOIN persons p ON p.id = q.person_id WHERE p.legal_family_name LIKE $1 || '%') AS qualifications,
         (SELECT count(*)::int FROM persons) AS all_persons,
         (SELECT count(*)::int FROM assignments) AS all_assignments,
         (SELECT count(*)::int FROM workforce_documents) AS all_documents`,
      [family],
    )
  ).rows[0]!;
  expect(counts.persons).toBe(PEOPLE);
  expect(counts.assignments).toBe(PEOPLE * 3);
  expect(counts.supervision).toBe(SUPERVISION);
  expect(counts.documents).toBe(PEOPLE * 2);
  expect(counts.qualifications).toBe(PEOPLE);

  // --- Actors ---------------------------------------------------------------------------
  const programId = programs[0]!;
  const manager = await scopedAccount('Perf Program Manager', [
    {
      roleId: await customRole(
        'Perf program manager',
        ['workforce.read', 'assignments.manage', 'documents.read', 'documents.manage'],
        ['PROGRAM'],
      ),
      scopeType: 'PROGRAM',
      scopeId: programId,
    },
  ]);
  const busy = (
    await db().query<{ id: string }>(
      `SELECT s.supervisor_person_id AS id FROM supervision_relationships s
       JOIN persons p ON p.id = s.supervisor_person_id WHERE p.legal_family_name LIKE $1 || '%'
       GROUP BY s.supervisor_person_id ORDER BY count(*) DESC, s.supervisor_person_id LIMIT 1`,
      [family],
    )
  ).rows[0]!.id;
  const supervisor = await scopedAccount(
    'Perf Supervisor',
    [
      {
        roleId: await customRole(
          'Perf supervisor',
          ['workforce.read', 'documents.read'],
          ['ASSIGNED_PEOPLE'],
        ),
        scopeType: 'ASSIGNED_PEOPLE',
        scopeId: busy,
      },
    ],
    busy,
  );
  // A multi-program adult with documents, a qualification and requirements to evaluate.
  const subject = (
    await db().query<{ id: string; name: string }>(
      `SELECT p.id, p.legal_given_names || ' ' || p.legal_family_name AS name FROM persons p
       WHERE p.legal_family_name LIKE $1 || '%' AND p.age_category = 'KNOWN_ADULT'
         AND EXISTS (SELECT 1 FROM assignments a WHERE a.person_id = p.id AND a.program_id = $2 AND a.end_date IS NULL)
       ORDER BY p.id LIMIT 1`,
      [family, programId],
    )
  ).rows[0]!;

  const base = 'http://localhost:3100';
  const as = (cookieValue: string) =>
    playwright.request.newContext({
      baseURL: base,
      extraHTTPHeaders: { cookie: `iok_session=${cookieValue}` },
    });
  const o = await as(owner.cookieValue);
  const m = await as(manager.cookieValue);
  const s = await as(supervisor.cookieValue);

  // --- Requests through the forwarder ---------------------------------------------------
  const total = ((await ok(o, '/people?pageSize=100')) as { total: number }).total;
  const last = Math.ceil(total / 100);
  const reads: [string, APIRequestContext, string][] = [
    ['Owner', o, '/people?pageSize=25'],
    ['Owner', o, `/people?pageSize=100&page=${last}`],
    ['Owner', o, `/people?pageSize=25&q=${family}42`],
    ['Owner', o, `/assignments?pageSize=100&programId=${programId}`],
    ['Owner', o, `/people/${subject.id}`],
    ['Owner', o, `/people/${subject.id}/engagements`],
    ['Owner', o, `/people/${subject.id}/supervision`],
    ['Owner', o, `/people/${subject.id}/documents`],
    ['Owner', o, `/people/${subject.id}/qualifications`],
    ['Owner', o, `/people/${subject.id}/eligibility`],
    ['Owner', o, '/documents/expiring?withinDays=30&pageSize=25'],
    ['Owner', o, '/documents/expiring?withinDays=180&pageSize=100'],
    ['Owner', o, '/organization/document-options'],
    ['PROGRAM manager', m, '/people?pageSize=100'],
    ['PROGRAM manager', m, '/assignments?pageSize=100'],
    ['PROGRAM manager', m, `/people/${subject.id}/documents`],
    ['PROGRAM manager', m, `/people/${subject.id}/eligibility`],
    ['PROGRAM manager', m, '/documents/expiring?withinDays=180&pageSize=100'],
    ['ASSIGNED_PEOPLE supervisor', s, '/people?pageSize=100'],
    ['ASSIGNED_PEOPLE supervisor', s, '/assignments?pageSize=100'],
    ['ASSIGNED_PEOPLE supervisor', s, '/documents/expiring?withinDays=180&pageSize=100'],
  ];
  for (const [actor, api, path] of reads) {
    const label = `GET ${path.replace(subject.id, ':id').replace(programId, ':program').replace(family, '<family>')}`;
    await measure(actor, label, 20, async () => {
      await ok(api, path);
    });
  }
  // Scoped totals are filtered before counting.
  const scopedTotal = ((await ok(m, '/people?pageSize=1')) as { total: number }).total;
  const supervisedTotal = ((await ok(s, '/people?pageSize=1')) as { total: number }).total;
  expect(scopedTotal).toBeLessThan(total);
  expect(supervisedTotal).toBeGreaterThan(0);
  expect(supervisedTotal).toBeLessThan(scopedTotal);

  // --- Full page loads in Chromium ------------------------------------------------------
  for (const [actor, cookie, path, ready] of [
    ['Owner', owner.cookieValue, '/workforce', 'in total)'],
    ['Owner', owner.cookieValue, `/workforce/people/${subject.id}`, 'Eligibility'],
    ['Owner', owner.cookieValue, '/documents/expiring', 'expiring in the next'],
    ['PROGRAM manager', manager.cookieValue, '/team', 'Given'],
    ['ASSIGNED_PEOPLE supervisor', supervisor.cookieValue, '/team', 'Given'],
  ] as const) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await useSession(page, cookie);
    const label = `page ${path.replace(subject.id, '[id]')} (until content shown)`;
    await measure(actor, label, 5, async () => {
      await page.goto(path);
      // As in the Phase 1 harness: until the page's data is shown (no network-idle wait).
      if (ready) await expect(page.getByText(ready).first()).toBeVisible();
      else await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    });
    await context.close();
  }

  // --- Query plans (the predicates the services use, on this data) ----------------------
  await explain(
    'PROGRAM scope: people with a current or upcoming assignment in the program (page of 100)',
    `SELECT p.id FROM persons p WHERE p.status = 'ACTIVE' AND EXISTS (
       SELECT 1 FROM assignments a WHERE a.person_id = p.id AND a.program_id = $1
         AND a.status = 'ACTIVE' AND (a.end_date IS NULL OR a.end_date >= $2::date))
     ORDER BY p.id LIMIT 100`,
    [programId, today],
  );
  await explain(
    'ASSIGNED_PEOPLE scope: assignments supervised by the anchor',
    `SELECT a.id FROM assignments a WHERE EXISTS (
       SELECT 1 FROM supervision_relationships s WHERE s.assignment_id = a.id
         AND s.supervisor_person_id = $1 AND s.status = 'ACTIVE'
         AND (s.end_date IS NULL OR s.end_date >= $2::date))
     LIMIT 100`,
    [busy, today],
  );
  await explain(
    'Expiring document versions within 180 days (current versions)',
    `SELECT v.id FROM workforce_document_versions v JOIN workforce_documents d ON d.id = v.document_id
     WHERE d.status = 'ACTIVE' AND v.version_number = d.version_count
       AND v.expires_on BETWEEN $1::date AND $1::date + 180
     ORDER BY v.expires_on, v.id LIMIT 100`,
    [today],
  );
  await explain(
    'Expiring qualifications within 180 days',
    `SELECT q.id FROM person_qualifications q WHERE q.status = 'ACTIVE'
       AND q.expires_on BETWEEN $1::date AND $1::date + 180 ORDER BY q.expires_on, q.id LIMIT 100`,
    [today],
  );
  await explain(
    "A Person's documents (profile list)",
    `SELECT d.id FROM workforce_documents d WHERE d.person_id = $1 ORDER BY d.created_at DESC, d.id LIMIT 50`,
    [subject.id],
  );

  // --- Report ---------------------------------------------------------------------------
  const env = `${type()} · ${cpus().length} × ${cpus()[0]?.model ?? 'CPU'} · ${Math.round(totalmem() / 2 ** 30)} GiB RAM · PostgreSQL 16 (local) · API and web as production builds on the same machine`;
  const table = rows
    .map(
      (r) =>
        `| ${r.actor} | ${r.name} | ${r.n} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.max.toFixed(1)} |`,
    )
    .join('\n');
  mkdirSync(OUT, { recursive: true });
  writeFileSync(
    join(OUT, 'phase-2-batch-2.13.md'),
    `# Phase 2 performance smoke test (Batch 2.13)

Generated by \`apps/web/e2e/perf-phase2.ops.ts\` on ${new Date().toISOString().slice(0, 10)}
(\`pnpm --filter @iok/web exec playwright test --project=ops e2e/perf-phase2.ops.ts\`). Synthetic data
in the disposable e2e database; timings in milliseconds, measured by the test client through the
web app's same-origin forwarder (browser path), after one warm-up request.

**Environment:** ${env}.
These are observations on one development machine, not capacity figures for production.

**Workload (seeded in ${seedSeconds.toFixed(0)} s, all constraints and triggers active):**
${counts.persons} Persons (10% minors, 10% unknown age), ${counts.assignments} assignments (ended,
current and upcoming) across ${PROGRAMS} programs, ${counts.supervision} supervision rows,
${counts.documents} documents (one committed version each, 3 categories, one restricted),
${counts.qualifications} qualifications with revisions, 3 eligibility requirements. Database totals
including other e2e data: ${counts.all_persons} Persons, ${counts.all_assignments} assignments,
${counts.all_documents} documents.

**Scoped totals:** Owner directory ${total}; PROGRAM manager ${scopedTotal}; supervisor
${supervisedTotal} (filtered in SQL before counting).

| Actor | Operation | n | p50 | p95 | max |
| --- | --- | --- | --- | --- | --- |
${table}

## Query plans (EXPLAIN ANALYZE)

${plans.join('\n\n')}
`,
  );
});
