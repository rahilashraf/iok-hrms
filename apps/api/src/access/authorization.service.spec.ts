import type { ScopeType } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import type { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { ManualClock } from '../common/clock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AuthorizationService } from './authorization.service.js';
import type { EffectiveGrant, ResourceTarget } from './authorization.types.js';
import { PHASE_1_SCOPE_RESOLVERS } from './scope-resolvers.js';

const service = new AuthorizationService(
  {} as PrismaService,
  {} as AuditService,
  new ManualClock(),
  PHASE_1_SCOPE_RESOLVERS,
);

const me = { user: { id: 'user-me', email: 'me@example.org', displayName: 'Me' } } as AuthContext;

function grant(scopeType: ScopeType, permissions: string[]): EffectiveGrant {
  return {
    grantId: `g-${scopeType}`,
    roleId: 'r',
    roleKey: null,
    roleName: 'Role',
    scopeType,
    scopeId: scopeType === 'ORGANIZATION' || scopeType === 'SELF' ? null : 'unit-1',
    permissions: new Set(permissions),
  };
}

const targets: Record<string, ResourceTarget> = {
  organization: { type: 'organization' },
  ownUser: { type: 'user', userId: 'user-me' },
  otherUser: { type: 'user', userId: 'user-other' },
  department: { type: 'department', departmentId: 'unit-1' },
  person: { type: 'person', personId: 'person-1' },
};

async function covers(grants: EffectiveGrant[], target: keyof typeof targets) {
  return service.grantsCover(grants, me, 'grants.read', targets[target] as ResourceTarget);
}

describe('AuthorizationService.grantsCover', () => {
  it('ORGANIZATION grants cover every target', async () => {
    const grants = [grant('ORGANIZATION', ['grants.read'])];
    for (const target of Object.keys(targets)) expect(await covers(grants, target)).toBe(true);
  });

  it('SELF grants cover only the actor’s own account', async () => {
    const grants = [grant('SELF', ['grants.read'])];
    expect(await covers(grants, 'ownUser')).toBe(true);
    for (const target of ['organization', 'otherUser', 'department', 'person']) {
      expect(await covers(grants, target)).toBe(false);
    }
  });

  it.each(['DEPARTMENT', 'PROGRAM', 'ASSIGNED_PEOPLE'] as const)(
    'unsupported %s grants cover nothing, never organisation-wide (fail closed)',
    async (scope) => {
      const grants = [grant(scope, ['grants.read'])];
      for (const target of Object.keys(targets)) expect(await covers(grants, target)).toBe(false);
    },
  );

  it('requires the permission itself, whatever the scope', async () => {
    expect(await covers([grant('ORGANIZATION', ['roles.read'])], 'organization')).toBe(false);
    expect(await covers([], 'organization')).toBe(false);
  });

  it('combines grants: any covering grant is enough', async () => {
    const grants = [grant('DEPARTMENT', ['grants.read']), grant('SELF', ['grants.read'])];
    expect(await covers(grants, 'ownUser')).toBe(true);
    expect(await covers(grants, 'otherUser')).toBe(false);
  });
});
