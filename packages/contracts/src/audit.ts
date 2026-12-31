import { z } from 'zod';

/** Routes are relative to {@link API_BASE_PATH}. */
export const AUDIT_ROUTES = { events: '/audit/events' } as const;

const isoDateTime = z.iso.datetime({ offset: true });

/** Dotted lowercase action, as recorded (`auth.login.failed`). */
export const AUDIT_ACTION_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,5}$/;

/**
 * Audit actions recorded by the API (Phases 1 to 4), for filters and documentation. The API accepts any
 * well-formed action (so older or future actions stay searchable); a test keeps this list in
 * step with what the API records.
 */
export const AUDIT_ACTIONS = [
  'access.denied',
  'access.escalation_blocked',
  'access.grant.created',
  'access.grant.revoked',
  'access.last_owner_blocked',
  'access.role.activated',
  'access.role.created',
  'access.role.deactivated',
  'access.role.updated',
  'attendance.correction_request.accepted',
  'attendance.correction_request.rejected',
  'attendance.correction_request.protected_viewed',
  'attendance.correction_request.submitted',
  'attendance.correction_request.withdrawn',
  'attendance.day.protected_viewed',
  'attendance.event.corrected',
  'attendance.event.protected_viewed',
  'attendance.event.voided',
  'attendance.exception.dismissed',
  'attendance.exception.protected_viewed',
  'attendance.exception.reopened',
  'attendance.exception.resolved',
  'auth.login.blocked',
  'auth.login.failed',
  'auth.login.locked',
  'auth.login.succeeded',
  'auth.logout.succeeded',
  'auth.mfa.challenge_issued',
  'auth.mfa.disabled',
  'auth.mfa.enrollment_confirmed',
  'auth.mfa.enrollment_started',
  'auth.mfa.recovery_code_used',
  'auth.mfa.recovery_codes_generated',
  'auth.mfa.step_up_required',
  'auth.mfa.verification_failed',
  'auth.mfa.verified',
  'auth.password.change_failed',
  'auth.password.changed',
  'auth.session.ended',
  'auth.session.expired',
  'auth.session.replay_rejected',
  'auth.session.revoked',
  'auth.session.revoked_others',
  'identity.account.activated',
  'identity.bootstrap.owner_invited',
  'identity.bootstrap.refused',
  'identity.invitation.created',
  'identity.invitation.reissued',
  'identity.invitation.rejected',
  'identity.invitation.revoked',
  'identity.mfa.reset',
  'identity.owner.bootstrapped',
  'identity.password_reset.completed',
  'identity.password_reset.issued',
  'identity.user.created',
  'identity.user.deactivated',
  'identity.user.reactivated',
  'identity.user.session_revoked',
  'identity.user.sessions_revoked',
  'identity.user.updated',
  'organization.identity_changed',
  'organization.legal_employer.identity_changed',
  'organization.legal_employer.updated',
  'organization.position.created',
  'organization.position.deactivated',
  'organization.position.reactivated',
  'organization.position.updated',
  'organization.program.created',
  'organization.program.deactivated',
  'organization.program.reactivated',
  'organization.program.updated',
  'organization.program_location.ended',
  'organization.program_location.linked',
  'organization.updated',
  'organization.work_location.created',
  'organization.work_location.deactivated',
  'organization.work_location.reactivated',
  'organization.work_location.updated',
  'organization.document_category.created',
  'organization.document_category.deactivated',
  'organization.document_category.reactivated',
  'organization.document_category.updated',
  'organization.eligibility_requirement.classified',
  'organization.eligibility_requirement.created',
  'organization.eligibility_requirement.ended',
  'organization.qualification_type.created',
  'organization.qualification_type.deactivated',
  'organization.qualification_type.reactivated',
  'organization.qualification_type.updated',
  'organization.scheduling_eligibility.activated',
  'schedule.busy.disclosed',
  'workforce.contact.archived',
  'workforce.contact.created',
  'workforce.contact.updated',
  'workforce.emergency_contact.archived',
  'workforce.emergency_contact.created',
  'workforce.emergency_contact.updated',
  'workforce.account.linked',
  'workforce.account.unlinked',
  'workforce.assignment.cancelled',
  'workforce.assignment.corrected',
  'workforce.assignment.created',
  'workforce.assignment.duplicate_confirmed',
  'workforce.assignment.ended',
  'workforce.assignment.transferred',
  'workforce.document.archived',
  'workforce.document.content_unavailable',
  'workforce.document.downloaded',
  'workforce.document.orphan_resolved',
  'workforce.document.rejected',
  'workforce.document.revoked',
  'workforce.document.storage_reconciled',
  'workforce.document.uploaded',
  'workforce.document.verified',
  'workforce.document.version_added',
  'workforce.engagement.cancelled',
  'workforce.engagement.concurrent_confirmed',
  'workforce.engagement.corrected',
  'workforce.engagement.created',
  'workforce.engagement.ended',
  'workforce.oversight.cancelled',
  'workforce.oversight.created',
  'workforce.oversight.ended',
  'workforce.person.age_reclassified',
  'workforce.person.created',
  'workforce.person.deactivated',
  'workforce.person.duplicate_confirmed',
  'workforce.person.protected_updated',
  'workforce.person.protected_viewed',
  'workforce.person.reactivated',
  'workforce.person.updated',
  'workforce.qualification.added',
  'workforce.qualification.archived',
  'workforce.qualification.rejected',
  'workforce.qualification.revoked',
  'workforce.qualification.updated',
  'workforce.qualification.verified',
  'workforce.supervision.cancelled',
  'workforce.supervision.created',
  'workforce.supervision.ended',
  // Phase 1-4 closure (C2, X-07): actions the API already recorded but this list missed
  // (Phases 3 and 4 and the employee-ID batch). Metadata only: the API accepts any well-formed
  // action; this list feeds the audit viewer's action filter.
  'attendance.allocation_decision.protected_viewed',
  'attendance.allocation_decision.recorded',
  'attendance.approval.approved',
  'attendance.approval.invalidated',
  'attendance.approval.protected_viewed',
  'attendance.approval.rejected',
  'attendance.approval.reopened',
  'attendance.approval.separation_override',
  'attendance.capture.session_rules_unavailable',
  'attendance.event.captured',
  'attendance.event.recorded',
  'attendance.kiosk.created',
  'attendance.kiosk.enrolled',
  'attendance.kiosk.enrollment_reissued',
  'attendance.kiosk.networks_replaced',
  'attendance.kiosk.resumed',
  'attendance.kiosk.revoked',
  'attendance.kiosk.rotated',
  'attendance.kiosk.rotation_started',
  'attendance.kiosk.suspended',
  'attendance.kiosk.updated',
  'attendance.pin.issued',
  'attendance.pin.restored',
  'attendance.pin.self_set',
  'attendance.pin.suspended',
  'attendance.pin.unlocked',
  'attendance.policy.created',
  'attendance.policy.revised',
  'attendance.policy_binding.created',
  'attendance.policy_binding.replaced',
  'attendance.recalculation.committed',
  'attendance.recalculation.preview_stale',
  'attendance.recalculation.previewed',
  'attendance.session.unresolved',
  'coverage.assigned',
  'coverage.cancelled',
  'coverage.refused',
  'coverage.released',
  'coverage.request_released',
  'coverage.requested',
  'coverage.staged',
  'coverage.withdrawn',
  'schedule.duties.moved',
  'schedule.eligibility.acknowledged',
  'schedule.exception.recorded',
  'schedule.impact.resolved',
  'schedule.occurrence.cancelled',
  'schedule.occurrence.change_discarded',
  'schedule.occurrence.changed',
  'schedule.occurrence.created',
  'schedule.occurrences.materialized',
  'schedule.overlap.authorized',
  'schedule.overlap.revoked',
  'schedule.publication.attendance_evidence_unacknowledged',
  'schedule.publication.blocked',
  'schedule.publication.preview_stale',
  'schedule.published',
  'schedule.slot.cancelled',
  'schedule.slot.changed',
  'schedule.slot.created',
  'schedule.template.activated',
  'schedule.template.cancelled',
  'schedule.template.changed',
  'schedule.template.created',
  'schedule.template.ended',
  'schedule.timetable.saved',
  'workforce.person.employee_id_assigned',
  'workforce.person.employee_id_corrected',
] as const;

/** Top-level areas, for a coarse filter (`action` starts with `<category>.`). */
export const AUDIT_CATEGORIES = [
  'auth',
  'access',
  'identity',
  'organization',
  'workforce',
] as const;

export const AUDIT_OUTCOMES = ['SUCCESS', 'DENIED', 'FAILURE'] as const;
export const AUDIT_PAGE_SIZE_MAX = 100;

const auditCursor = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, 'must be a cursor returned by a previous page');

/**
 * `GET /audit/events`. Newest first (`occurredAt`, then `id`, both descending), with keyset
 * pagination: pass `nextCursor` from the previous page as `cursor`. Every filter is optional
 * and they combine with AND. There is no total count and no export: each request reads at
 * most `pageSize + 1` rows through an index.
 */
export const auditEventListQuerySchema = z
  .object({
    action: z
      .string()
      .max(100)
      .regex(AUDIT_ACTION_FORMAT, 'must be a dotted lowercase action')
      .optional(),
    category: z.enum(AUDIT_CATEGORIES).optional(),
    outcome: z.enum(AUDIT_OUTCOMES).optional(),
    actorUserId: z.uuid().optional(),
    subjectType: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/, 'must be a lowercase identifier')
      .optional(),
    subjectId: z
      .string()
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/, 'must be a record identifier')
      .optional(),
    correlationId: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{8,128}$/, 'must be a correlation ID')
      .optional(),
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    cursor: auditCursor.optional(),
    pageSize: z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/, 'must be a positive whole number')
      .transform(Number)
      .pipe(z.number().int().min(1).max(AUDIT_PAGE_SIZE_MAX))
      .optional()
      .transform((value) => value ?? 50),
  })
  .strict()
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: 'must not be after `to`',
    path: ['from'],
  })
  .refine((q) => !q.subjectId || q.subjectType, {
    message: 'requires `subjectType`',
    path: ['subjectId'],
  });
export type AuditEventListQuery = z.infer<typeof auditEventListQuerySchema>;

/**
 * One audit event as shown to `audit.read` holders. Never contains credentials, tokens,
 * request bodies or full IP addresses: `reason` and `details` were redacted when recorded
 * (and again when read), the IP address is coarsened and the user agent is omitted.
 */
export const auditEventSchema = z
  .object({
    id: z.uuid(),
    occurredAt: isoDateTime,
    action: z.string(),
    outcome: z.enum(AUDIT_OUTCOMES),
    source: z.enum(['API', 'CLI', 'SEED', 'SYSTEM']),
    actor: z
      .object({
        /** DEVICE (Phase 4 kiosk actor): no such row can exist before Batch 4.2. */
        type: z.enum(['USER', 'SYSTEM', 'CLI', 'DEVICE']),
        userId: z.uuid().nullable(),
        /** Current display name of the acting user, if the account still exists. */
        displayName: z.string().nullable(),
        /** Component or operator label for SYSTEM and CLI actors. */
        label: z.string().nullable(),
        /** The kiosk device of a DEVICE actor. */
        deviceId: z.uuid().nullable(),
      })
      .strict(),
    subject: z
      .object({
        type: z.string(),
        id: z.string().nullable(),
        /** Display name when the subject is a user account. */
        displayName: z.string().nullable(),
      })
      .strict()
      .nullable(),
    correlationId: z.string().nullable(),
    reason: z.string().nullable(),
    details: z.record(z.string(), z.unknown()).nullable(),
    /** Coarsened, e.g. `203.0.113.x`. */
    approximateIp: z.string().nullable(),
  })
  .strict();
export type AuditEvent = z.infer<typeof auditEventSchema>;

export const auditEventListResponseSchema = z
  .object({
    events: z.array(auditEventSchema),
    /** Pass as `cursor` for the next (older) page; null when there are no more. */
    nextCursor: z.string().nullable(),
  })
  .strict();
export type AuditEventListResponse = z.infer<typeof auditEventListResponseSchema>;
