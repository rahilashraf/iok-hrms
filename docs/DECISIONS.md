# IOK-HRMS — Confirmed Design Decisions
Version 1.0 — 2026-11-03. This is a consolidated decision log, not an implementation authorization.

## Product and implementation
- New standalone IOK-HRMS in a separate repository, not a portfolio-HRMS fork.
- Simple, elegant SIS-inspired UI; IOK logo on login and application chrome.
- Nine sequential development phases; backend first, frontend second, integration/test/review third, then explicit user approval before the next phase.
- Single operational IOK organization with departments and programs; maintain legal employer mappings where necessary for payroll and accounting.

## Users and permissions
- Default roles: Owner, Admin, Employee, Payroll Staff. Owners can manage custom roles and granular scoped permissions.
- Securely seeded Owner and Payroll Staff accounts; no static production passwords.
- Payroll Staff reads employee profiles, prepares payroll, and provisionally proposes salary/compensation changes; approval by independent authorized person.
- People and accounts are separate: volunteers and some employees need no application login.

## Workforce, scheduling and coverage
- One Person can hold multiple paid, unpaid, temporary, and volunteer engagements, across departments/programs.
- Only authorized overlapping assignments; standing, temporary or one-time authorization. Overlap does not mean duties are physically compatible; show warnings.
- Admin assigns supply coverage; assigned people see shifts in accounts when available.
- Supply compensation supports hourly, daily, per-shift, or included within salary.
- Scheduling supports recurring occurrences, single exceptions, partial coverage, substitutions, and unscheduled work.

## Attendance and kiosks
- Registered on-site kiosks only for self-service time punches initially. Admin/supervisor manual correction/entry permitted.
- One kiosk clock-in automatically covers *eligible authorized timed assignments*, with no double counting of unique physical time.
- Unscheduled attendance is recorded and flagged for review.
- Per-assignment attendance policy with position/department defaults and assignment overrides.
- TIMED requires clock-in/out, including salaried teachers. PRESENCE requires explicit occurrence-specific confirmation but no clock-out, e.g. an Imam for Salah. NONE is optional.
- When presence confirmation occurs during an active timed session, the timed session continues untouched. Unscheduled presence confirmations are recorded and flagged; ambiguous occurrences must be selected rather than guessed.
- Configurable paid/unpaid break rules per policy or assignment; avoid double deductions from shared sessions.
- Support both shared attendance sessions and independent assignment-level records, but preserve one unduplicated physical timeline.

## Volunteers
- Both scheduled and walk-in volunteers; voluntary web accounts are optional.
- Volunteers can record attendance at kiosks or via authorized admin/supervisor entry.
- Designated supervisor approves each service record, with Admin/Owner override. Recording and approval are separate.
- Paid and unpaid engagements may coexist for one person; prohibit duplicate credit for overlapping service.
- Track verified service and candidate Ontario high-school community involvement hours separately from school acceptance. Generate auditable verification documents; do not certify that IOK determines OSSD eligibility.

## Payroll and QuickBooks
- HRMS prepares/approves compensation, calculates approved payable entries, supports reporting and export; finalized payroll should normally be processed through QuickBooks when usable.
- **QuickBooks must never be a runtime dependency for core HRMS functionality.** Compensation, drafts, approvals, exports and reconciliation continue when disconnected.
- Supported bidirectional integration and user-controlled HRMS -> QuickBooks or QuickBooks -> HRMS override **only where the actual API/product permits**. Never assume Canadian payroll mutation APIs are available.
- Source of truth may differ by data category, legal employer, pay group or payroll run. Conflicts require visible, approved, effective-dated resolution, not silent overwrites.
- Payroll authority defaults to QuickBooks preferred, but may be HRMS, manual external, or undecided. Finalized historical records immutable; verified manual reconciliation when APIs cannot complete actions.
- QuickBooks disconnected/failed never signifies successful export, payment, official payslip, statutory deductions, or tax filings.

## Unresolved operational settings (not blockers for Phase 1)
- Exact department/program seeds and employer entity mappings.
- Specific staff break durations, overtime policies, late/early matching windows and holiday rules.
- Leave accrual and employment law implementation details.
- QuickBooks subscription, supported Canadian APIs, export layouts, and final payroll responsibilities.
- Brand assets and deployment domains.
Record new decisions in this file after explicit approval.
