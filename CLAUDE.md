# IOK-HRMS — Claude Code Working Agreement

## Mission and authority
Build a new, production-ready IOK Human Resource Management System from scratch for IOK Foundation and its programs. This is **not** a fork of or dependency on the portfolio HRMS. Read `docs/HRMS-SPEC.md`, `docs/DECISIONS.md`, and `docs/IMPLEMENTATION-PLAN.md` before planning changes.

The documentation is the current design baseline, not permission to build everything. Only the explicitly authorized phase and task may be implemented. Where the documents conflict, stop and flag the contradiction for a decision; do not silently invent an HR, employment, payroll, safety, or privacy policy.

## Strict phase gates
There are nine sequential phases. For each phase: (1) backend and database, (2) frontend, (3) integration, (4) automated and manual verification, (5) user feedback and explicit approval. **Never start the next phase without explicit approval.** For the first task, produce a detailed Phase 1 plan without coding until authorized.

Work on a feature branch and open a pull request. Do not push directly to main, merge a PR, change production data, deploy, or run destructive database operations without explicit permission. Scope PRs narrowly and provide a summary of changes, tests actually run, limitations, migration impact, and reviewer steps. Do not make tests artificially pass.

## Stack and implementation approach
- pnpm workspace; Next.js 16 + TypeScript + Tailwind for web; NestJS + TypeScript REST API; PostgreSQL + Prisma.
- Modular monolith, not microservices or generic multitenant SaaS. Avoid a Redis/worker dependency until justified.
- Railway is the intended deployment platform. Keep secrets outside source control.
- SIS-inspired responsive UI, actual IOK logo when provided, accessible forms and tables, clear permissions, and an uncluttered dashboard.
- Validation and authorization must be implemented on the API, not only in the UI. Use DB transactions and idempotency for attendance, approvals, payroll, and integrations.
- Establish automated unit, integration, and E2E regression tests appropriate to each task.

## Critical domain invariants
- A Person has many engagements and assignments, including paid and volunteer engagements simultaneously. Do not create duplicate people for multiple programs.
- One physical timed attendance session can cover multiple **authorized** overlapping assignments. Count unique physical time only once; distinguish presence, net working time, assignment allocations, and payable earnings.
- Attendance modes: TIMED (clock in/out), PRESENCE (explicit confirmation of a particular occurrence; no clock-out), NONE. Supervisor/manual entry is a *recording method*, not a measurement mode.
- Timed duties remain open while an Imam confirms a separate Salah occurrence. Unscheduled or ambiguous events are recorded and flagged, not guessed or silently discarded.
- Assignment-specific policy overrides follow Position -> Department -> Organization defaults; conflicting defaults need explicit resolution. Preserve historical policy versions. Paid/unpaid breaks are configurable and never double deducted.
- Supply teachers are administratively assigned; compensation may be hourly, daily, fixed per shift, or included in existing salary.
- Volunteers can be scheduled or walk-in, with optional web accounts; kiosk and authorized manual records both supported. Designated supervisor approves service with authorized Admin/Owner override; prevent self-approval and double-counting. Verified IOK hours are not automatically OSSD-eligible or school-approved.
- Payroll Staff has read-only profile access and may propose compensation edits, but cannot independently approve them. Approved values are effective-dated and audited.
- Payroll preparation works offline and without QuickBooks. Integration is OPTIONAL, bidirectional *where provider APIs permit*, using explicit per-category/per-pay-group data authority, conflict resolution, audit, reconciliation and safe retries. Never silently overwrite or falsely assert remote payroll finalization.

## Security and change hygiene
Never commit real employee/volunteer data, credentials, PINs, certificates, OAuth tokens, or production secrets. Use synthetic fixtures. Protect minors' data, payroll information, documents and device secrets with scoped authorization, least privilege, and audit trails. Do not treat a kiosk PIN as a full user session. Seed Owner and Payroll Staff via a secure activation flow, never committed passwords.

## Zero-cost testing (permanent constraint)
The testing and development-verification budget is **$0** (`docs/TESTING-COST-POLICY.md`; DECISIONS.md "Project-wide: $0 testing and verification").
- Never buy CI minutes, larger runners, compute, storage, paid testing, scanning or load services, or test-only Railway/database/Redis resources.
- Never enable billing or overages, or make financial commitments.
- Never change repository visibility, billing, production infrastructure or deployment configuration without explicit Owner approval.
- Use local Docker, local suites, Playwright, free open-source tools, and GitHub Actions only where confirmed free (public repository, standard runners). If Actions is unavailable, verify locally and report it as local, never as CI.
- $0 never lowers the bar: no skipped mandatory tests, weakened thresholds, reduced security coverage or disabled tests.
- If a mandatory check cannot be done for free, name the blocker, propose a free alternative, and stop for Owner approval if none exists.

## Response format for each task
State: scope, design assumptions, files touched, migrations, verification commands/results, risks, and whether approval is needed. If an external API feature (especially QuickBooks Payroll Canada) is unverified, label it an assumption and provide a safe manual fallback.

## Current status
Design documentation only; no application code has been authorized by these documents.
