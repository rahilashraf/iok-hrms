import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPEN_WORK_GUARDS } from '../common/errors/database-guard.js';
import { GUARD_CONFLICTS } from './supervision.service.js';

/**
 * The API answers a database guard refusal with `409` only when the trigger's message matches
 * exactly (`isDatabaseGuardRefusal`). Pin every mapped message to a `RAISE EXCEPTION` in the
 * Batch 2.7 migration, so a reworded trigger cannot silently turn a clear `409` into a `500`.
 */
const migration = readFileSync(
  resolve(
    import.meta.dirname,
    '../../prisma/migrations/20261109120000_supervision_oversight/migration.sql',
  ),
  'utf8',
);
const raised = new Set(
  [...migration.matchAll(/RAISE EXCEPTION '((?:[^']|'')+)'/g)].map((m) =>
    m[1]!.replaceAll("''", "'"),
  ),
);

describe('supervision guard messages', () => {
  it('every mapped message is raised verbatim by the migration', () => {
    for (const message of Object.keys(GUARD_CONFLICTS)) expect(raised).toContain(message);
  });

  it('the new "today"-dependent deactivation guards are recognized for the midnight retry', () => {
    expect(OPEN_WORK_GUARDS.program).toContain('program has current or upcoming oversight');
    expect(OPEN_WORK_GUARDS.person).toContain(
      'person has current or upcoming supervision or oversight',
    );
    expect(raised).toContain('program has current or upcoming oversight');
    expect(raised).toContain('person has current or upcoming supervision or oversight');
  });

  it('every API detail is a plain sentence without identifiers', () => {
    for (const detail of Object.values(GUARD_CONFLICTS)) {
      expect(detail).toMatch(/^[A-Z].*\.$/);
      expect(detail).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    }
  });
});
