import type { ScopeType } from '@iok/contracts';
import type { AuthContext } from '../auth/auth-context.js';

/**
 * What an operation acts on. Every permission check names its target, so a scope can only
 * ever authorise the resources it actually covers.
 *
 * Phase 1 targets: the organisation as a whole, and user accounts. Phase 2 adds the
 * department, program, person and assignment targets used by DEPARTMENT, PROGRAM and
 * ASSIGNED_PEOPLE scopes. `asOf` (optional) is the organization's local date the caller is
 * evaluating against, so the facts and the caller's own "today" agree.
 */
export type ResourceTarget =
  | { readonly type: 'organization' }
  | { readonly type: 'user'; readonly userId: string }
  | { readonly type: 'department'; readonly departmentId: string }
  | { readonly type: 'program'; readonly programId: string }
  | { readonly type: 'person'; readonly personId: string; readonly asOf?: string }
  | { readonly type: 'assignment'; readonly assignmentId: string; readonly asOf?: string };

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
 * Facts about one target and the actor that unit-scope resolvers need (Phase 2, Batch 2.8),
 * loaded once per check in one SQL statement (ARCHITECTURE §8.4). Fail closed: anything
 * missing is empty or false.
 */
export interface ScopeFacts {
  /** The organization's local date the facts were evaluated on (America/Toronto). */
  readonly today: string;
  /** The actor's account's linked Person, read now (never a cached value). */
  readonly actorPersonId: string | null;
  /** Whether that linked Person is ACTIVE (an inactive Person anchors nothing). */
  readonly actorPersonActive: boolean;
  /** Of the programs named by the actor's PROGRAM grants, the ones that are ACTIVE. */
  readonly activePrograms: ReadonlySet<string>;
  /**
   * Person target: programs of the Person's current or upcoming ACTIVE assignments.
   * Assignment target: the assignment's program if it is current or upcoming and ACTIVE.
   * Program target: that program.
   */
  readonly programs: ReadonlySet<string>;
  /**
   * Persons who supervise the target through a started, current ACTIVE relationship:
   * Person target: generally, or through one of the Person's current or upcoming assignments
   * (P40). Assignment target (current or upcoming only): that assignment's supervisors, and
   * its holder's general supervisors (P40).
   */
  readonly supervisors: ReadonlySet<string>;
}

/**
 * Decides whether a grant's scope covers a target. One resolver per scope type. A scope
 * without a resolver covers nothing (fails closed). Unit-scope resolvers receive the target's
 * {@link ScopeFacts}; without them they cover nothing.
 */
export interface ScopeResolver {
  readonly scope: ScopeType;
  /** Whether this resolver needs {@link ScopeFacts} for the target. */
  readonly needsFacts?: boolean;
  covers(
    grant: EffectiveGrant,
    target: ResourceTarget,
    actor: AuthContext,
    facts?: ScopeFacts,
  ): Promise<boolean>;
}

/** Injection token for the registered scope resolvers (multi-provider array). */
export const SCOPE_RESOLVERS = Symbol('SCOPE_RESOLVERS');
