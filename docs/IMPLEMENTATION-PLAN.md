# IOK-HRMS — Nine-Phase Implementation Plan
Version 1.0 — 2026-11-03

## Approval workflow
For each phase: **backend & schema -> frontend -> integration -> testing & adjustments -> explicit user approval**. No work on a subsequent phase without affirmative approval. Work through small feature branches and reviewed PRs; do not merge without permission. Treat this document as a plan, not permission to begin coding.

### Phase 1 — Foundation, branding and access control
Backend: pnpm workspace scaffolding, NestJS API, PostgreSQL/Prisma, migrations, user/session/invitation, secure Owner/Payroll Staff bootstrap, custom roles/grants, audit foundation. Frontend: login, IOK branding, responsive SIS-inspired shell, dashboard placeholder, Users and Roles management. Integration/tests: auth API, session expiry, privilege tests, setup instructions, CI. **Gate:** securely log in, manage accounts/permissions, no payroll leakage, all validation green.
### Phase 2 — Organization and workforce
Backend: one Organization, legal employers, departments, programs, positions, locations, Person/Engagement/Assignment, supervisor scopes, documents. Frontend: workforce directory, person detail and assignments. **Gate:** one person supports concurrent employee/supply/volunteer engagements; correct scoped access.
### Phase 3 — Scheduling and supply coverage
Backend: recurrence/templates, dated shift occurrences, publication, exceptions, authorizations for overlap, coverage of whole/partial shifts and pay terms. Frontend: schedule calendar and coverage board. **Gate:** legitimate School/Hifdh overlap and temporary substitute coverage without duplicate people.
### Phase 4 — Attendance, policy engine and kiosks
_Status (2026-11-19): Phase 3 functionality accepted; Phase 4 architecture formally **approved** ([`phase-4/OPEN-DECISIONS.md`](phase-4/OPEN-DECISIONS.md) §0a); **Batch 4.1** (attendance domain and policy foundation) authorized; later batches, production and safeguarding activation not authorized._
Backend: versioned policy precedence, registered kiosk PINs, events, timed sessions, explicit presence occurrences, shared allocations, configurable breaks, exceptions/corrections/approvals and idempotency. Frontend: tablet kiosk and admin attendance views. **Gate:** timed school + Hifdh once; Imam confirms Salah without closing office session; missing punch and duplicates handled.
### Phase 5 — Volunteer management
Backend: volunteer activities, scheduled and walk-in attendance linkage, manual entry, supervisor approval, eligibility assessments, verification certificates. Frontend: volunteer directory/approval, service ledger and optional volunteer portal. **Gate:** no duplicate hours, no self-approval, minors' records scoped, approved certificate traceable.
### Phase 6 — Compensation and payroll preparation
Backend: agreements, rates (salary/hour/day/shift/included/unpaid), pay groups, payable entries, proposals/approvals, immutable run snapshots, CSV export and reconciliation. Frontend: protected compensation and payroll screens. **Gate:** correct concurrent assignments and premiums; can fully prepare/approve without QuickBooks.
### Phase 7 — Optional QuickBooks integration
Backend: OAuth, provider adapter, mapping, authority policy, outbound idempotency, import where supported, conflict resolution, reconciliation and offline fallbacks. Frontend: connection status, mapping and discrepancy review. **Gate:** disconnect does not break HRMS; neither direction silently overwrites or duplicates data; Canadian payroll limitations documented.
### Phase 8 — Leave, absences and self-service
Backend: leave types, entitlements as configured, requests, approvals and schedule impacts. Frontend: self-service schedules, timesheets, leave and approved documents. **Gate:** correct person- and scope-based access and audited approvals.
### Phase 9 — Dashboards, reporting and production readiness
Backend: reporting read models and permissions, comprehensive audit review, backup/restore drill, performance hardening. Frontend: final dashboard, reports, responsive/accessibility polish. **Gate:** full integration regression, security, accessibility, operational documentation and explicit deployment approval.

## Cross-cutting completion standard
- Backend endpoints validated, scoped, authorized, transactional where needed.
- UI consistent with IOK SIS style, usable on mobile/tablet, accessible.
- Unit/integration/E2E tests for both successful operations and invalid/conflicting operations.
- No live customer data or credentials in Git; documented migrations and rollback plan.
- PR summary includes changed areas, testing commands and actual results, risks and reviewer steps.
- If a phase depends on later infrastructure, use a well-defined contract/stub, not a premature full implementation.
- All testing and verification at $0 with no lowering of standards (`docs/TESTING-COST-POLICY.md`); local results reported as local, never as CI.
- Proportionate, risk-based testing (Owner, 2026-12-25; `docs/DECISIONS.md`): IOK is a small organization. Security, authorization, privacy, accuracy, data integrity, regression, and backup and recovery are tested in full. Performance is accepted at realistic workloads with headroom (initial release: 15 employees, 3 kiosks; three consecutive passing runs), with full-scale benchmarks kept as deferred, non-blocking work reconsidered on actual growth. No new tooling, qualification infrastructure, review cycle or documentation requirement unless it addresses a material operational, security or data-integrity risk.

## First Claude Code task (plan only)
Read all four documentation files. Draft a granular Phase 1 backend-first implementation plan including DB constraints, APIs, secure bootstrap, frontend pages, CI/tests, PR sequence and acceptance gates. **Do not write code until the user approves that plan.**
