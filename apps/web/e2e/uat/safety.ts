/**
 * Fail-closed checks for the local manual-UAT stack (docs/MANUAL-UAT-LOCAL.md).
 *
 * The UAT seed writes synthetic data through the real API. It may only ever target:
 * - a database that passes the integration-test guard (local host, `*_test` name, no Railway
 *   or production markers) AND whose name marks it as the UAT database (`..._uat_test`);
 * - an API and a web origin on the local machine (plain http on a loopback host).
 *
 * Pure functions with the environment passed in explicitly, so they are unit-tested
 * (`safety.test.ts`) and kept free of erasable-syntax-incompatible TypeScript, because Node runs
 * this file directly.
 */
import { checkTestDatabaseTarget } from '../../../api/scripts/test-database-guard.ts';

/** The UAT database name: lowercase, `iok_` prefix, ends in `_uat_test`. */
export const UAT_DATABASE_NAME = /^iok_[a-z0-9_]*uat_test$/;

/** Loopback host names only (WHATWG URL keeps the brackets of an IPv6 literal). */
const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** An environment (plain record: Next's typing makes NODE_ENV mandatory on NodeJS.ProcessEnv). */
export type Env = Readonly<Record<string, string | undefined>>;

export type Check = { readonly ok: true } | { readonly ok: false; readonly problems: string[] };

function result(problems: string[]): Check {
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/**
 * The database target: the shared test-database guard (with no extra allowed hosts: a container
 * host name is never accepted here), plus the UAT naming rule.
 */
export function checkUatDatabase(env: Env): Check {
  const { TEST_DATABASE_ALLOWED_HOSTS: _ignored, ...guardEnv } = env;
  const guard = checkTestDatabaseTarget(guardEnv as NodeJS.ProcessEnv);
  const problems = guard.ok ? [] : [...guard.problems];
  const raw = env.DATABASE_URL?.trim();
  if (raw) {
    try {
      const name = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''));
      if (!UAT_DATABASE_NAME.test(name)) {
        problems.push(`DATABASE_URL database "${name}" is not a UAT database (iok_*uat_test).`);
      }
    } catch {
      // The guard already reported an invalid URL.
    }
  }
  return result(problems);
}

/** A local origin: `http://<loopback host>:<port>` with nothing after it. */
export function checkLocalOrigin(variable: string, raw: string | undefined): Check {
  if (!raw?.trim()) return result([`${variable} is required.`]);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return result([`${variable} is not a valid URL.`]);
  }
  const problems: string[] = [];
  if (url.protocol !== 'http:') problems.push(`${variable} must use http:// (local only).`);
  if (!LOOPBACK_HOSTS.includes(url.hostname.toLowerCase())) {
    problems.push(`${variable} host "${url.hostname}" is not this machine (localhost only).`);
  }
  if (url.username || url.password) problems.push(`${variable} must not contain credentials.`);
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    problems.push(`${variable} must be an origin only (no path, query or fragment).`);
  }
  return result(problems);
}

/** Every check the seed needs before it touches anything. */
export function checkUatTargets(env: Env): Check {
  const problems: string[] = [];
  for (const check of [
    checkUatDatabase(env),
    checkLocalOrigin('UAT_API_ORIGIN', env.UAT_API_ORIGIN),
    checkLocalOrigin('UAT_WEB_ORIGIN', env.UAT_WEB_ORIGIN),
  ]) {
    if (!check.ok) problems.push(...check.problems);
  }
  return result(problems);
}

/**
 * Whether seeding may proceed on a database that already has `userCount` accounts. A fresh,
 * migrated UAT database has none; anything else needs an explicit reset first.
 */
export function seedDecision(userCount: number): Check {
  return userCount === 0
    ? { ok: true }
    : result([
        `The UAT database already has ${userCount} account(s). It is never reseeded in place: ` +
          'run `bash scripts/uat/uat.sh reseed` to drop and recreate the UAT database first.',
      ]);
}
