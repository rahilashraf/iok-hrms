import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

/**
 * `prisma/roles/database-roles.sql` as plain SQL for the `pg` driver (CI has no psql): the psql
 * meta-commands (`\set`, `\if`, `\else`, `\endif`) are dropped, `\g /dev/null` ends its statement
 * and the `:'owner_role'` / `:'app_role'` / `:'owner_window'` variables become literals. Everything
 * else, the single transaction and every closing check included, is sent unchanged.
 *
 * `ownerWindow` defaults to `open` because the test roles of {@link createTestRole} keep LOGIN and
 * a password for the whole spec; production runs the script with the window `closed` (R-TF3-3).
 */
export async function roleScript(
  ownerRole: string,
  appRole: string,
  ownerWindow: 'open' | 'closed' = 'open',
): Promise<string> {
  const source = await readFile('prisma/roles/database-roles.sql', 'utf8');
  const sql = source
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('\\'))
    .join('\n')
    .replaceAll(' \\g /dev/null', ';')
    .replaceAll(":'owner_role'", pg.escapeLiteral(ownerRole))
    .replaceAll(":'app_role'", pg.escapeLiteral(appRole))
    .replaceAll(":'owner_window'", pg.escapeLiteral(ownerWindow));
  if (/:'[a-z_]+'|:"[a-z_]+"|:\{\?|\\g /.test(sql)) {
    throw new Error('database-roles.sql uses psql syntax this test helper does not translate');
  }
  return sql;
}

/** The owner-run narrowing step of the pre-deploy command (plain SQL). */
export function runtimeNarrowingScript(): Promise<string> {
  return readFile('prisma/roles/runtime-narrowing.sql', 'utf8');
}

export interface TestRole {
  readonly name: string;
  connect(database: string): Promise<pg.Client>;
  /**
   * A connection URL with the current password, for code under test that takes a URL (the API's
   * PrismaService). In-process only: never printed, logged or passed on a command line.
   */
  url(database: string): string;
  /** A new random password, set by `admin` (a superuser), as an operator's recovery would. */
  resetPassword(admin: pg.Client): Promise<void>;
}

/**
 * A disposable LOGIN role with a random password that exists only in this process (never printed,
 * never on a command line). `admin` must be a superuser.
 */
export async function createTestRole(
  admin: pg.Client,
  name: string,
  server: URL,
): Promise<TestRole> {
  if (!/^iok_[a-z0-9_]{3,40}$/.test(name)) throw new Error(`unsafe test role name ${name}`);
  let password = randomBytes(24).toString('hex');
  await admin.query(`CREATE ROLE ${pg.escapeIdentifier(name)} LOGIN NOSUPERUSER`);
  await admin.query(
    `ALTER ROLE ${pg.escapeIdentifier(name)} PASSWORD ${pg.escapeLiteral(password)}`,
  );
  return {
    name,
    url(database: string) {
      const url = new URL(server);
      url.username = name;
      url.password = password;
      url.pathname = `/${database}`;
      url.search = '';
      return url.toString();
    },
    async resetPassword(superuser: pg.Client) {
      const next = randomBytes(24).toString('hex');
      await superuser.query(
        `ALTER ROLE ${pg.escapeIdentifier(name)} PASSWORD ${pg.escapeLiteral(next)}`,
      );
      password = next;
    },
    async connect(database: string) {
      const client = new pg.Client({
        host: server.hostname,
        port: Number(server.port || 5432),
        database,
        user: name,
        password,
      });
      await client.connect();
      return client;
    },
  };
}
