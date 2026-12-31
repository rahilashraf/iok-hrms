// Duration-balanced CI shards for the API integration suite and the browser suite (docs/CI.md).
//
//   node scripts/ci/test-shards.mjs list <suite> <shard>
//       prints the files of shard <shard> (1-based) of <suite>, one per line, relative to the
//       suite's package directory (apps/api or apps/web).
//   node scripts/ci/test-shards.mjs check <suite>
//       fails unless every test file of <suite> is in exactly one shard and no shard is empty;
//       prints each shard's files and estimated time.
//   node scripts/ci/test-shards.mjs check-workflow <workflow.yml>
//       fails unless the workflow's shard matrices list exactly shards 1..N of each suite.
//   node scripts/ci/test-shards.mjs verify <suite> <shard> <report.json>
//       fails unless the JSON report (Vitest or Playwright) shows that the shard ran exactly
//       its assigned files, none twice, and that none of them failed.
//   node scripts/ci/test-shards.mjs --self-test
//
// <suite> is `integration` or `e2e`. Shard sizes come from scripts/ci/test-shard-timings.json,
// which holds measured per-file durations. Assignment is deterministic longest-processing-time
// first: files sorted by estimate (descending, then by path) each go to the shard with the least
// estimated time so far (lowest shard number on a tie). The timings only affect balance, never
// membership: the file list always comes from the file system, a file with no measurement gets
// the median estimate, and a measurement for a file that no longer exists is ignored (both are
// reported by `check`). Node built-ins only, so it runs before `pnpm install`.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG_PATH = join(REPO, 'scripts/ci/test-shard-timings.json');
const SUITES = ['integration', 'e2e'];

/** Matrix job of each suite in .github/workflows/ci.yml. */
const WORKFLOW_JOBS = { integration: 'integration-shard', e2e: 'e2e-shard' };

function fail(message) {
  process.stderr.write(`test-shards: ${message}\n`);
  process.exit(1);
}

export function loadConfig(path = CONFIG_PATH) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  for (const suite of SUITES) {
    const s = config[suite];
    if (!s) throw new Error(`no "${suite}" entry in ${path}`);
    if (!Number.isInteger(s.shards) || s.shards < 1) throw new Error(`${suite}: bad shard count`);
    for (const key of ['root', 'dir', 'suffix']) {
      if (typeof s[key] !== 'string' || s[key] === '') throw new Error(`${suite}: bad ${key}`);
    }
    for (const [file, ms] of Object.entries(s.timings ?? {})) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error(`${suite}: bad timing for ${file}`);
    }
  }
  return config;
}

/** Every test file of the suite, relative to its package directory, with `/` separators. */
export function discover(suiteConfig, repo = REPO) {
  const root = join(repo, suiteConfig.root);
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(suiteConfig.suffix)) {
        found.push(relative(root, full).split(sep).join('/'));
      }
    }
  };
  walk(join(root, suiteConfig.dir));
  return found.sort();
}

function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Deterministic LPT assignment of `files` to `shards` shards. */
export function plan(files, timings, shards) {
  const fallback = median(Object.values(timings));
  const estimate = (f) => (Object.hasOwn(timings, f) ? timings[f] : fallback);
  const ordered = [...files].sort((a, b) => estimate(b) - estimate(a) || (a < b ? -1 : 1));
  const result = Array.from({ length: shards }, () => ({ files: [], estimateMs: 0 }));
  for (const file of ordered) {
    let target = result[0];
    for (const shard of result) if (shard.estimateMs < target.estimateMs) target = shard;
    target.files.push(file);
    target.estimateMs += estimate(file);
  }
  for (const shard of result) shard.files.sort();
  return {
    shards: result,
    unmeasured: files.filter((f) => !Object.hasOwn(timings, f)),
    stale: Object.keys(timings).filter((f) => !files.includes(f)),
  };
}

/** Problems with a plan: a file missing, duplicated or unknown, or an empty shard. */
export function partitionProblems(files, shards) {
  const problems = [];
  const seen = new Map();
  shards.forEach((shard, i) => {
    if (shard.files.length === 0) problems.push(`shard ${i + 1} is empty`);
    for (const f of shard.files) seen.set(f, [...(seen.get(f) ?? []), i + 1]);
  });
  for (const f of files) {
    const where = seen.get(f) ?? [];
    if (where.length === 0) problems.push(`${f} is in no shard`);
    if (where.length > 1) problems.push(`${f} is in shards ${where.join(', ')}`);
  }
  for (const f of seen.keys()) if (!files.includes(f)) problems.push(`${f} is not a test file`);
  return problems;
}

function parseShard(raw, total) {
  const n = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw ?? '') || n > total) fail(`shard must be 1..${total}, got ${raw}`);
  return n;
}

function suiteOf(raw) {
  if (!SUITES.includes(raw)) fail(`suite must be one of ${SUITES.join(', ')}, got ${raw}`);
  return raw;
}

/**
 * Files a JSON report says were run, relative to the suite's package directory, with their
 * outcome. Vitest: `testResults[].name` (absolute path) and `.status`. Playwright:
 * `suites[].file` (relative to testDir) and every test's `status` ("expected" or "skipped" pass).
 */
export function reportedFiles(report, suiteConfig, repo = REPO) {
  const root = join(repo, suiteConfig.root);
  const out = [];
  if (Array.isArray(report.testResults)) {
    for (const r of report.testResults) {
      out.push({
        file: relative(root, r.name).split(sep).join('/'),
        ok: r.status === 'passed' || r.status === 'skipped',
      });
    }
    return out;
  }
  if (Array.isArray(report.suites)) {
    const testsOk = (suite) =>
      (suite.specs ?? []).every((spec) =>
        (spec.tests ?? []).every((t) => t.status === 'expected' || t.status === 'skipped'),
      ) && (suite.suites ?? []).every(testsOk);
    for (const s of report.suites) {
      out.push({ file: `${suiteConfig.dir}/${s.file}`, ok: testsOk(s) });
    }
    if ((report.errors ?? []).length > 0) out.push({ file: '(report errors)', ok: false });
    return out;
  }
  throw new Error('not a Vitest or Playwright JSON report');
}

export function verifyProblems(assigned, reported) {
  const problems = [];
  const counts = new Map();
  for (const r of reported) {
    counts.set(r.file, (counts.get(r.file) ?? 0) + 1);
    if (!r.ok) problems.push(`${r.file} did not pass`);
  }
  for (const f of assigned) if (!counts.has(f)) problems.push(`${f} was assigned but not run`);
  for (const [f, n] of counts) {
    if (!assigned.includes(f)) problems.push(`${f} was run but not assigned to this shard`);
    if (n > 1) problems.push(`${f} was run ${n} times`);
  }
  return problems;
}

/** Shard numbers listed by `shard: [...]` in the given job's matrix, or null. */
export function workflowMatrix(workflowText, job) {
  const lines = workflowText.split('\n');
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length && !/^ {2}\S/.test(lines[i]); i++) {
    const m = /^\s+shard: \[([0-9, ]+)\]\s*$/.exec(lines[i]);
    if (m) return m[1].split(',').map((x) => Number(x.trim()));
  }
  return null;
}

function describe(suite, suiteConfig, result) {
  const lines = [`${suite}: ${result.shards.length} shards`];
  result.shards.forEach((shard, i) => {
    const digest = createHash('sha256').update(shard.files.join('\n')).digest('hex').slice(0, 12);
    lines.push(
      `  shard ${i + 1}: ${shard.files.length} files, estimate ${(shard.estimateMs / 1000).toFixed(0)} s, list ${digest}`,
    );
  });
  if (result.unmeasured.length) {
    lines.push(`  no measurement (median estimate used): ${result.unmeasured.join(', ')}`);
  }
  if (result.stale.length)
    lines.push(`  measured but no longer present: ${result.stale.join(', ')}`);
  return lines.join('\n');
}

function planFor(suite) {
  const config = loadConfig();
  const suiteConfig = config[suite];
  const files = discover(suiteConfig);
  if (files.length === 0) fail(`${suite}: no test files found`);
  return { suiteConfig, files, result: plan(files, suiteConfig.timings ?? {}, suiteConfig.shards) };
}

function selfTest() {
  const assert = (cond, message) => {
    if (!cond) fail(`self-test: ${message}`);
  };
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const timings = { a: 70, b: 60, c: 50, d: 40, e: 30, f: 20, z: 999 };
  const p = plan(files, timings, 3);
  assert(partitionProblems(files, p.shards).length === 0, 'plan is a partition');
  assert(p.unmeasured.join() === 'g' && p.stale.join() === 'z', 'unmeasured and stale reported');
  assert(JSON.stringify(plan(files, timings, 3)) === JSON.stringify(p), 'plan is deterministic');
  const loads = p.shards.map((s) => s.estimateMs);
  assert(Math.max(...loads) - Math.min(...loads) <= 70, 'loads are balanced');
  const single = plan(files, timings, 1);
  assert(single.shards[0].files.length === files.length, 'one shard holds every file');
  const tooMany = plan(['a'], {}, 2);
  assert(partitionProblems(['a'], tooMany.shards).includes('shard 2 is empty'), 'empty shard');
  const dup = [{ files: ['a', 'b'] }, { files: ['b', 'x'] }];
  const dupProblems = partitionProblems(['a', 'b', 'c'], dup);
  assert(dupProblems.includes('b is in shards 1, 2'), 'duplicate detected');
  assert(dupProblems.includes('c is in no shard'), 'omission detected');
  assert(dupProblems.includes('x is not a test file'), 'unknown file detected');
  const ok = [
    { file: 'a', ok: true },
    { file: 'b', ok: true },
  ];
  assert(verifyProblems(['a', 'b'], ok).length === 0, 'verify accepts exact run');
  assert(verifyProblems(['a', 'b', 'c'], ok).includes('c was assigned but not run'), 'not run');
  assert(
    verifyProblems(['a'], ok).includes('b was run but not assigned to this shard'),
    'extra run',
  );
  assert(
    verifyProblems(['a', 'b'], [...ok, { file: 'a', ok: true }]).includes('a was run 2 times'),
    'run twice',
  );
  assert(
    verifyProblems(['a', 'b'], [ok[0], { file: 'b', ok: false }]).includes('b did not pass'),
    'failure detected',
  );
  const suiteConfig = { root: 'apps/api', dir: 'test', suffix: '.int-spec.ts' };
  const vitest = {
    testResults: [
      { name: join(REPO, 'apps/api/test/a.int-spec.ts'), status: 'passed' },
      { name: join(REPO, 'apps/api/test/b.int-spec.ts'), status: 'failed' },
    ],
  };
  const v = reportedFiles(vitest, suiteConfig);
  assert(v[0].file === 'test/a.int-spec.ts' && v[0].ok && !v[1].ok, 'vitest report parsed');
  const pw = {
    suites: [
      { file: 'a.e2e.ts', specs: [{ tests: [{ status: 'expected' }] }] },
      { file: 'b.e2e.ts', specs: [], suites: [{ specs: [{ tests: [{ status: 'unexpected' }] }] }] },
    ],
    errors: [],
  };
  const w = reportedFiles(pw, { root: 'apps/web', dir: 'e2e', suffix: '.e2e.ts' });
  assert(w[0].file === 'e2e/a.e2e.ts' && w[0].ok && !w[1].ok, 'playwright report parsed');
  const yml =
    '  integration-shard:\n    strategy:\n      matrix:\n        shard: [1, 2, 3]\n  next:\n';
  assert(workflowMatrix(yml, 'integration-shard').join() === '1,2,3', 'workflow matrix parsed');
  assert(workflowMatrix(yml, 'next') === null, 'missing matrix detected');
  process.stdout.write('test-shards self-test: all checks passed\n');
}

function main(argv) {
  const [command, ...args] = argv;
  switch (command) {
    case 'list': {
      const suite = suiteOf(args[0]);
      const { suiteConfig, result } = planFor(suite);
      const shard = parseShard(args[1], suiteConfig.shards);
      process.stdout.write(`${result.shards[shard - 1].files.join('\n')}\n`);
      return;
    }
    case 'check': {
      const suite = suiteOf(args[0]);
      const { suiteConfig, files, result } = planFor(suite);
      process.stdout.write(`${describe(suite, suiteConfig, result)}\n`);
      const problems = partitionProblems(files, result.shards);
      if (problems.length) fail(`${suite} shards are not a partition:\n  ${problems.join('\n  ')}`);
      process.stdout.write(`${suite}: ${files.length} files, each in exactly one shard\n`);
      return;
    }
    case 'check-workflow': {
      if (!args[0]) fail('workflow path required');
      const text = readFileSync(args[0], 'utf8');
      const config = loadConfig();
      for (const suite of SUITES) {
        const expected = Array.from({ length: config[suite].shards }, (_, i) => i + 1);
        const actual = workflowMatrix(text, WORKFLOW_JOBS[suite]);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          fail(
            `job ${WORKFLOW_JOBS[suite]} must run shards [${expected.join(', ')}], found ${JSON.stringify(actual)}`,
          );
        }
      }
      process.stdout.write('workflow shard matrices match scripts/ci/test-shard-timings.json\n');
      return;
    }
    case 'verify': {
      const suite = suiteOf(args[0]);
      const { suiteConfig, result } = planFor(suite);
      const shard = parseShard(args[1], suiteConfig.shards);
      if (!args[2]) fail('report path required');
      const assigned = result.shards[shard - 1].files;
      const reported = reportedFiles(JSON.parse(readFileSync(args[2], 'utf8')), suiteConfig);
      const problems = verifyProblems(assigned, reported);
      if (problems.length) fail(`${suite} shard ${shard}:\n  ${problems.join('\n  ')}`);
      process.stdout.write(
        `${suite} shard ${shard}: ran exactly its ${assigned.length} assigned files, all passed\n`,
      );
      return;
    }
    case '--self-test':
      selfTest();
      return;
    default:
      fail('usage: test-shards.mjs list|check|check-workflow|verify|--self-test ...');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
