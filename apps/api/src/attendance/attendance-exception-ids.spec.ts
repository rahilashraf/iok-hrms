import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

/**
 * PR #56, OPEN-DECISIONS §0q item 1 and §0s: attendance exception ids are random UUIDv4 and the
 * table refuses any other form (`attendance_exceptions_id_check`). Every creation path goes
 * through `raiseException`, which uses `node:crypto` `randomUUID()`. A new insert path, an ORM
 * create, or a time-ordered generator in that function fails here before it can fail in PostgreSQL.
 */
describe('attendance exception identifiers', () => {
  const root = join(import.meta.dirname, '..');
  const files = sourceFiles(root).map((file) => ({
    file: relative(root, file),
    text: readFileSync(file, 'utf8'),
  }));

  // Plain, quoted or schema-qualified table names; INSERT and COPY.
  const writes = /(?:INSERT\s+INTO|COPY)\s+(?:"?public"?\.)?"?attendance_exceptions"?/gi;
  it('exceptions are created in exactly one place, with a random UUIDv4', () => {
    const inserts = files.filter((f) => f.text.match(writes) !== null);
    expect(inserts.map((f) => f.file)).toEqual(['attendance/attendance-exceptions.ts']);
    const writer = inserts[0]!.text;
    expect(writer.match(writes)).toHaveLength(1);
    expect(writer).toMatch(/VALUES \(\$\{randomUUID\(\)\}::uuid,/);
    expect(writer).not.toMatch(/\buuid7\s*\(|from '[^']*uuid7[^']*'|uuid\(7\)/);
    const orm = files.filter((f) =>
      /attendanceException(?:\.|\[['"`])(create|createMany|upsert|createManyAndReturn)\b/.test(
        f.text,
      ),
    );
    expect(orm.map((f) => f.file)).toEqual([]);
  });
});
