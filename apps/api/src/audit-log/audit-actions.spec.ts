import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_ACTION_FORMAT, AUDIT_ACTIONS, PERMISSION_KEYS } from '@iok/contracts';
import { describe, expect, it } from 'vitest';

function files(dir: string, suffix: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : files(path, suffix);
    return path.endsWith(suffix) && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

const SRC = join(import.meta.dirname, '..');
const MIGRATIONS = join(import.meta.dirname, '../../prisma/migrations');
const catalogued = new Set<string>(AUDIT_ACTIONS);
const permissions = new Set<string>(PERMISSION_KEYS);

/**
 * Dotted literals that share an audit prefix but are not audit actions. Each is named here so a
 * new one is a deliberate decision, never a silent gap.
 */
const NOT_AUDIT_ACTIONS: ReadonlyMap<string, string> = new Map([
  ['attendance.day', 'read label in access.denied details (attendance-read.service.ts)'],
  ['attendance.day_list', 'read label in access.denied details (attendance-period.service.ts)'],
  ['attendance.timesheet', 'read label in access.denied details (attendance-period.service.ts)'],
  ['attendance.timesheets', 'read label in access.denied details (attendance-period.service.ts)'],
  ['access.reader', 'a property name quoted in a comment (people.service.ts)'],
  ['attendance.policies', 'permission resource column in a migration seed'],
  ['workforce.person', 'an audit subject type, quoted in a comment (audit.types.ts)'],
]);

/**
 * Actions built from a template literal, which the literal scan cannot see, with every value
 * the template can produce (each must be catalogued). A new template-built action fails the
 * guard below until it is listed here.
 */
const DYNAMIC_ACTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    // structure.service.ts, document-config.service.ts: `organization.${subject}.${verb}`
    'organization.${subject}.${verb}',
    ['program', 'position', 'work_location', 'document_category', 'qualification_type'].flatMap(
      (s) => ['created', 'updated'].map((v) => `organization.${s}.${v}`),
    ),
  ],
  [
    // structure.service.ts, document-config.service.ts: deactivate / reactivate
    "organization.${subject}.${target === 'INACTIVE' ? 'deactivated' : 'reactivated'}",
    ['program', 'position', 'work_location', 'document_category', 'qualification_type'].flatMap(
      (s) => ['deactivated', 'reactivated'].map((v) => `organization.${s}.${v}`),
    ),
  ],
  [
    "attendance.pin.${op === 'unlock' ? 'unlocked' : op === 'suspend' ? 'suspended' : 'restored'}",
    ['attendance.pin.unlocked', 'attendance.pin.suspended', 'attendance.pin.restored'],
  ],
  [
    "attendance.kiosk.${op === 'resume' ? 'resumed' : op === 'suspend' ? 'suspended' : 'revoked'}",
    ['attendance.kiosk.resumed', 'attendance.kiosk.suspended', 'attendance.kiosk.revoked'],
  ],
  [
    // documents.service.ts
    'workforce.document.${DECISION_VERB[input.decision]}',
    ['workforce.document.verified', 'workforce.document.rejected', 'workforce.document.revoked'],
  ],
  [
    // qualifications.service.ts
    'workforce.qualification.${VERB[input.decision]}',
    [
      'workforce.qualification.verified',
      'workforce.qualification.rejected',
      'workforce.qualification.revoked',
    ],
  ],
  [
    // qualifications.service.ts
    'workforce.qualification.${verb}',
    [
      'workforce.qualification.added',
      'workforce.qualification.updated',
      'workforce.qualification.archived',
    ],
  ],
  [
    'workforce.supervision.${kind}',
    [
      'workforce.supervision.created',
      'workforce.supervision.ended',
      'workforce.supervision.cancelled',
    ],
  ],
]);

/**
 * Every top-level area that records audit actions: those already catalogued plus any prefix
 * used by an `action: '<prefix>.…'` literal anywhere in the API. A new area therefore widens
 * the scan by itself (X-07: the scan once covered only auth, access, identity and organization).
 */
function auditPrefixes(sources: readonly string[]): Set<string> {
  const prefixes = new Set(AUDIT_ACTIONS.map((a) => a.split('.')[0] ?? ''));
  for (const text of sources) {
    for (const m of text.matchAll(/\baction:\s*'([a-z][a-z0-9_]*)\./g)) {
      if (m[1]) prefixes.add(m[1]);
    }
  }
  return prefixes;
}

describe('audit action catalogue', () => {
  const tsSources = files(SRC, '.ts').map((f) => readFileSync(f, 'utf8'));
  const sqlSources = files(MIGRATIONS, '.sql').map((f) => readFileSync(f, 'utf8'));
  const prefixes = auditPrefixes(tsSources);

  it('covers every area that records audit actions, not only the Phase 1 ones', () => {
    for (const area of ['auth', 'access', 'identity', 'organization', 'workforce']) {
      expect(prefixes).toContain(area);
    }
    for (const area of ['attendance', 'schedule', 'coverage']) expect(prefixes).toContain(area);
  });

  it('lists every action the API records (so the viewer can filter by it)', () => {
    const recorded = new Set<string>();
    const scan = (text: string, literal: RegExp) => {
      for (const m of text.matchAll(literal)) {
        const value = m[2];
        if (!value || !AUDIT_ACTION_FORMAT.test(value)) continue;
        if (!prefixes.has(value.split('.')[0] ?? '')) continue;
        // Permission keys share prefixes (`attendance.read`) but are not audit actions.
        if (permissions.has(value) || NOT_AUDIT_ACTIONS.has(value)) continue;
        // Structured log event names and subject types are not audit actions.
        if (/\b(?:event|type):\s*$/.test(m[1] ?? '')) continue;
        recorded.add(value);
      }
    };
    // `prefix` captures what precedes the literal on its line, to tell log events and subject
    // types apart from actions.
    for (const text of tsSources) scan(text, /([^\n'`]*)['`]([a-z][a-z0-9_.]*)['`]/g);
    for (const text of sqlSources) scan(text, /([^\n']*)'([a-z][a-z0-9_.]*)'/g);
    expect(recorded.size).toBeGreaterThan(150);
    const missing = [...recorded].filter((a) => !catalogued.has(a)).sort();
    expect(missing).toEqual([]);
  });

  it('lists every action built from a template, and knows every such template', () => {
    const templates = new Set<string>();
    for (const text of tsSources) {
      for (const m of text.matchAll(/`([a-z][a-z0-9_]*\.[^`]*\$\{[^`]*)`/g)) {
        const t = m[1] ?? '';
        if (prefixes.has(t.split('.')[0] ?? '')) templates.add(t);
      }
    }
    const unknown = [...templates].filter((t) => !DYNAMIC_ACTIONS.has(t));
    expect(unknown).toEqual([]);
    for (const values of DYNAMIC_ACTIONS.values()) {
      for (const action of values) expect(AUDIT_ACTIONS as readonly string[]).toContain(action);
    }
  });

  it('holds well-formed, unique actions', () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
    for (const a of AUDIT_ACTIONS) expect(a).toMatch(AUDIT_ACTION_FORMAT);
  });

  it('lists the organization actions built from a subject and a verb (Batch 2.1)', () => {
    // structure.service.ts records `organization.${subject}.${verb}`, which the scan above
    // cannot see; this keeps every combination catalogued.
    for (const subject of ['program', 'position', 'work_location']) {
      for (const verb of ['created', 'updated', 'deactivated', 'reactivated']) {
        expect(AUDIT_ACTIONS as readonly string[]).toContain(`organization.${subject}.${verb}`);
      }
    }
  });
});
