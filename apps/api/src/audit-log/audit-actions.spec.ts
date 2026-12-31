import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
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
 * C2-F (97-F4): every action built from a template literal, which the literal scan cannot see.
 * The values each template can produce are derived from the code itself (the call sites, the
 * ternary in the template, or the verb map it indexes), never typed out by hand, so a new call
 * site or verb is caught, and an entry whose template or source pattern no longer exists fails
 * (stale-entry detection) instead of silently vouching for nothing.
 */
interface DynamicAction {
  /** Path under src/, where the template is written. */
  readonly file: string;
  /** The template text between the backticks, exactly as written. */
  readonly template: string;
  /** Every action the template can produce, read from the file's source. */
  readonly derive: (source: string) => readonly string[];
}

/** The single match of `pattern` in `source`; zero or several matches fail the test. */
function single(source: string, pattern: RegExp, what: string): RegExpMatchArray {
  const matches = [...source.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))];
  if (matches.length !== 1) {
    throw new Error(`${what}: expected exactly one match, found ${matches.length}`);
  }
  return matches[0] as RegExpMatchArray;
}

/**
 * The string literals a `?:` chain can yield (each literal after `?` or `:`). A chain of n `?`
 * has n + 1 results, so a computed branch (one literal short) fails instead of being missed.
 */
function ternaryResults(expression: string): string[] {
  const results = [...expression.matchAll(/[?:]\s*'([a-z_]+)'/g)].map((m) => m[1] ?? '');
  const branches = (expression.match(/\?/g) ?? []).length;
  if (branches === 0 || results.length !== branches + 1) {
    throw new Error(`not a ternary of literals: ${expression}`);
  }
  return results;
}

/** The string values of `const <name> = { KEY: 'value', … } as const;`. */
function verbMapValues(source: string, name: string): string[] {
  const body = single(source, new RegExp(`const ${name} = \\{([^}]*)\\} as const;`), name)[1];
  const values = [...(body ?? '').matchAll(/:\s*'([a-z_]+)'/g)].map((m) => m[1] ?? '');
  if (values.length === 0) throw new Error(`${name}: no values`);
  return values;
}

/**
 * The literal leading arguments of every `this.<method>(tx, auth, '<a>'[, '<b>']…)` call. Every
 * call must pass literals there (a computed argument fails, rather than being skipped). Limit:
 * only calls written as `this.<method>(` are seen; an alias, a callback or a free function
 * recording the same template would not be, so keep audit calls in this form in these files.
 */
function callSiteLiterals(source: string, method: string, literals: 1 | 2): string[][] {
  const calls = source.split(`this.${method}(`).length - 1;
  const arg = String.raw`\s*'([a-z_]+)'\s*,`;
  const pattern = new RegExp(
    String.raw`this\.${method}\(\s*tx\s*,\s*auth\s*,${arg.repeat(literals)}`,
    'g',
  );
  const found = [...source.matchAll(pattern)].map((m) => m.slice(1, 1 + literals));
  if (calls === 0 || found.length !== calls) {
    throw new Error(`this.${method}(): ${calls} calls, ${found.length} with literal arguments`);
  }
  return found;
}

const STATUS_TEMPLATE =
  "organization.${subject}.${target === 'INACTIVE' ? 'deactivated' : 'reactivated'}";

/** `organization.${subject}.${verb}` and its status twin, from `record`/`recordStatus` calls. */
function organizationTemplates(file: string): DynamicAction[] {
  return [
    {
      file,
      template: 'organization.${subject}.${verb}',
      derive: (source) =>
        callSiteLiterals(source, 'record', 2).map(([s, v]) => `organization.${s}.${v}`),
    },
    {
      file,
      template: STATUS_TEMPLATE,
      derive: (source) =>
        callSiteLiterals(source, 'recordStatus', 1).flatMap(([s]) =>
          ternaryResults(STATUS_TEMPLATE).map((v) => `organization.${s}.${v}`),
        ),
    },
  ];
}

/** A template whose only placeholder is a `?:` chain of literals: the chain is the source. */
function ternaryTemplate(file: string, template: string): DynamicAction {
  const prefix = template.slice(0, template.indexOf('${'));
  return {
    file,
    template,
    derive: () => ternaryResults(template).map((v) => `${prefix}${v}`),
  };
}

const DYNAMIC_ACTIONS: readonly DynamicAction[] = [
  ...organizationTemplates('organization/structure.service.ts'),
  ...organizationTemplates('documents/document-config.service.ts'),
  ternaryTemplate(
    'kiosk/attendance-identities.service.ts',
    "attendance.pin.${op === 'unlock' ? 'unlocked' : op === 'suspend' ? 'suspended' : 'restored'}",
  ),
  ternaryTemplate(
    'kiosk/kiosk-devices.service.ts',
    "attendance.kiosk.${op === 'resume' ? 'resumed' : op === 'suspend' ? 'suspended' : 'revoked'}",
  ),
  {
    file: 'documents/documents.service.ts',
    template: 'workforce.document.${DECISION_VERB[input.decision]}',
    derive: (source) =>
      verbMapValues(source, 'DECISION_VERB').map((v) => `workforce.document.${v}`),
  },
  {
    file: 'documents/qualifications.service.ts',
    template: 'workforce.qualification.${VERB[input.decision]}',
    derive: (source) => verbMapValues(source, 'VERB').map((v) => `workforce.qualification.${v}`),
  },
  {
    file: 'documents/qualifications.service.ts',
    template: 'workforce.qualification.${verb}',
    derive: (source) =>
      callSiteLiterals(source, 'record', 1).map(([v]) => `workforce.qualification.${v}`),
  },
  {
    file: 'workforce/supervision.service.ts',
    template: 'workforce.supervision.${kind}',
    derive: (source) =>
      ternaryResults(single(source, /const kind = ([^;\n]*);/, 'supervision kind')[1] ?? '').map(
        (v) => `workforce.supervision.${v}`,
      ),
  },
];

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
  const tsFiles = files(SRC, '.ts').map((f) => [f, readFileSync(f, 'utf8')] as const);
  const tsSources = tsFiles.map(([, text]) => text);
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
    const known = new Set(DYNAMIC_ACTIONS.map((d) => `${d.file}\n${d.template}`));
    const found = new Set<string>();
    for (const [path, text] of tsFiles) {
      for (const m of text.matchAll(/`([a-z][a-z0-9_]*\.[^`]*\$\{[^`]*)`/g)) {
        const t = m[1] ?? '';
        if (prefixes.has(t.split('.')[0] ?? '')) found.add(`${relative(SRC, path)}\n${t}`);
      }
    }
    // A new template fails until it is listed; a listed one that is gone fails as stale.
    expect([...found].filter((t) => !known.has(t)).sort()).toEqual([]);
    expect([...known].filter((t) => !found.has(t)).sort()).toEqual([]);
    expect(known.size).toBe(DYNAMIC_ACTIONS.length);

    const sources = new Map(tsFiles.map(([path, text]) => [relative(SRC, path), text]));
    for (const d of DYNAMIC_ACTIONS) {
      const produced = d.derive(sources.get(d.file) ?? '');
      expect(produced.length, `${d.file}: ${d.template}`).toBeGreaterThan(0);
      const uncatalogued = produced.filter((a) => !catalogued.has(a));
      expect(uncatalogued, `${d.file}: ${d.template}`).toEqual([]);
    }
  });

  it('derives the template values from the code (C2-F self-check)', () => {
    const sources = new Map(tsFiles.map(([path, text]) => [relative(SRC, path), text]));
    const values = (file: string, template: string) =>
      DYNAMIC_ACTIONS.find((d) => d.file === file && d.template === template)?.derive(
        sources.get(file) ?? '',
      ) ?? [];
    // Spot checks against what the services are known to record today.
    expect(values('workforce/supervision.service.ts', 'workforce.supervision.${kind}')).toEqual([
      'workforce.supervision.ended',
      'workforce.supervision.cancelled',
    ]);
    expect(
      values('documents/qualifications.service.ts', 'workforce.qualification.${verb}'),
    ).toEqual([
      'workforce.qualification.added',
      'workforce.qualification.updated',
      'workforce.qualification.archived',
    ]);
    expect(
      new Set(values('documents/document-config.service.ts', 'organization.${subject}.${verb}')),
    ).toEqual(
      new Set([
        'organization.document_category.created',
        'organization.document_category.updated',
        'organization.qualification_type.created',
        'organization.qualification_type.updated',
        'organization.eligibility_requirement.created',
      ]),
    );
    // The helpers refuse what they cannot read, instead of yielding nothing.
    expect(() => callSiteLiterals('this.record(tx, auth, kind, row)', 'record', 1)).toThrow();
    expect(() => ternaryResults("op === 'x'")).toThrow();
    expect(() => ternaryResults("a ? 'x' : b ? computed : 'z'")).toThrow();
    expect(() => verbMapValues('const VERB = {} as const;', 'VERB')).toThrow();
    expect(() => single('a a', /a/, 'twice')).toThrow();
  });

  it('keeps the catalogue in plain code-point order (97-F9)', () => {
    expect([...AUDIT_ACTIONS]).toEqual([...AUDIT_ACTIONS].sort());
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
