import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../auth/auth-context.js';
import type { EffectiveGrant, ResourceTarget, ScopeFacts } from './authorization.types.js';
import { AssignedPeopleScopeResolver, ProgramScopeResolver } from './scope-resolvers.js';

const actor = { user: { id: 'u1', personId: 'anchor' } } as unknown as AuthContext;
const grant = (
  scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE',
  scopeId: string | null,
): EffectiveGrant => ({
  grantId: 'g',
  roleId: 'r',
  roleKey: null,
  roleName: 'R',
  scopeType,
  scopeId,
  permissions: new Set(['workforce.read']),
});
const facts = (over: Partial<ScopeFacts> = {}): ScopeFacts => ({
  today: '2026-11-06',
  actorPersonId: 'anchor',
  actorPersonActive: true,
  activePrograms: new Set(['school']),
  programs: new Set(['school']),
  supervisors: new Set(['anchor']),
  ...over,
});
const person: ResourceTarget = { type: 'person', personId: 'p' };
const assignment: ResourceTarget = { type: 'assignment', assignmentId: 'a' };

describe('PROGRAM resolver (Batch 2.8)', () => {
  const r = new ProgramScopeResolver();
  it('covers its own active program, and people and assignments in it', async () => {
    expect(
      await r.covers(
        grant('PROGRAM', 'school'),
        { type: 'program', programId: 'school' },
        actor,
        facts(),
      ),
    ).toBe(true);
    expect(await r.covers(grant('PROGRAM', 'school'), person, actor, facts())).toBe(true);
    expect(await r.covers(grant('PROGRAM', 'school'), assignment, actor, facts())).toBe(true);
  });
  it('fails closed: other program, inactive program, no facts, no scope id, other targets', async () => {
    expect(
      await r.covers(
        grant('PROGRAM', 'school'),
        { type: 'program', programId: 'masjid' },
        actor,
        facts(),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('PROGRAM', 'school'),
        person,
        actor,
        facts({ programs: new Set(['masjid']) }),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('PROGRAM', 'school'),
        person,
        actor,
        facts({ activePrograms: new Set() }),
      ),
    ).toBe(false);
    expect(await r.covers(grant('PROGRAM', 'school'), person, actor)).toBe(false);
    expect(await r.covers(grant('PROGRAM', null), person, actor, facts())).toBe(false);
    expect(
      await r.covers(grant('PROGRAM', 'school'), { type: 'organization' }, actor, facts()),
    ).toBe(false);
    expect(
      await r.covers(grant('PROGRAM', 'school'), { type: 'user', userId: 'u1' }, actor, facts()),
    ).toBe(false);
  });
});

describe('ASSIGNED_PEOPLE resolver (Batch 2.8, P40)', () => {
  const r = new AssignedPeopleScopeResolver();
  it('covers what the live, active anchor currently supervises', async () => {
    expect(await r.covers(grant('ASSIGNED_PEOPLE', 'anchor'), person, actor, facts())).toBe(true);
    expect(await r.covers(grant('ASSIGNED_PEOPLE', 'anchor'), assignment, actor, facts())).toBe(
      true,
    );
  });
  it('fails closed: not supervising, stale or foreign anchor, inactive anchor, programs, no facts', async () => {
    expect(
      await r.covers(
        grant('ASSIGNED_PEOPLE', 'anchor'),
        person,
        actor,
        facts({ supervisors: new Set(['other']) }),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('ASSIGNED_PEOPLE', 'anchor'),
        person,
        actor,
        facts({ actorPersonId: 'relinked' }),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('ASSIGNED_PEOPLE', 'someone'),
        person,
        actor,
        facts({ supervisors: new Set(['someone']) }),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('ASSIGNED_PEOPLE', 'anchor'),
        person,
        actor,
        facts({ actorPersonActive: false }),
      ),
    ).toBe(false);
    expect(
      await r.covers(
        grant('ASSIGNED_PEOPLE', 'anchor'),
        { type: 'program', programId: 'school' },
        actor,
        facts(),
      ),
    ).toBe(false);
    expect(await r.covers(grant('ASSIGNED_PEOPLE', 'anchor'), person, actor)).toBe(false);
    expect(await r.covers(grant('ASSIGNED_PEOPLE', null), person, actor, facts())).toBe(false);
  });
});
