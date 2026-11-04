import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_ACTIONS } from '@iok/contracts';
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
        /'((?:auth|access|identity)\.[a-z_]+(?:\.[a-z_]+)*)'/g,
      )) {
        if (match[1]) recorded.add(match[1]);
      }
    }
    expect(recorded.size).toBeGreaterThan(30);
    const missing = [...recorded].filter((a) => !(AUDIT_ACTIONS as readonly string[]).includes(a));
    expect(missing).toEqual([]);
  });
});
