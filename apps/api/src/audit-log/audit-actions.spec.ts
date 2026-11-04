import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_ACTIONS, PERMISSION_KEYS } from '@iok/contracts';
import { describe, expect, it } from 'vitest';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('audit action catalogue', () => {
  it('lists every action the API records (so the viewer can filter by it)', () => {
    const recorded = new Set<string>();
    for (const file of sourceFiles(join(import.meta.dirname, '..'))) {
      for (const match of readFileSync(file, 'utf8').matchAll(
        /'((?:auth|access|identity|organization)\.[a-z_]+(?:\.[a-z_]+)*)'/g,
      )) {
        // Permission keys share the `organization.` prefix but are not audit actions.
        if (match[1] && !(PERMISSION_KEYS as readonly string[]).includes(match[1])) {
          recorded.add(match[1]);
        }
      }
    }
    expect(recorded.size).toBeGreaterThan(30);
    const missing = [...recorded].filter((a) => !(AUDIT_ACTIONS as readonly string[]).includes(a));
    expect(missing).toEqual([]);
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
