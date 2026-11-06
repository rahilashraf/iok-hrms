import type { AuthContext } from '../auth/auth-context.js';
import type {
  EffectiveGrant,
  ResourceTarget,
  ScopeFacts,
  ScopeResolver,
} from './authorization.types.js';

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
 * Person: no email, name or contact match. An unlinked account covers no Person. Workforce
 * routes other than `/me/*` ignore SELF grants entirely (Batch 2.5 decision).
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

/**
 * PROGRAM (Phase 2, Batch 2.8; ARCHITECTURE §8.2, P22): the grant's `scope_id` is an ACTIVE
 * program. It covers that program, a Person with a current or upcoming ACTIVE assignment in it,
 * and such an assignment. Ended and cancelled assignments are covered by nothing but the
 * organization (from the day after the inclusive end date). Program oversight never counts.
 */
export class ProgramScopeResolver implements ScopeResolver {
  readonly scope = 'PROGRAM' as const;
  readonly needsFacts = true;

  covers(
    grant: EffectiveGrant,
    target: ResourceTarget,
    _actor: AuthContext,
    facts?: ScopeFacts,
  ): Promise<boolean> {
    const program = grant.scopeId;
    if (!program || !facts || !facts.activePrograms.has(program)) return Promise.resolve(false);
    if (target.type === 'program') return Promise.resolve(target.programId === program);
    if (target.type === 'person' || target.type === 'assignment') {
      return Promise.resolve(facts.programs.has(program));
    }
    return Promise.resolve(false);
  }
}

/**
 * ASSIGNED_PEOPLE (Phase 2, Batch 2.8; ARCHITECTURE §8.2, P40): the grant's `scope_id` must be
 * the grantee's own linked Person, re-read now and ACTIVE; any other anchor covers nothing. It
 * covers a Person or assignment the anchor currently supervises (started, not ended, not
 * cancelled): assignment supervision covers that current or upcoming assignment; general
 * supervision covers the Person and all their current or upcoming assignments. Never a
 * program, and never anything through program oversight.
 */
export class AssignedPeopleScopeResolver implements ScopeResolver {
  readonly scope = 'ASSIGNED_PEOPLE' as const;
  readonly needsFacts = true;

  covers(
    grant: EffectiveGrant,
    target: ResourceTarget,
    _actor: AuthContext,
    facts?: ScopeFacts,
  ): Promise<boolean> {
    const anchor = grant.scopeId;
    if (!anchor || !facts || !facts.actorPersonActive || facts.actorPersonId !== anchor) {
      return Promise.resolve(false);
    }
    if (target.type === 'person' || target.type === 'assignment') {
      return Promise.resolve(facts.supervisors.has(anchor));
    }
    return Promise.resolve(false);
  }
}

/** Resolvers active in Phase 1 (decision Q7). Kept for tests of the Phase 1 model. */
export const PHASE_1_SCOPE_RESOLVERS: readonly ScopeResolver[] = [
  new OrganizationScopeResolver(),
  new SelfScopeResolver(),
];

/**
 * Resolvers active from Phase 2, Batch 2.8. DEPARTMENT stays without a resolver (inert,
 * decision P35): such a grant covers nothing, and the API and database refuse to create one.
 */
export const SCOPE_RESOLVERS_PHASE_2: readonly ScopeResolver[] = [
  new OrganizationScopeResolver(),
  new SelfScopeResolver(),
  new ProgramScopeResolver(),
  new AssignedPeopleScopeResolver(),
];
