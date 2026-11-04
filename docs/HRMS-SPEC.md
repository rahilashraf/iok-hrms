# IOK-HRMS — Formal Technical Design Specification
Version 1.0 · 2026-11-03 · Status: implementation baseline, subject to review

## 1. Purpose and principles
Create a standalone, IOK-specific Human Resource Management System for Institute of Knowledge Foundation, its school, Masjid, Full-Time Hifdh, Weekend School and other programs. The interface should be simple, elegant, responsive, SIS-inspired, and display the IOK logo on login and primary application chrome. This is not the generic portfolio HRMS and must not reuse its complexity.

Core principles:
1. A unique Person can have multiple concurrent paid/unpaid engagements, assignments, programs and supervisors.
2. Scheduling indicates expected work; attendance proves presence; approvals verify work; compensation determines earnings; payroll prepares financial outcomes. Do not collapse these concepts.
3. Physically overlapping time is counted once for unique person-level hours, even when assignment-attributed hours overlap.
4. Assignment attendance mode is independent of salary/pay type.
5. Volunteers, including student volunteers, share a workforce identity but maintain distinct approved service hours and eligibility decisions.
6. QuickBooks integration is optional and independently recoverable, with controlled bidirectional override when supported.
7. Role-scoped backend authorization, auditability, effective-dated business policies and strong regression tests are required.

## 2. Architecture
- One operating Organization; Programs (the primary operational units), Positions, WorkLocations and an explicit LegalEmployer on paid engagements; Departments optional (deferred).
- **Approved organizational clarification (2026-11-04, Phase 2):** the organization is Institute of Knowledge Foundation (IOK), which is also the single current legal employer of IOK's paid personnel. IOK Islamic School, IOK Masjid, Weekend School, Full-Time Hifdh and future programs are **programs** of IOK, not separate legal employers. Programs are the primary operational units; IOK has no formal departments, so departments are optional and nothing may require them. Staff may work across multiple programs, one employment engagement may contain assignments in several programs, and programs do not create separate employment relationships. The Phase 2 amendments D1–D6 to the conceptual entities below were approved on 2026-11-04 (`docs/phase-2/OPEN-DECISIONS.md` §3).
- Modular monolith: Next.js 16 TypeScript/Tailwind web; NestJS TypeScript REST API; PostgreSQL/Prisma; pnpm workspace. Railway deployment target. Background worker/Redis only if demonstrably needed.
- REST API versioned /api/v1. API enforces authentication, authorization, tenant/organization scope (single IOK), validation, transactions, idempotency and audit events.
- Web: login with official logo, collapsible navigation, dashboard, Workforce, Scheduling, Attendance/Kiosks, Volunteers, Payroll, Leave, Reports, Users & Roles, Settings & Audit. Responsive and accessible.
- Worker categories: employees, casual/supply paid staff, regular/occasional volunteers, high-school student volunteers. These labels may overlap for the same Person.

## 3. Core relational schema (logical entities)
Entity names are conceptual, not a final Prisma migration. UUID primary keys recommended. All mutable effective-dated objects track creator, modifier, timestamps and revision as appropriate.

### Organizational
Amended 2026-11-04 (Phase 2 deviations D1, D2, approved). Single organization: no `organizationId` columns on business tables; the singleton is enforced by the database.
- Organization(id, legalName [protected], displayName, shortName?, timezone='America/Toronto' [protected], version). Exactly one row: Institute of Knowledge Foundation.
- LegalEmployer(id, legalName [protected], operatingName?, status [protected], version); required on paid engagements. One current row: Institute of Knowledge Foundation. **Legal identity** (legal names, employer status, time zone, singleton) changes only through an Owner-only, audited path; ordinary administration edits only display/operating names.
- Program(id, name, code?, description?, operational dates?, status); ProgramWorkLocation(programId, workLocationId, startDate, endDate?). Programs are the primary operational units; program associations (e.g. "administered by") are deferred and never widen access.
- Position(id, title, code?, category?, status).
- WorkLocation(id, name, address?, status). **Renamed from Location (D1).** All work locations use the organization time zone.
- Department: **optional and deferred** (Phase 2 decision P35). If introduced later: Department(id, name, parentDepartmentId?, status) with an optional `Assignment.departmentId`; never required by people, engagements, assignments, supervision or access. The former DepartmentProgram association is not used.

### People and access
- Person(id, legalName, preferredName?, contacts, status). Do not require login.
- Engagement(id, personId, kind[EMPLOYMENT,TEMPORARY_PAID,VOLUNTEER], legalEmployerId? (required iff paid), startDate, endDate?, status). Historical engagements retained. One engagement may hold assignments in several programs.
- Assignment(id, engagementId, personId, positionId, programId, workLocationId?, kind[REGULAR,SUPPLY_POOL], startDate, endDate?, status). Multiple concurrent and overlapping assignments allowed.
- **Effective periods (D5):** engagements, assignments, supervision, oversight and eligibility requirements use calendar dates (`startDate`, inclusive `endDate?`) in America/Toronto; current/upcoming/ended is derived from the local date. Scheduling and attendance instants remain timestamps and attribute to assignments by their Toronto local date.
- **Supervision (D3):** SupervisionRelationship(id, supervisorPersonId, assignmentId? XOR superviseePersonId?, kind, startDate, endDate?, status) for assignment-specific or general (person-level) supervision; ProgramOversight(id, programId, personId, role[COORDINATOR,SUPERVISOR], startDate, endDate?, status). Relationships never confer system access; access requires an effective role grant. Self-supervision, self-designation and circular supervision are prevented.
- **Documents (D6):** DocumentCategory(id, name, restricted, selfServiceVisibility, programVisible, requiresExpiry); WorkforceDocument(id, personId, categoryId, assignmentId?, title, status, currentVersionId); WorkforceDocumentVersion(id, documentId, versionNumber, storageProvider, storageKey, sha256, size, mediaType, issuedOn?, expiresOn?, uploadedBy) — immutable; DocumentVerification(id, versionId, decision, method, decidedBy, decidedAt) — append-only. Files live in provider-neutral storage; metadata and authorization in PostgreSQL.
- **Qualifications and eligibility (D4):** QualificationType(id, name, requiresExpiry, defaultValidity?); PersonQualification(id, personId, typeId, issuer?, issuedOn?, expiresOn?, evidenceVersionId?, version); QualificationVerification(id, qualificationId, qualificationVersion, decision, method, evidence, expiresOnAtDecision, decidedBy, decidedAt) — append-only, never rewritten by later expiry or edits; EligibilityRequirement(id, typeId, positionId?, programId?, engagementKind?, startDate, endDate?). Current eligibility is derived; historical EligibilityAssessment snapshots are added in the first phase that makes eligibility decisions.
- User(id, personId?, email UNIQUE, credentialState, status), Role(id, name, isProtected), Permission(key, resource, action), RolePermission(roleId, permissionKey), UserRoleGrant(userId, roleId, scopeType, scopeId?, effectiveDates), Session(id, userId, expiresAt, revokedAt?), Invitation(id, email, roleId, expiresAt, status).
- KioskDevice(id, workLocationId, name, status, credentialVersion); KioskCredential(id, personId, pinHash, effectiveDates, active). PIN is NOT a web login.

### Scheduling
- ScheduleTemplate(id, assignmentId, recurrenceRule, localStart, localEnd, timezone, effectiveDates).
- ShiftOccurrence(id, templateId?, startAt, endAt, revision, status). One occurrence per dated responsibility, including particular Salah.
- ShiftAssignment(id, occurrenceId, assignmentId, status), unique on occurrenceId+assignmentId for active allocation.
- CoverageRequirement(id, originalShiftAssignmentId?, interval, reason, status), CoverageAssignment(id, requirementId, substituteAssignmentId, interval, payArrangement, status).
- OverlapAuthorization(id, personId, assignmentPairOrScope, validFrom, validTo, approverId, status). Standing, temporary and one-time approvals; distinguish authorized overlap from physically incompatible work.
- ScheduleException(id, occurrenceId, reason, type, status).

### Attendance policy and events
- AttendancePolicy(id, measurementType[TIMED,PRESENCE,NONE], recordingMethods, clockRules, matchWindows, approvalRules, breakPolicyId?, version).
- PolicyDefault(id, scopeType[POSITION,DEPARTMENT,ORGANIZATION], scopeId, policyId, effectiveDates). DEPARTMENT applies only if departments are introduced; otherwise precedence skips it.
- AssignmentPolicyOverride(id, assignmentId, policyId, effectiveDates).
- BreakPolicy(id, paid/unpaid rule definitions, recordingMethod, thresholds).
- PolicySnapshot(id, resolvedPolicy, version). Precedence: assignment override > position > department > organization. Equal-specificity conflict needs configuration resolution; never random.
- AttendanceEvent(id, personId, deviceId?, eventType, source, occurredAt, idempotencyKey UNIQUE, immutable original payload reference). Device and event clock trusted and captured server-side.
- AttendanceSession(id, personId, startedAt, endedAt?, revision, status). One open physical timed session/person in normal kiosk flow; physical intervals calculated as UNION, never summed across assignments.
- AttendanceAllocation(id, sessionId, shiftAssignmentId?, assignmentId, coveredInterval, status), validated against eligibility/overlap authorization.
- PresenceConfirmation(id, personId, shiftAssignmentId?, provisionalOccurrenceRef?, occurredAt, status); accepted person+occurrence confirmations unique; no fabricated endAt.
- BreakRecord(id, sessionId, startedAt, endedAt, isPaid, source), deduplicated in physical/net hours.
- AttendanceException(id, type, personId, sourceRecordId, status, severity), AttendanceCorrection(id, targetId, proposedChange, acceptedChange?, reason, status), AttendanceApproval(id, targetRevision, reviewerId, decision).
- Unscheduled timed or presence events are **recorded and flagged**; ambiguous occurrence selection requires user/supervisor resolution. Do not guess.
- Presence duty explicitly confirmed even when a TIMED office session is open; confirmation does not close/open a physical session.

### Volunteers
- VolunteerActivity(id, programId?, supervisorId, plannedWindow?, serviceCategory).
- VolunteerServiceRecord(id, personId, volunteerEngagementId, activityId?, attendanceRef?, serviceInterval, entryMethod[KIOSK,MANUAL], status, revision).
- VolunteerApproval(id, recordId, recordRevision, reviewerId, decision, approvedMinutes, reason?).
- CommunityInvolvementAssessment(id, recordId, candidateMinutes, eligibilityReview, schoolAcceptanceStatus).
- VolunteerCertificate(id, personId, approvedRecordVersionRefs, documentKey, issuedBy, issuedAt, status).
- Scheduled and walk-in service supported; optional volunteer login; supervisor or authorized Admin/Owner approval required. No self approval. Manual/kiosk duplicates must not double count; certified unique hours are interval union. School acceptance of Ontario community hours is NOT guaranteed or certified by IOK.

### Compensation and payroll
- CompensationAgreement(id, engagementId, assignmentId?, payType[SALARY,HOURLY,DAILY,PER_SHIFT,ALLOWANCE,INCLUDED,UNPAID], rate, currency, validFrom, validTo?, revision).
- PayComponent(id, code, category, active).
- PayGroup(id, legalEmployerId, frequency, authorityPolicyId).
- PayrollPeriod(id, payGroupId, startsAt, endsAt, cutoffAt).
- PayableEntry(id, personId, agreementId, sourceRef, quantity, amount, approvalState).
- PayrollRun(id, periodId, revision, status, authorityMode, approvedSnapshotId?).
- PayrollLine(id, runId, personId, componentId, amount, sourceRefs).
- PayrollApproval(id, runId, approvedRevision, reviewerId, decision).
- PayrollFinalization(id, runId, processor, externalRef?, verifiedAt?, verificationStatus).
- PayrollReconciliation(id, runId, expectedTotals, actualTotals, mismatchSummary, status).
- PayrollDocument(id, personId, runId, kind[PREPARATION_SUMMARY,OFFICIAL_PAYSLIP], issuingAuthority, fileRef).
- Salaried employees still require timed punches when configured. Overlapping assignment durations do not independently increase unique physical hours, net hours or overtime. Explicit supplemental compensation is allowed and auditable.
- Finalized run snapshots immutable; adjustments/reversals instead of in-place updates. Tax and statutory processing requires jurisdiction-specific validation before production.

### Integration and audit
- IntegrationConnection(id, provider, status, externalAccountRef, credentialsSecretRef).
- IntegrationMapping(id, provider, internalType, internalId, externalType, externalId).
- IntegrationOutbox(id, stableOperationKey UNIQUE, approvedPayloadRef, status, attempts).
- IntegrationExecution(id, outboxId, requestHash, remoteRef?, outcome).
- ReconciliationIssue(id, category, internalRef, externalRef?, status, resolution, approvedBy).
- PayrollAuthorityPolicy(id, payGroupId, mode[QUICKBOOKS,HRMS,MANUAL_EXTERNAL,UNDECIDED], validFrom, validTo?, approver).
- AuditEvent(id, actorId?, action, subject, timestamp, safeDiff, reason?, correlationId, source). Avoid copying secrets/full sensitive records to logs.
- Authority can differ by data category/pay group/legal employer and can be explicitly overridden with approval; never allow uncontrolled dual-master writes. Keep mapping, conflict review and synchronization distinct.

## 4. Attendance state machines and data rules
- TIMED session: OPEN -> CLOSED -> PENDING_REVIEW -> APPROVED, with exceptions, disputed status and superseding corrections; missing clock-out remains unresolved, never invented.
- PRESENCE: EXPECTED -> CONFIRMED, or RECORDED -> FLAGGED -> CONFIRMED/REJECTED for unscheduled/ambiguous events; correction SUPERSEDES original.
- Shift assignment fulfilment: EXPECTED -> EVIDENCED -> APPROVED/EXCEPTION/REJECTED. Scheduled != physically present != completed != paid.
- Volunteer service: RECORDED -> PENDING_APPROVAL -> APPROVED/REJECTED -> optional CERTIFIED; post-certificate corrections revoke/reissue document version.
- Compensation proposal: DRAFT -> SUBMITTED -> APPROVED/REJECTED; effective dates apply to approved rate only.
- Payroll: DRAFT -> VALIDATED -> APPROVED (immutable snapshot) -> PROCESSING -> VERIFIED/RECONCILED. Failure states do not imply externally paid.
- Unique physical duration = union of verified physical intervals. Net time deducts unpaid breaks exactly once at employee level. Assignment-specific payable treatment resolved separately. Presence has no duration.
- Kiosk auto-matches authorized eligible TIMED shifts to one open session; PRESENCE is a specific explicit action. Supports on-site registered devices only for worker self-service.

## 5. Approvals, security and privacy
- Default roles: OWNER, ADMIN, EMPLOYEE, PAYROLL_STAFF. Create custom roles with scoped permission grants (SELF, ASSIGNED_PEOPLE, PROGRAM, DEPARTMENT, ORGANIZATION).
- Owner and Payroll Staff accounts securely seeded via non-hardcoded bootstrap; Owner protected. Payroll Staff may see limited profiles, view compensation, propose edits and prepare runs, not self-approve compensation.
- Supervisor verifies volunteer service, with authorized Admin/Owner override requiring reason. No self approval. Payroll changes and payroll runs require permitted independent approvers.
- Approval links exact subject revision; changes while pending invalidate stale approvals.
- API checks all access; protect HR, payroll, volunteer minor information, documents and audit records. Restrict kiosk sessions; hashed PINs, device registration/revocation, rate limits, no profile access via PIN.
- Encryption in transit, secure secret storage, retention and deletion policy, backup and restore tests. Store minimal data for minors.

## 6. QuickBooks contract
- Integration must be DISABLED/UNCONNECTED safely, with HRMS continuing attendance, compensation display, payroll drafts and approvals, CSV exports, and manual reconciliation.
- Bidirectional import/export *only for supported fields and available API access*; verify exact QuickBooks Online Canada payroll product/API before promising salary mutation, paycheck issuance or tax filing.
- Authority preference by category and applicable pay group/employer. Default: QuickBooks preferred for final payroll; HRMS authoritative for workforce, schedules and attendance. Support HRMS->QuickBooks or QuickBooks->HRMS controlled override, or keep discrepancy pending.
- Reconcile conflicting values; show effective dates and provenance. Do not silently overwrite. Integrations never retroactively change approved payroll snapshots.
- Outbox and idempotency; resolve ambiguous remote timeouts before retry. If API cannot make change, create manual action and mark pending, never "synced".
- Official pay statements are issued by the verified processor, distinguished from HRMS preparation summaries.

## 7. Module contracts
- Identity: authenticate/invite/revoke; grant scoped roles; issue device credentials securely.
- Workforce: manage Person/Engagement/Assignment and eligibility; publish authorized information.
- Organization: manage programs, positions and work locations; Owner-only changes to protected legal identity; departments optional (deferred).
- Scheduling: create occurrences and supply coverage; resolve and authorize overlaps; no false attendance.
- Attendance: ResolveEffectivePolicy, ResolveEligibleAssignments, RecordAttendanceEvent, AllocateAttendance, ApproveAttendanceCorrection; no direct payroll calculations.
- Volunteers: SubmitServiceHours, ApproveServiceHours, AssessCommunityInvolvement, IssueVerification; distinct from payroll.
- Compensation: propose/approve effective-dated agreements; derive eligible payable inputs.
- Payroll: CalculatePayableEntries, PreparePayrollRun, ApprovePayrollRun, ExportPayrollSnapshot, ReconcilePayroll.
- QuickBooks adapter: connect/map/export/import/reconcile; no mandatory dependency; no silent authoritative writes.
- Reports: scoped read-only projections, not independent financial engines.
- Audit: append-only audit history with sensitive-value redaction.

## 8. Acceptance requirements
Minimum mandatory regression cases:
1. School 8:30–15:30 and Hifdh 11:00–13:00: one clock-in/out; 7h unique physical presence, overlapping assignment attribution; no automatic 9h payroll.
2. Imam confirms Fajr: one specific PRESENCE event, no clock-out or generated hours.
3. Imam with timed office session confirms Dhuhr; office timed session remains open.
4. Ambiguous or unscheduled Salah confirmation recorded and flagged, never silently matched.
5. Concurrent duplicate kiosk submissions produce one event/session; no duplicate unique hours.
6. Shared session with unpaid break deducts at most once; paid break follows policy.
7. Missing clock-out creates exception, not synthetic end time.
8. Admin schedules paid supply coverage for someone with primary assignment; one identity and authorized compensation.
9. Walk-in volunteer kiosk and supervisor manual entries are reconciled; service requires authorized approval and cannot be self-approved.
10. Student verified hours and school-accepted community hours are distinguishable; no automatic OSSD qualification.
11. Payroll proposal unapproved does not change active rate; overlapping duties create extra pay only when agreed.
12. QuickBooks disconnected: all core screens, pay drafts, approval and CSV export work.
13. HRMS/QuickBooks compensation mismatch requires approved resolution; sync failure is visible; duplicate export prevented.
14. Unauthorized roles cannot access salary/volunteer minor data or bypass API permissions.
15. Historical approved policy/compensation/payroll and issued certificates preserve revisions.

## 9. Nine release phases
See `docs/IMPLEMENTATION-PLAN.md` for scoped phases and approval gates. Order: (1) Foundation/Access, (2) Organization/Workforce, (3) Scheduling/Supply, (4) Attendance/Kiosks, (5) Volunteers, (6) Compensation/Payroll, (7) QuickBooks, (8) Leave/Self-Service, (9) Dashboard/Reports/Production.

## 10. Open configuration decisions
Exact program configuration (the organization and sole legal employer are now confirmed), brand assets, breaks and overtime rules, leave rules, screening and local privacy policy, QuickBooks Canada subscriptions/API access, deployment domains, and statutory payroll authority need confirmation in their respective phases. None licenses guessing in code. No implementation is authorized by this specification alone.
