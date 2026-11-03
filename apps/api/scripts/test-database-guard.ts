/**
 * Test-database safety guard.
 *
 * Runs BEFORE any integration-test database operation (Prisma migrations, test runs).
 * Integration tests create, change and remove data, so they may only ever target a
 * disposable, local test database. This validates the complete target, not just its name.
 *
 * Usage (exits non-zero and prints the reasons when the target is unsafe):
 *   node scripts/test-database-guard.ts && prisma migrate deploy && vitest run ...
 *
 * Kept dependency-free and limited to erasable TypeScript syntax so Node 24 can run it
 * directly, before anything else has been built or generated.
 */

/** Hosts accepted without configuration: the local machine only (local PostgreSQL, CI service). */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '::1'];

/**
 * Known production / hosted targets. Always rejected, even if listed in
 * TEST_DATABASE_ALLOWED_HOSTS. Railway is the project's deployment platform.
 */
export const DENIED_HOST_SUFFIXES: readonly string[] = [
  '.railway.app',
  '.railway.internal',
  '.rlwy.net',
];

/**
 * Connection-string parameters that can redirect a connection to a different server or
 * database than the URL's host and path (libpq / node-postgres). Rejected outright.
 */
export const REDIRECTING_PARAMETERS: readonly string[] = ['host', 'hostaddr', 'dbname', 'service'];

/** Environment variables whose production-like value means "not a test environment". */
export const ENVIRONMENT_NAME_VARIABLES: readonly string[] = [
  'NODE_ENV',
  'APP_ENV',
  'RAILWAY_ENVIRONMENT_NAME',
  'RAILWAY_ENVIRONMENT',
];

/** Present only when running on Railway. Integration tests never run there. */
export const RAILWAY_RUNTIME_VARIABLES: readonly string[] = [
  'RAILWAY_PROJECT_ID',
  'RAILWAY_ENVIRONMENT_ID',
  'RAILWAY_SERVICE_ID',
];

/** Database names must be simple identifiers ending in `_test`. */
const TEST_DATABASE_NAME = /^[a-z][a-z0-9_]*_test$/;
const PRODUCTION_LIKE = /^(prod|production|live)$/i;

export interface DatabaseTargetSummary {
  readonly variable: string;
  readonly host: string;
  readonly port: string;
  readonly database: string;
}

export type GuardResult =
  | { readonly ok: true; readonly targets: readonly DatabaseTargetSummary[] }
  | { readonly ok: false; readonly problems: readonly string[] };

function normalizeHost(hostname: string): string {
  // WHATWG URL keeps brackets around IPv6 literals: "[::1]" -> "::1".
  return hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

function parseAllowedHosts(raw: string | undefined): string[] {
  const extra = (raw ?? '')
    .split(',')
    .map((h) => normalizeHost(h.trim()))
    .filter((h) => h !== '');
  return [...DEFAULT_ALLOWED_HOSTS, ...extra];
}

function isDeniedHost(host: string): boolean {
  return DENIED_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

/** Validate one connection URL. Problems never include passwords. */
function checkUrl(
  variable: string,
  raw: string,
  allowedHosts: readonly string[],
  problems: string[],
): DatabaseTargetSummary | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${variable} is not a valid URL.`);
    return undefined;
  }

  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    problems.push(`${variable} must use the postgresql:// scheme.`);
    return undefined;
  }

  const host = normalizeHost(url.hostname);
  let database = '';
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    problems.push(`${variable} has an invalid database name encoding.`);
  }
  const summary: DatabaseTargetSummary = {
    variable,
    host: host || '(none)',
    port: url.port || '5432',
    database: database || '(none)',
  };
  const before = problems.length;

  if (host === '') {
    problems.push(
      `${variable} must name a host explicitly (socket/default hosts are not allowed).`,
    );
  } else if (isDeniedHost(host)) {
    problems.push(`${variable} host "${host}" is a known production/hosted database target.`);
  } else if (!allowedHosts.includes(host)) {
    problems.push(
      `${variable} host "${host}" is not a local test host. Allowed: ${allowedHosts.join(', ')} ` +
        '(add container hostnames with TEST_DATABASE_ALLOWED_HOSTS).',
    );
  }

  if (!TEST_DATABASE_NAME.test(database)) {
    problems.push(
      `${variable} database "${summary.database}" must be a lowercase name ending in "_test".`,
    );
  }

  for (const key of url.searchParams.keys()) {
    if (REDIRECTING_PARAMETERS.includes(key.toLowerCase())) {
      problems.push(
        `${variable} must not contain the "${key}" parameter (it can redirect the target).`,
      );
    }
  }

  return problems.length === before ? summary : undefined;
}

/**
 * Decide whether the environment points at a safe, disposable test database.
 * Pure function: takes the environment explicitly so it is easy to test.
 */
export function checkTestDatabaseTarget(env: NodeJS.ProcessEnv): GuardResult {
  const problems: string[] = [];

  for (const name of ENVIRONMENT_NAME_VARIABLES) {
    const value = env[name]?.trim();
    if (value && PRODUCTION_LIKE.test(value)) {
      problems.push(`${name}=${value} is a production environment; integration tests are refused.`);
    }
  }

  for (const name of RAILWAY_RUNTIME_VARIABLES) {
    if (env[name]) {
      problems.push(`${name} is set: integration tests never run on a Railway deployment.`);
    }
  }

  const allowedHosts = parseAllowedHosts(env.TEST_DATABASE_ALLOWED_HOSTS);
  const targets: DatabaseTargetSummary[] = [];

  const primary = env.DATABASE_URL?.trim();
  if (!primary) {
    problems.push('DATABASE_URL is required and must point at a local *_test database.');
  } else {
    const summary = checkUrl('DATABASE_URL', primary, allowedHosts, problems);
    if (summary) targets.push(summary);
  }

  // Prisma may also connect to a shadow database; it must be equally disposable.
  const shadow = env.SHADOW_DATABASE_URL?.trim();
  if (shadow) {
    const summary = checkUrl('SHADOW_DATABASE_URL', shadow, allowedHosts, problems);
    if (summary) targets.push(summary);
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, targets };
}

/** Throwing variant for programmatic callers (e.g. the Vitest global setup). */
export class UnsafeTestDatabaseError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      'Refusing to use this database for integration tests:\n' +
        problems.map((p) => `  - ${p}`).join('\n') +
        '\nSee docs/LOCAL-SETUP.md ("Integration tests").',
    );
    this.name = 'UnsafeTestDatabaseError';
    this.problems = problems;
  }
}

export function assertSafeTestDatabase(env: NodeJS.ProcessEnv = process.env): void {
  const result = checkTestDatabaseTarget(env);
  if (!result.ok) throw new UnsafeTestDatabaseError(result.problems);
}

/** CLI entry point: exit code 0 when safe, 1 (with reasons on stderr) when not. */
function main(): void {
  const result = checkTestDatabaseTarget(process.env);
  if (!result.ok) {
    process.stderr.write(`${new UnsafeTestDatabaseError(result.problems).message}\n`);
    process.exit(1);
  }
  const described = result.targets
    .map((t) => `${t.variable} -> ${t.host}:${t.port}/${t.database}`)
    .join(', ');
  process.stdout.write(`Test database guard passed (${described}).\n`);
}

if (import.meta.main) {
  main();
}
