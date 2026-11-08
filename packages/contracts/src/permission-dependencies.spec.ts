import { describe, expect, it } from 'vitest';
import { PERMISSION_DEPENDENCIES, unmetPermissionDependencies } from './permissions.js';

describe('permission dependencies (B13-4)', () => {
  it('workforce.manage requires workforce.read', () => {
    expect(PERMISSION_DEPENDENCIES['workforce.manage']).toEqual(['workforce.read']);
    expect(unmetPermissionDependencies(['workforce.manage'])).toEqual([
      { permission: 'workforce.manage', requires: ['workforce.read'] },
    ]);
    expect(unmetPermissionDependencies(['workforce.manage', 'workforce.read'])).toEqual([]);
    expect(unmetPermissionDependencies(['workforce.read'])).toEqual([]);
    expect(unmetPermissionDependencies([])).toEqual([]);
  });
});
