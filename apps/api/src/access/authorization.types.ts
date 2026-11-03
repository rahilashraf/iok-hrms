import type { ScopeType } from '@iok/contracts';
import type { AuthContext } from '../auth/auth-context.js';

/**
 * What an operation acts on. Every permission check names its target, so a scope can only
 * ever authorise the resources it actually covers.
 *
 * Phase 1 targets: the organisation as a whole, and user accounts. Phase 2 adds the
 * department, program and person targets used by DEPARTMENT, PROGRAM and ASSIGNED_PEOPLE
 * scopes; until their resolvers exist, those scopes cover nothing.
 */
export type ResourceTarget =
  | { readonly type: 'organization' }
  | { readonly type: 'user'; readonly userId: string }
  | { readonly type: 'department'; readonly departmentId: string }
  | { readonly type: 'program'; readonly programId: string }
  | { readonly type: 'person'; readonly personId: string };

export const ORGANIZATION_TARGET: ResourceTarget = Object.freeze({ type: 'organization' });

/** One active role grant with the permissions it effectively confers at its scope. */
export interface EffectiveGrant {
  readonly grantId: string;
  readonly roleId: string;
  readonly roleKey: string | null;
  readonly roleName: string;
  readonly scopeType: ScopeType;
  readonly scopeId: string | null;
  /** Role permissions whose `allowedScopes` include this grant's scope. */
  readonly permissions: ReadonlySet<string>;
}

/**
 * Decides whether a grant's scope covers a target. One resolver per scope type; Phase 2
 * registers DEPARTMENT, PROGRAM and ASSIGNED_PEOPLE resolvers once their tables exist.
 * A scope without a resolver covers nothing (fails closed).
 */
export interface ScopeResolver {
  readonly scope: ScopeType;
  covers(grant: EffectiveGrant, target: ResourceTarget, actor: AuthContext): Promise<boolean>;
}

/** Injection token for the registered scope resolvers (multi-provider array). */
export const SCOPE_RESOLVERS = Symbol('SCOPE_RESOLVERS');
