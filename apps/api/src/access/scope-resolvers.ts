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
 * A self-scoped grant covers only the actor's own resources. In Phase 1 that is the
 * actor's user account. Phase 2 extends it to the actor's own Person record (via
 * `users.person_id`); until then a person target is not covered.
 */
export class SelfScopeResolver implements ScopeResolver {
  readonly scope = 'SELF' as const;

  covers(_grant: EffectiveGrant, target: ResourceTarget, actor: AuthContext): Promise<boolean> {
    return Promise.resolve(target.type === 'user' && target.userId === actor.user.id);
  }
}

/** Resolvers active in Phase 1 (decision Q7). */
export const PHASE_1_SCOPE_RESOLVERS: readonly ScopeResolver[] = [
  new OrganizationScopeResolver(),
  new SelfScopeResolver(),
];
