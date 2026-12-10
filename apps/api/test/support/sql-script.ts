import type pg from 'pg';

/**
 * Split a SQL script into statements the way psql would send them: on semicolons outside quoted
 * strings, quoted identifiers, dollar-quoted bodies and comments. Test fixtures only.
 */
export function splitSql(script: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  while (i < script.length) {
    const rest = script.slice(i);
    if (rest.startsWith('--')) {
      const end = script.indexOf('\n', i);
      i = end < 0 ? script.length : end + 1;
      continue;
    }
    const ch = script[i]!;
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      for (;;) {
        j = script.indexOf(ch, j);
        if (j < 0) throw new Error('unterminated quoted text in SQL script');
        if (script[j + 1] === ch) j += 2;
        else break;
      }
      current += script.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(rest);
    if (dollar) {
      const tag = dollar[0];
      const end = script.indexOf(tag, i + tag.length);
      if (end < 0) throw new Error('unterminated dollar-quoted body in SQL script');
      current += script.slice(i, end + tag.length);
      i = end + tag.length;
      continue;
    }
    if (ch === ';') {
      if (current.trim()) statements.push(`${current.trim()};`);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

/** The outcome of {@link runStatements}: psql with ON_ERROR_STOP=1. */
export interface ScriptOutcome {
  readonly ok: boolean;
  readonly error?: pg.DatabaseError;
}

/**
 * Run statements one by one, as `psql -v ON_ERROR_STOP=1` does: the first error stops the script
 * and an open transaction is rolled back (psql's connection would end).
 */
export async function runStatements(
  client: pg.Client,
  statements: readonly string[],
): Promise<ScriptOutcome> {
  for (const statement of statements) {
    try {
      await client.query(statement);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      return { ok: false, error: error as pg.DatabaseError };
    }
  }
  return { ok: true };
}

/** Every text value as PostgreSQL prints it (no JavaScript parsing of dates, booleans, numbers). */
const asText = { getTypeParser: () => (value: string) => value };

/**
 * The output of `psql -qAt` for the statements, with lines joined by a space: one line per row,
 * columns separated by `|`, NULL printed as an empty string.
 */
export async function psqlOutput(
  client: pg.Client,
  statements: readonly string[],
): Promise<string> {
  const lines: string[] = [];
  for (const text of statements) {
    const result = await client.query<(string | null)[]>({ text, rowMode: 'array', types: asText });
    for (const row of result.rows) lines.push(row.map((v) => v ?? '').join('|'));
  }
  return lines.join(' ');
}

/** The full text psql prints for an error: message, detail, hint and context. */
export function errorText(error: pg.DatabaseError | undefined): string {
  if (!error) return '';
  return [error.message, error.detail, error.hint, error.where].filter(Boolean).join('\n');
}
