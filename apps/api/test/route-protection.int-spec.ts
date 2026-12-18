import type { INestApplication } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { PERMISSION_BY_KEY, problemDetailsSchema } from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_REQUIREMENT, type AccessRequirement } from '../src/access/access-decorators.js';
import {
  ALLOW_WITHOUT_MFA,
  IS_MFA_CHALLENGE_ROUTE,
  IS_PUBLIC_ROUTE,
} from '../src/auth/auth-context.js';
import { httpServer, startApp } from './helpers.js';

interface DiscoveredRoute {
  readonly method: string;
  readonly path: string;
  readonly isPublic: boolean;
  /** No session; authorised only by a sign-in MFA challenge token (Batch 6b). */
  readonly isChallenge: boolean;
  /** Reachable by a session that has not satisfied a required second factor. */
  readonly allowWithoutMfa: boolean;
  /** `public`, `self-service`, `perm:a+b` (organisation-wide), `resource:a+b`, `any:a|b`, or `NONE`. */
  readonly access: string;
}

function describeAccess(isPublic: boolean, requirement: AccessRequirement | undefined): string {
  if (isPublic) return 'public';
  if (!requirement) return 'NONE';
  if (requirement.kind === 'self-service') return 'self-service';
  if (requirement.mode === 'any') return `any:${requirement.permissions.join('|')}`;
  const keys = requirement.permissions.join('+');
  return requirement.mode === 'organization' ? `perm:${keys}` : `resource:${keys}`;
}

/** Every controller route registered in the real application, read from Nest metadata. */
function discoverRoutes(app: INestApplication): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (!controller) continue;
      const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
      const classPublic = Reflect.getMetadata(IS_PUBLIC_ROUTE, controller) === true;
      const classAccess = Reflect.getMetadata(ACCESS_REQUIREMENT, controller) as
        AccessRequirement | undefined;
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
        const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
        if (typeof path !== 'string' || method === undefined) continue;
        routes.push({
          method: RequestMethod[method as RequestMethod],
          path: `/api/v1/${[base, path].filter((p) => p && p !== '/').join('/')}`,
          isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC_ROUTE, handler) === true,
          isChallenge: Reflect.getMetadata(IS_MFA_CHALLENGE_ROUTE, handler) === true,
          allowWithoutMfa: Reflect.getMetadata(ALLOW_WITHOUT_MFA, handler) === true,
          access: describeAccess(
            classPublic || Reflect.getMetadata(IS_PUBLIC_ROUTE, handler) === true,
            (Reflect.getMetadata(ACCESS_REQUIREMENT, handler) as AccessRequirement | undefined) ??
              classAccess,
          ),
        });
      }
    }
  }
  return routes;
}

/** Every protected route and the access it requires. */
const EXPECTED_PROTECTED: Record<string, string> = {
  // Phase 4, Batch 4.1: the attendance policy foundation (API-CONTRACTS §10). Reads need
  // organization-wide authority (checked by the service); writes need policy management
  // organization-wide; resolution is checked against the assignment by the service.
  'GET /api/v1/attendance/policies': 'any:attendance.read|attendance.policies.manage',
  'GET /api/v1/attendance/policies/:id': 'any:attendance.read|attendance.policies.manage',
  'POST /api/v1/attendance/policies': 'perm:attendance.policies.manage',
  'POST /api/v1/attendance/policies/:id/revisions': 'perm:attendance.policies.manage',
  'POST /api/v1/attendance/policy-bindings': 'perm:attendance.policies.manage',
  'PATCH /api/v1/attendance/policy-bindings/:id': 'perm:attendance.policies.manage',
  'GET /api/v1/attendance/policy-resolution': 'resource:attendance.read',
  // Phase 4, Batch 4.2: kiosk device administration (ORGANIZATION, MFA) and PIN management.
  'POST /api/v1/attendance/kiosks': 'perm:kiosks.manage',
  'GET /api/v1/attendance/kiosks': 'perm:kiosks.manage',
  'GET /api/v1/attendance/kiosks/:id': 'perm:kiosks.manage',
  'PATCH /api/v1/attendance/kiosks/:id': 'perm:kiosks.manage',
  'POST /api/v1/attendance/kiosks/:id/suspend': 'perm:kiosks.manage',
  'POST /api/v1/attendance/kiosks/:id/resume': 'perm:kiosks.manage',
  'POST /api/v1/attendance/kiosks/:id/revoke': 'perm:kiosks.manage',
  'POST /api/v1/attendance/kiosks/:id/re-enroll': 'perm:kiosks.manage',
  'GET /api/v1/attendance/kiosk-networks/:workLocationId': 'perm:kiosks.manage',
  'PUT /api/v1/attendance/kiosk-networks/:workLocationId': 'perm:kiosks.manage',
  'GET /api/v1/attendance/identities': 'resource:attendance.manage_pins',
  'POST /api/v1/attendance/identities/:personId/number': 'resource:attendance.manage_pins',
  'POST /api/v1/attendance/identities/:personId/pin': 'resource:attendance.manage_pins',
  'POST /api/v1/attendance/identities/:personId/unlock': 'resource:attendance.manage_pins',
  'POST /api/v1/attendance/identities/:personId/suspend': 'resource:attendance.manage_pins',
  'POST /api/v1/attendance/identities/:personId/restore': 'resource:attendance.manage_pins',
  // Phase 4, Batch 4.3B: manual attendance entry (resource-scoped, checked per affected
  // assignment) and the aggregate job status (ORGANIZATION policy managers, MFA).
  'POST /api/v1/attendance/events': 'resource:attendance.manage',
  // Batch 4.6-min B: event correction and void (coverage of every affected date in the service).
  'POST /api/v1/attendance/events/:id/correct': 'resource:attendance.manage',
  'POST /api/v1/attendance/events/:id/void': 'resource:attendance.manage',
  'GET /api/v1/attendance/people/:id/events': 'resource:attendance.read',
  'GET /api/v1/attendance/jobs/status': 'perm:attendance.policies.manage',
  'POST /api/v1/me/attendance/pin': 'self-service',
  // Phase 4, Batch 4.5B-2: attendance day detail and the caller's own day (resource-scoped; FULL
  // or CLIPPED decided by the service).
  'GET /api/v1/attendance/people/:id/day': 'resource:attendance.read',
  'GET /api/v1/me/attendance/day': 'resource:attendance.read',
  'GET /api/v1/attendance/people/:id/timesheet': 'resource:attendance.read',
  'GET /api/v1/me/attendance/timesheet': 'resource:attendance.read',
  'GET /api/v1/attendance/day': 'resource:attendance.read',
  'GET /api/v1/attendance/timesheets': 'resource:attendance.read',
  // Phase 4, Batch 4.6-min A: exception review and correction requests (resource-scoped; D1/D2
  // coverage, age protection and separation of duties decided by the services).
  'GET /api/v1/attendance/exceptions': 'resource:attendance.read',
  'GET /api/v1/attendance/exceptions/:id': 'resource:attendance.read',
  'POST /api/v1/attendance/exceptions/:id/resolve': 'resource:attendance.manage',
  'POST /api/v1/attendance/exceptions/:id/reopen': 'resource:attendance.reopen',
  'POST /api/v1/attendance/exceptions/bulk-dismiss': 'resource:attendance.manage',
  'GET /api/v1/attendance/correction-requests': 'resource:attendance.manage',
  'POST /api/v1/attendance/correction-requests/:id/reject': 'resource:attendance.manage',
  'POST /api/v1/attendance/correction-requests/:id/accept': 'resource:attendance.manage',
  'GET /api/v1/me/attendance/correction-requests': 'resource:attendance.read',
  'POST /api/v1/me/attendance/correction-requests': 'resource:attendance.read',
  'POST /api/v1/me/attendance/correction-requests/:id/withdraw': 'resource:attendance.read',
  // Phase 4, Batch 4.6B PR-1: assignment-day approvals (coverage on the date, age protection,
  // self-approval and separation of duties decided by the service and the database).
  'GET /api/v1/attendance/approvals': 'resource:attendance.read',
  'POST /api/v1/attendance/approvals': 'resource:attendance.approve',
  'POST /api/v1/attendance/approvals/reject': 'resource:attendance.approve',
  'POST /api/v1/attendance/approvals/:id/reopen': 'resource:attendance.reopen',
  // Phase 4, Batch 4.6B PR-2: policy recalculation (ORGANIZATION policy managers, MFA; reads as
  // policy reads, organization-wide checked by the service).
  'POST /api/v1/attendance/recalculations/preview': 'perm:attendance.policies.manage',
  'POST /api/v1/attendance/recalculations': 'perm:attendance.policies.manage',
  'GET /api/v1/attendance/recalculations': 'any:attendance.read|attendance.policies.manage',
  'GET /api/v1/attendance/recalculations/:id': 'any:attendance.read|attendance.policies.manage',
  // Phase 4.6C PR-1: allocation decisions (ORGANIZATION scope, MFA, self links and age
  // protection decided by the service; the database re-checks the decision rules).
  'POST /api/v1/attendance/allocation-decisions': 'resource:attendance.manage',
  'GET /api/v1/attendance/people/:id/allocation-decisions': 'resource:attendance.read',
  // Phase 3, Batch 3.1A: core scheduling (templates, duties, revisions). Reads and writes
  // declare the permission for a resource; reach and age protection are decided in SQL.
  'GET /api/v1/schedules/templates': 'resource:schedules.read',
  'GET /api/v1/schedules/templates/:id': 'resource:schedules.read',
  'POST /api/v1/schedules/templates': 'resource:schedules.manage',
  'PATCH /api/v1/schedules/templates/:id': 'resource:schedules.manage',
  'POST /api/v1/schedules/templates/:id/activate': 'resource:schedules.manage',
  'POST /api/v1/schedules/templates/:id/extend': 'resource:schedules.manage',
  'POST /api/v1/schedules/templates/:id/end': 'resource:schedules.manage',
  'POST /api/v1/schedules/templates/:id/cancel': 'resource:schedules.manage',
  'GET /api/v1/schedules/occurrences': 'resource:schedules.read',
  'POST /api/v1/schedules/occurrences': 'resource:schedules.manage',
  'POST /api/v1/schedules/occurrences/bulk': 'resource:schedules.manage',
  'GET /api/v1/schedules/occurrences/:id': 'resource:schedules.read',
  'GET /api/v1/schedules/occurrences/:id/revisions': 'resource:schedules.read',
  'PATCH /api/v1/schedules/occurrences/:id': 'resource:schedules.manage',
  'POST /api/v1/schedules/occurrences/:id/cancel': 'resource:schedules.manage',
  // Phase 3, Batch 3.1B: the Salah timetable over responsibility slots (R13, S40).
  'GET /api/v1/schedules/series/timetable': 'resource:schedules.read',
  'PUT /api/v1/schedules/series/timetable': 'resource:schedules.manage',
  // Phase 3, Batch 3.2: publication (S7, S8, S10, R6), discard-change and workforce impact (R4).
  'GET /api/v1/schedules/publications': 'resource:schedules.read',
  'POST /api/v1/schedules/publications': 'resource:schedules.publish',
  'GET /api/v1/schedules/publications/preview': 'resource:schedules.publish',
  'GET /api/v1/schedules/publications/awaiting-other-publisher': 'resource:schedules.publish',
  'POST /api/v1/schedules/occurrences/:id/discard-change': 'resource:schedules.manage',
  'GET /api/v1/assignments/:id/schedule-impact': 'resource:assignments.manage',
  'POST /api/v1/schedules/assignments/:id/move-future-duties': 'resource:schedules.manage',
  'GET /api/v1/schedules/assignments/:id/move-future-duties/preview': 'resource:schedules.manage',
  // Phase 3, Batch 3.3: overlap detection and authorization (S9, S10, S29).
  'GET /api/v1/schedules/overlaps': 'resource:schedules.read',
  'GET /api/v1/schedules/overlap-authorizations': 'resource:schedules.read',
  'POST /api/v1/schedules/overlap-authorizations': 'resource:schedules.approve_overlap',
  'POST /api/v1/schedules/overlap-authorizations/:id/revoke': 'resource:schedules.approve_overlap',
  // Phase 3, Batch 3.5: own schedule, notifications (S21, S38, R5) and the Phase 4 contract.
  'GET /api/v1/me/schedule': 'resource:schedules.read',
  'GET /api/v1/me/notifications': 'self-service',
  'POST /api/v1/me/notifications/:id/read': 'self-service',
  'POST /api/v1/me/notifications/read-all': 'self-service',
  'GET /api/v1/schedules/expected-segments': 'resource:schedules.read',
  // Phase 3, Batch 3.4B: supply coverage (R12, Q2–Q4; API-CONTRACTS §4, §10.2 reconciled).
  'GET /api/v1/schedules/coverage': 'resource:schedules.read',
  'POST /api/v1/schedules/occurrences/:id/coverage-requirements': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-requirements/:id/release': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-requirements/:id/withdraw': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-requirements/:id/cancel': 'resource:schedules.manage',
  'GET /api/v1/schedules/coverage-requirements/:id/candidates': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-requirements/:id/assignments': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-assignments/:id/stage': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-assignments/:id/release': 'resource:schedules.manage',
  'POST /api/v1/schedules/coverage-assignments/:id/cancel': 'resource:schedules.manage',
  // Phase 3, Batch 3.4A: eligibility classification and enforcement activation (R11).
  'GET /api/v1/organization/eligibility-requirements/classification-report':
    'perm:organization.read',
  'POST /api/v1/organization/eligibility-requirements/:id/classify': 'perm:organization.manage',
  'GET /api/v1/organization/scheduling-eligibility': 'any:organization.read|schedules.read',
  'POST /api/v1/organization/scheduling-eligibility/activate':
    'perm:organization.manage_safeguarding',
  // Phase 2, Batch 2.10: documents, qualifications, eligibility and their configuration.
  'GET /api/v1/documents/:id/versions': 'resource:documents.read',
  'GET /api/v1/documents/:id/versions/:versionId/content': 'resource:documents.read',
  'GET /api/v1/documents/expiring': 'resource:documents.read',
  'GET /api/v1/me/documents': 'resource:documents.read',
  'GET /api/v1/me/documents/:id/versions/:versionId/content': 'resource:documents.read',
  'GET /api/v1/organization/document-categories': 'perm:organization.read',
  'GET /api/v1/organization/document-options': 'any:organization.read|documents.manage',
  'GET /api/v1/organization/document-categories/:id': 'perm:organization.read',
  'GET /api/v1/organization/eligibility-requirements': 'perm:organization.read',
  'GET /api/v1/organization/eligibility-requirements/:id': 'perm:organization.read',
  'GET /api/v1/organization/qualification-types': 'perm:organization.read',
  'GET /api/v1/organization/qualification-types/:id': 'perm:organization.read',
  'GET /api/v1/people/:id/documents': 'resource:documents.read',
  'GET /api/v1/people/:id/eligibility': 'resource:documents.read',
  'GET /api/v1/people/:id/qualifications': 'resource:documents.read',
  'PATCH /api/v1/organization/document-categories/:id': 'perm:organization.manage',
  'PATCH /api/v1/organization/qualification-types/:id': 'perm:organization.manage',
  'PATCH /api/v1/qualifications/:id': 'resource:documents.manage',
  'POST /api/v1/documents/:id/archive': 'resource:documents.manage',
  'POST /api/v1/documents/:id/versions': 'resource:documents.manage',
  'POST /api/v1/documents/:id/versions/:versionId/verifications': 'resource:documents.verify',
  'POST /api/v1/organization/document-categories': 'perm:organization.manage',
  'POST /api/v1/organization/document-categories/:id/deactivate': 'perm:organization.manage',
  'POST /api/v1/organization/document-categories/:id/reactivate': 'perm:organization.manage',
  'POST /api/v1/organization/eligibility-requirements': 'perm:organization.manage',
  'POST /api/v1/organization/eligibility-requirements/:id/end': 'perm:organization.manage',
  'POST /api/v1/organization/qualification-types': 'perm:organization.manage',
  'POST /api/v1/organization/qualification-types/:id/deactivate': 'perm:organization.manage',
  'POST /api/v1/organization/qualification-types/:id/reactivate': 'perm:organization.manage',
  'POST /api/v1/people/:id/documents': 'resource:documents.manage',
  'POST /api/v1/people/:id/qualifications': 'resource:documents.manage',
  'POST /api/v1/qualifications/:id/archive': 'resource:documents.manage',
  'POST /api/v1/qualifications/:id/verifications': 'resource:documents.verify',
  'DELETE /api/v1/auth/sessions/:id': 'self-service',
  'GET /api/v1/auth/me': 'self-service',
  'GET /api/v1/auth/sessions': 'self-service',
  'POST /api/v1/auth/logout': 'self-service',
  'POST /api/v1/auth/password/change': 'self-service',
  'POST /api/v1/auth/sessions/revoke-others': 'self-service',
  'GET /api/v1/access/me': 'self-service',
  'GET /api/v1/access/permissions': 'perm:roles.read',
  'GET /api/v1/access/roles': 'perm:roles.read',
  'GET /api/v1/access/roles/:id': 'perm:roles.read',
  'POST /api/v1/access/roles': 'perm:roles.manage',
  'PATCH /api/v1/access/roles/:id': 'perm:roles.manage',
  'POST /api/v1/access/roles/:id/deactivate': 'perm:roles.manage',
  'POST /api/v1/access/roles/:id/activate': 'perm:roles.manage',
  'GET /api/v1/access/users/:userId/grants': 'resource:grants.read',
  'POST /api/v1/access/grants': 'perm:roles.assign',
  'POST /api/v1/access/grants/:id/revoke': 'perm:roles.assign',
  'GET /api/v1/invitations': 'perm:users.manage',
  'POST /api/v1/invitations': 'perm:users.manage+roles.assign',
  'POST /api/v1/invitations/:id/reissue': 'perm:users.manage+roles.assign',
  'POST /api/v1/invitations/:id/revoke': 'perm:users.manage',
  'POST /api/v1/password-resets': 'perm:users.manage',
  'GET /api/v1/users': 'perm:users.read',
  'GET /api/v1/users/:id': 'resource:users.read',
  'PATCH /api/v1/users/:id': 'perm:users.manage',
  'POST /api/v1/users/:id/deactivate': 'perm:users.manage+roles.assign',
  'POST /api/v1/users/:id/reactivate': 'perm:users.manage',
  'GET /api/v1/users/:id/sessions': 'perm:users.manage',
  'POST /api/v1/users/:id/sessions/revoke-all': 'perm:users.manage',
  'POST /api/v1/users/:id/sessions/:sessionId/revoke': 'perm:users.manage',
  'POST /api/v1/users/:id/mfa/reset': 'perm:users.manage',
  'GET /api/v1/auth/mfa': 'self-service',
  'POST /api/v1/auth/mfa/enrollment': 'self-service',
  'POST /api/v1/auth/mfa/enrollment/confirm': 'self-service',
  'POST /api/v1/auth/mfa/recovery-codes': 'self-service',
  'POST /api/v1/auth/mfa/disable': 'self-service',
  'GET /api/v1/audit/events': 'perm:audit.read',
  // Phase 2, Batch 2.1: organization and program structure.
  'GET /api/v1/organization': 'perm:organization.read',
  'PATCH /api/v1/organization': 'perm:organization.manage',
  'PUT /api/v1/organization/identity': 'perm:organization.manage_identity',
  'GET /api/v1/organization/legal-employers': 'perm:organization.read',
  'PATCH /api/v1/organization/legal-employers/:id': 'perm:organization.manage',
  'PUT /api/v1/organization/legal-employers/:id/identity': 'perm:organization.manage_identity',
  'GET /api/v1/organization/reference': 'any:organization.read',
  'GET /api/v1/organization/programs': 'perm:organization.read',
  'POST /api/v1/organization/programs': 'perm:organization.manage',
  'GET /api/v1/organization/programs/:id': 'perm:organization.read',
  'PATCH /api/v1/organization/programs/:id': 'perm:organization.manage',
  'POST /api/v1/organization/programs/:id/deactivate': 'perm:organization.manage',
  'POST /api/v1/organization/programs/:id/reactivate': 'perm:organization.manage',
  'GET /api/v1/organization/programs/:id/work-locations': 'perm:organization.read',
  'POST /api/v1/organization/programs/:id/work-locations': 'perm:organization.manage',
  'POST /api/v1/organization/program-work-locations/:linkId/end': 'perm:organization.manage',
  'GET /api/v1/organization/positions': 'perm:organization.read',
  'POST /api/v1/organization/positions': 'perm:organization.manage',
  'GET /api/v1/organization/positions/:id': 'perm:organization.read',
  'PATCH /api/v1/organization/positions/:id': 'perm:organization.manage',
  'POST /api/v1/organization/positions/:id/deactivate': 'perm:organization.manage',
  'POST /api/v1/organization/positions/:id/reactivate': 'perm:organization.manage',
  'GET /api/v1/organization/work-locations': 'perm:organization.read',
  'POST /api/v1/organization/work-locations': 'perm:organization.manage',
  'GET /api/v1/organization/work-locations/:id': 'perm:organization.read',
  'PATCH /api/v1/organization/work-locations/:id': 'perm:organization.manage',
  'POST /api/v1/organization/work-locations/:id/deactivate': 'perm:organization.manage',
  'POST /api/v1/organization/work-locations/:id/reactivate': 'perm:organization.manage',
  // Phase 2, Batch 2.3: people. Reads are resource-scoped (coverage and age protection are
  // decided in SQL, 404 for hidden Persons); every change needs organization-wide
  // workforce.manage (P32).
  'GET /api/v1/people': 'resource:workforce.read',
  'POST /api/v1/people': 'perm:workforce.manage',
  'GET /api/v1/people/:id': 'resource:workforce.read',
  'PATCH /api/v1/people/:id': 'perm:workforce.manage',
  'POST /api/v1/people/:id/age-classification': 'perm:workforce.manage+workforce.read_minors',
  'POST /api/v1/people/:id/deactivate': 'perm:workforce.manage',
  'POST /api/v1/people/:id/reactivate': 'perm:workforce.manage',
  'GET /api/v1/people/:id/protected-details': 'resource:workforce.read_protected',
  'PUT /api/v1/people/:id/protected-details': 'perm:workforce.manage+workforce.read_protected',
  'POST /api/v1/people/:id/contacts': 'perm:workforce.manage',
  'PATCH /api/v1/people/:id/contacts/:contactId': 'perm:workforce.manage',
  'POST /api/v1/people/:id/contacts/:contactId/archive': 'perm:workforce.manage',
  'POST /api/v1/people/:id/emergency-contacts': 'perm:workforce.manage+workforce.read_protected',
  'PATCH /api/v1/people/:id/emergency-contacts/:contactId':
    'perm:workforce.manage+workforce.read_protected',
  'POST /api/v1/people/:id/emergency-contacts/:contactId/archive':
    'perm:workforce.manage+workforce.read_protected',
  'GET /api/v1/people/:id/history': 'resource:workforce.read',
  // Phase 2, Batch 2.4: engagements (organization-wide workforce.manage) and assignments
  // (assignments.manage; the service also requires coverage of each program involved).
  // GET /me/assignments is deferred to Batch 2.5 and absent.
  'GET /api/v1/people/:id/engagements': 'resource:workforce.read',
  'POST /api/v1/people/:id/engagements': 'perm:workforce.manage',
  'GET /api/v1/engagements/:id': 'resource:workforce.read',
  'PATCH /api/v1/engagements/:id': 'perm:workforce.manage',
  'POST /api/v1/engagements/:id/end': 'perm:workforce.manage',
  'POST /api/v1/engagements/:id/cancel': 'perm:workforce.manage',
  'POST /api/v1/engagements/:id/assignments': 'resource:assignments.manage',
  'GET /api/v1/assignments': 'resource:workforce.read',
  'GET /api/v1/assignments/:id': 'resource:workforce.read',
  'PATCH /api/v1/assignments/:id': 'resource:assignments.manage',
  'POST /api/v1/assignments/:id/end': 'resource:assignments.manage',
  'POST /api/v1/assignments/:id/cancel': 'resource:assignments.manage',
  // Phase 2, Batch 2.5: account linking (organization-wide; the service adds account control,
  // the self-link ban and Person visibility) and the caller's own Person (resource-scoped:
  // the service requires the permission to cover the linked Person; 404 when unlinked).
  'GET /api/v1/people/:id/account-link/suggestions': 'perm:workforce.manage+users.read',
  'POST /api/v1/people/:id/account-link':
    'perm:workforce.manage+users.manage+workforce.read_protected',
  'POST /api/v1/people/:id/account-link/remove':
    'perm:workforce.manage+users.manage+workforce.read_protected',
  'GET /api/v1/me/person': 'resource:workforce.read',
  'GET /api/v1/me/person/protected-details': 'resource:workforce.read_protected',
  'GET /api/v1/me/assignments': 'resource:workforce.read',
  // Batch 2.8: assignment and assignment-supervision changes accept PROGRAM-scoped
  // assignments.manage (resource guard; the service checks each program involved).
  // Phase 2, Batch 2.7: supervision and program oversight. Assignment supervision needs
  // assignments.manage covering the program (the service checks the program); person-level
  // supervision and oversight need it organization-wide. None of these confers access.
  'GET /api/v1/assignments/:id/supervision': 'resource:workforce.read',
  'POST /api/v1/assignments/:id/supervision': 'resource:assignments.manage',
  'GET /api/v1/people/:id/supervision': 'resource:workforce.read',
  'POST /api/v1/people/:id/supervision': 'perm:assignments.manage',
  'POST /api/v1/supervision/:id/end': 'resource:assignments.manage',
  'POST /api/v1/supervision/:id/cancel': 'resource:assignments.manage',
  'GET /api/v1/organization/programs/:id/oversight': 'any:organization.read|workforce.read',
  'POST /api/v1/organization/programs/:id/oversight': 'perm:assignments.manage',
  'POST /api/v1/oversight/:id/end': 'perm:assignments.manage',
  'POST /api/v1/oversight/:id/cancel': 'perm:assignments.manage',
};

describe('route protection', () => {
  let app: INestApplication;
  let routes: DiscoveredRoute[];

  beforeAll(async () => {
    app = await startApp();
    routes = discoverRoutes(app);
  });

  afterAll(async () => {
    await app.close();
  });

  it('discovers the application routes', () => {
    expect(routes.length).toBeGreaterThanOrEqual(20);
  });

  it('A18/A19: no payroll, attendance, leave, compensation, volunteer-hours or department route exists (scheduling only under /schedules from Batch 3.1A), and no route enforces a RESERVED permission', () => {
    const later =
      /(payroll|pay-|compensation|wage|salary|schedul|shift|attendance|clock|timesheet|leave|volunteer-hours|service-hours|department)/i;
    const coreScheduling =
      /^[A-Z]+ \/api\/v1\/schedules\/(templates|occurrences|series\/timetable)(\/|$)/;
    // Batch 3.2 (authorized): publication, the impact preview and move-future-duties.
    const publication =
      /^[A-Z]+ \/api\/v1\/(schedules\/publications|schedules\/assignments\/:id\/move-future-duties|assignments\/:id\/schedule-impact)(\/|$)/;
    // Batch 3.3 (authorized): overlap detection and authorization.
    const overlap =
      /^[A-Z]+ \/api\/v1\/(schedules\/(overlaps|overlap-authorizations)|organization\/scheduling-eligibility)(\/|$)/;
    // Batch 3.4B (authorized): supply coverage.
    const coverage =
      /^[A-Z]+ \/api\/v1\/schedules\/(coverage|coverage-requirements|coverage-assignments)(\/|$)/;
    // Batch 3.5 (authorized): the employee's own published schedule and the Phase 4 read contract
    // (exactly these two read routes; notifications match no later-phase word).
    const selfSchedule = /^GET \/api\/v1\/(me\/schedule|schedules\/expected-segments)$/;
    // Phase 4, Batch 4.1 (authorized): the attendance policy routes only; no kiosk, PIN,
    // capture, timesheet, correction, approval or recalculation route.
    const attendancePolicy =
      /^[A-Z]+ \/api\/v1\/attendance\/(policies|policy-bindings|policy-resolution)(\/|$)/;
    // Phase 4, Batch 4.2 (authorized): kiosk devices, networks, identities and PINs, the device
    // routes and the employee's own PIN; no capture, session, break, presence, timesheet,
    // correction, approval or recalculation route.
    const kioskAuth =
      /^[A-Z]+ \/api\/v1\/(attendance\/(kiosks|kiosk-networks|identities)|kiosk\/(enroll|rotate|nonce|heartbeat|identify|end-interaction)|me\/attendance\/pin)(\/|$)/;
    // Phase 4, Batch 4.3A (authorized): the signed kiosk capture route only; no manual-entry,
    // correction, approval, timesheet or recalculation route (Batch 4.3B and later).
    const kioskCapture = /^POST \/api\/v1\/kiosk\/actions$/;
    // Phase 4, Batch 4.3B (authorized): manual attendance entry and the aggregate job status only;
    // no correction, void, approval, timesheet or recalculation route.
    const attendanceAdmin =
      /^(POST \/api\/v1\/attendance\/events|GET \/api\/v1\/attendance\/jobs\/status)$/;
    // Phase 4, Batch 4.5B-2 (authorized): exactly the two day-detail reads; no program day list,
    // timesheet, exception, correction, approval or recalculation route.
    const attendanceDay = /^GET \/api\/v1\/(attendance\/people\/:id\/day|me\/attendance\/day)$/;
    // Phase 4, Batch 4.6-min A (authorized): exception list, detail, resolve, reopen and bulk
    // dismiss; correction-request submit, withdraw, list and reject. No accept, correction, void,
    // approval, timesheet or recalculation route (Batch 4.6-min B and 4.6B).
    const attendanceReview =
      /^(GET \/api\/v1\/attendance\/exceptions(\/:id)?|POST \/api\/v1\/attendance\/exceptions\/(:id\/(resolve|reopen)|bulk-dismiss)|GET \/api\/v1\/attendance\/correction-requests|POST \/api\/v1\/attendance\/correction-requests\/:id\/reject|POST \/api\/v1\/me\/attendance\/correction-requests(\/:id\/withdraw)?)$/;
    // Phase 4, Batch 4.6-min B (authorized): event correction and void, and request acceptance.
    // and the evidence read (D-4, A18). Still no approval, timesheet or recalculation route (4.6B).
    const attendanceCorrection =
      /^(POST \/api\/v1\/attendance\/(events\/:id\/(correct|void)|correction-requests\/:id\/accept)|GET \/api\/v1\/attendance\/people\/:id\/events)$/;
    // Phase 4, Batch 4.6B PR-1 (authorized, OPEN-DECISIONS §0z): assignment-day approvals (list,
    // approve, reject, reopen). Still no timesheet or recalculation route (PR-2).
    const attendanceApproval =
      /^(GET \/api\/v1\/attendance\/approvals|POST \/api\/v1\/attendance\/approvals(\/reject|\/:id\/reopen)?)$/;
    // Phase 4, Batch 4.6B PR-2 (authorized): policy recalculation (preview, commit, list, detail).
    // Still no timesheet route.
    const attendanceRecalculation =
      /^(POST \/api\/v1\/attendance\/recalculations(\/preview)?|GET \/api\/v1\/attendance\/recalculations(\/:id)?)$/;
    // Phase 4.6C PR-1 (authorized, OPEN-DECISIONS §0ac): allocation decisions (record, history).
    // Still no timesheet route.
    const attendanceAllocation =
      /^(POST \/api\/v1\/attendance\/allocation-decisions|GET \/api\/v1\/attendance\/people\/:id\/allocation-decisions)$/;
    // Phase 4.8 A1 (authorized, OPEN-DECISIONS §0ad G1–G3): exactly five read-only routes (the
    // daily list, timesheets and the employee's own correction requests). No write route.
    const attendanceReads =
      /^GET \/api\/v1\/(attendance\/(day|timesheets|people\/:id\/timesheet)|me\/attendance\/(timesheet|correction-requests))$/;
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) =>
            later.test(r) &&
            !coreScheduling.test(r) &&
            !publication.test(r) &&
            !overlap.test(r) &&
            !coverage.test(r) &&
            !selfSchedule.test(r) &&
            !attendancePolicy.test(r) &&
            !kioskAuth.test(r) &&
            !kioskCapture.test(r) &&
            !attendanceAdmin.test(r) &&
            !attendanceDay.test(r) &&
            !attendanceReview.test(r) &&
            !attendanceCorrection.test(r) &&
            !attendanceApproval.test(r) &&
            !attendanceRecalculation.test(r) &&
            !attendanceAllocation.test(r) &&
            !attendanceReads.test(r),
        ),
    ).toEqual([]);
    // The Batch 4.2 routes record no attendance (no capture, action, session, break or timesheet).
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) =>
            kioskAuth.test(r) &&
            /(actions|clock|break|presence|timesheet|events|approval)/i.test(r),
        ),
    ).toEqual([]);
    // The Batch 3.5 routes mention nothing of a later batch (attendance, payroll, swaps, leave).
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) =>
            (selfSchedule.test(r) || r.includes('/me/notifications')) &&
            /(attendance|payroll|swap|leave|rate|clock|timesheet)/i.test(r),
        ),
    ).toEqual([]);
    // The Batch 3.4B routes mention nothing of a later batch (swaps, attendance, payroll).
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter((r) => coverage.test(r) && /(attendance|payroll|swap|leave|rate|me\/)/i.test(r)),
    ).toEqual([]);
    // The Batch 3.3 routes mention nothing of a later batch (supply coverage, swaps, attendance).
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) => overlap.test(r) && /(attendance|payroll|swap|leave|coverage|supply)/i.test(r),
        ),
    ).toEqual([]);
    // The Batch 3.2 routes mention nothing of a later phase either.
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) => publication.test(r) && /(attendance|payroll|overlap|swap|leave|coverage)/i.test(r),
        ),
    ).toEqual([]);
    // Core scheduling routes mention nothing of a later phase (publication is Batch 3.2).
    expect(
      routes
        .map((r) => `${r.method} ${r.path}`)
        .filter(
          (r) =>
            coreScheduling.test(r) && /(publish|attendance|payroll|overlap|swap|leave)/i.test(r),
        ),
    ).toEqual([]);
    const reservedKeys = [...PERMISSION_BY_KEY.values()]
      .filter((p) => p.status === 'RESERVED')
      .map((p) => p.key);
    expect(reservedKeys.length).toBeGreaterThan(10);
    const enforcing = routes.filter((r) =>
      reservedKeys.some((k) => r.access.split(/[:+|]/).includes(k)),
    );
    expect(enforcing.map((r) => `${r.method} ${r.path} ${r.access}`)).toEqual([]);
  });

  it('has exactly the intended public routes (adding one must update this list)', () => {
    expect(
      routes
        .filter((r) => r.isPublic)
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual([
      'GET /api/v1/health/live',
      'GET /api/v1/health/ready',
      // Batch 4.2: device routes take no session; each verifies the device signature itself
      // (enrollment: the one-time code), before any body validation or hashing.
      'GET /api/v1/kiosk/nonce',
      'POST /api/v1/activation/complete',
      'POST /api/v1/activation/verify',
      'POST /api/v1/auth/login',
      // Batch 4.3A: signed capture (device signature, nonce, signed interaction token and key).
      'POST /api/v1/kiosk/actions',
      'POST /api/v1/kiosk/end-interaction',
      'POST /api/v1/kiosk/enroll',
      'POST /api/v1/kiosk/heartbeat',
      'POST /api/v1/kiosk/identify',
      'POST /api/v1/kiosk/rotate',
      'POST /api/v1/password-reset/complete',
      'POST /api/v1/password-reset/verify',
    ]);
  });

  it('has exactly the intended MFA challenge routes, each refusing anything but a valid challenge', async () => {
    const challengeRoutes = routes.filter((r) => r.isChallenge);
    expect(challengeRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'POST /api/v1/auth/mfa/challenge/enrollment',
      'POST /api/v1/auth/mfa/challenge/enrollment/confirm',
      'POST /api/v1/auth/mfa/challenge/recover',
      'POST /api/v1/auth/mfa/challenge/verify',
    ]);
    expect(challengeRoutes.every((r) => !r.isPublic)).toBe(true);
    const bogus = 'Q'.repeat(43);
    for (const route of challengeRoutes) {
      const empty = await request(httpServer(app)).post(route.path).send({});
      expect(problemDetailsSchema.parse(empty.body).code).toBe('VALIDATION_FAILED');
      const res = await request(httpServer(app))
        .post(route.path)
        .send({
          challengeToken: bogus,
          ...(route.path.endsWith('recover') ? { recoveryCode: 'ABCD-EFGH-JKMN-PQRS' } : {}),
          ...(route.path.endsWith('verify') || route.path.endsWith('confirm')
            ? { code: '123456' }
            : {}),
        });
      expect({ route: route.path, status: res.status }).toEqual({ route: route.path, status: 401 });
      expect(problemDetailsSchema.parse(res.body).code).toBe('MFA_CHALLENGE_INVALID');
    }
  });

  it('allows exactly these routes before a required second factor is satisfied', () => {
    expect(
      routes
        .filter((r) => r.allowWithoutMfa)
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual(['GET /api/v1/auth/me', 'GET /api/v1/auth/mfa', 'POST /api/v1/auth/logout']);
  });

  it('rejects every other route without a session', async () => {
    const protectedRoutes = routes.filter((r) => !r.isPublic && !r.isChallenge);
    expect(protectedRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      Object.keys(EXPECTED_PROTECTED).sort(),
    );

    for (const route of protectedRoutes) {
      const url = route.path.replace(/:[A-Za-z]+/g, '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d');
      const verb = route.method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete';
      const res = await request(httpServer(app))[verb](url);
      expect({ route: `${route.method} ${route.path}`, status: res.status }).toEqual({
        route: `${route.method} ${route.path}`,
        status: 401,
      });
      expect(problemDetailsSchema.parse(JSON.parse(res.text)).code).toBe('UNAUTHENTICATED');
    }
  });

  it('declares an explicit access requirement on every protected route (default deny)', () => {
    const actual = Object.fromEntries(
      routes
        .filter((r) => !r.isPublic && !r.isChallenge)
        .map((r) => [`${r.method} ${r.path}`, r.access]),
    );
    // Changing a route's requirement must be a deliberate edit of this table.
    expect(actual).toEqual(EXPECTED_PROTECTED);
    expect(Object.values(actual)).not.toContain('NONE');
  });

  it('requires only ACTIVE permissions: a reserved permission can never open a route', () => {
    // The authorization service does not consult permission status, so this is the guarantee
    // that reserved (future-module) permissions grant nothing until a migration activates them.
    const required = new Set(
      Object.values(EXPECTED_PROTECTED)
        .filter((access) => /^(perm|resource|any):/.test(access))
        .flatMap((access) => access.slice(access.indexOf(':') + 1).split(/[+|]/)),
    );
    const reserved = [...required].filter((key) => PERMISSION_BY_KEY.get(key)?.status !== 'ACTIVE');
    expect(reserved).toEqual([]);
  });

  it('keeps health endpoints reachable without a session', async () => {
    await request(httpServer(app)).get('/api/v1/health/live').expect(200);
    await request(httpServer(app)).get('/api/v1/health/ready').expect(200);
  });
});
