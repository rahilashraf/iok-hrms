import type { AuthContext } from '../auth/auth-context.js';
import type { EffectiveGrant, ResourceTarget, ScopeResolver } from './authorization.types.js';

/** IOK is a single organisation: an organisation-level grant covers every resource in it. */
export class OrganizationScopeResolver implements ScopeResolver {
  readonly scope = 'ORGANIZATION' as const;

  covers(_grant: EffectiveGrant, _target: ResourceTarget): Promise<boolean> {
    return Promise.resolve(true);
  }
}

/**
 * A self-scoped grant covers only the actor's own resources: the actor's user account
 * (Phase 1) and, from Phase 2 Batch 2.5, the Person the account is explicitly linked to
 * (`users.person_id`, carried as `actor.user.personId`). Nothing else identifies the actor's
 * Person: no email, name or contact match. An unlinked account covers no Person.
 */
export class SelfScopeResolver implements ScopeResolver {
  readonly scope = 'SELF' as const;

  covers(_grant: EffectiveGrant, target: ResourceTarget, actor: AuthContext): Promise<boolean> {
    if (target.type === 'user') return Promise.resolve(target.userId === actor.user.id);
    if (target.type === 'person') {
      const own = actor.user.personId;
      return Promise.resolve(typeof own === 'string' && own === target.personId);
    }
    return Promise.resolve(false);
  }
}

/** Resolvers active in Phase 1 (decision Q7). */
export const PHASE_1_SCOPE_RESOLVERS: readonly ScopeResolver[] = [
  new OrganizationScopeResolver(),
  new SelfScopeResolver(),
];
