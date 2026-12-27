# IOK-HRMS — Confirmed Design Decisions

Version 1.0 — 2026-11-03. This is a consolidated decision log, not an implementation authorization.

## Project-wide: $0 testing and verification (Owner, 2026-12-22; permanent)

- The testing and development-verification budget is $0 for every remaining phase. Paid testing infrastructure is never a prerequisite for development.
- Engineering standards, thresholds and security coverage are not lowered to fit it.
- Rules, the free route for each verification activity, and the known limitations: `docs/TESTING-COST-POLICY.md`.
- Exceptions only by explicit Owner decision recorded here, with activity, cap, duration and reason.
- **Clarifications (Owner, 2026-12-22):**
  - The R2 paid reference-host plan and every other paid testing service are not authorized.
  - P4-R4 is verified on an existing, temporarily dedicated computer, qualified as in `docs/perf/REFERENCE-MACHINE.md`. Until then it is an outstanding verification requirement; thresholds are unchanged.
    - **Amended 2026-12-25** (next section): this applies to the **full-scale** part of P4-R4, which no longer blocks the initial release. The initial release uses the proportionate method below.
  - Railway-specific checks run on the existing or eventually authorized deployment, with synthetic data. This is not authorization to deploy or modify production.
  - No real employee data on a local machine without explicit approval.
  - CI coverage, post-merge verification, repository visibility, billing, runner types and spending limits are unchanged.

## Project-wide: proportionate, risk-based acceptance (Owner, 2026-12-25)

**Context.** IOK-HRMS is an internal application for a small organization, not enterprise software. The immediate need is about 10–12 employees and two Samsung tablets, with a firm operational deadline of December 31, 2026.

**Two levels of acceptance, kept separate:**

- **Initial-release acceptance** blocks the initial operational release.
- **Full-scale benchmark qualification** is deferred, non-blocking future scalability work. It is reconsidered on the organization's actual growth. It is not waived or passed: its gates stay **Open**, with their thresholds unchanged.

**Initial-release acceptance:**

1. **Retained in full:** security, authorization, privacy, attendance accuracy, data integrity, regression, and backup and recovery testing.
2. **Performance workloads:** realistic, at 15 employees and 3 kiosks. This is headroom beyond the actual need.
3. **Thresholds:** the existing thresholds apply to these workloads. None is relaxed. Functional assertions are not weakened, and failures are never concealed.
4. **Repetitions:** three consecutive passing runs per performance spec, in enforce mode, on the release candidate commit, instead of ten. Every run is recorded, failed runs included.
5. **Sustained load:** one realistic 30-minute session. It replaces the two 120-minute sessions proposed for the initial workforce.
6. **Machine conditions:** recorded with the results:
   - hardware, OS, Docker allocation, power state and other load;
   - the CPU benchmark values and the `pg_test_fsync` disk measurement.

   Meaningful anomalies are investigated and reported. CPU calibration (the ±5% rule) is **not** a pass/fail gate for initial-release acceptance.

7. **The Owner's MacBook session of 2026-12-25.** Detailed record: the MacBook runbook (PR #80).
   - **Session:** 10 runs of the CI scheduling smoke, made with an earlier script version whose `pg_test_fsync` capture was defective.
   - **Result:** 10 of 10 runs passed; no nonzero exit status; all 10 logs passing.
   - **CPU calibration:** 33 of 33 samples; median 766 ms, minimum 742 ms, maximum 954 ms; 5 of 33 samples outside ±5%. `cpuOutsideFivePercent` was the only failed check in `verdict.json`.
   - **Disk values:** `/tmp` 65 and 61 µs; PGDATA 88 and 84 µs. They came from the defective capture, so they are recorded only and not relied on.
   - **Under the original policy:** formal reference-machine qualification **FAILED** (`cpuOutsideFivePercent`). P4-R4 and the full-scale qualification are **not passed**. They stay outstanding as deferred, non-blocking work.
   - **Under this decision:** the session is kept as preliminary performance evidence and is not repeated, by Owner direction. The corrected disk latency is measured at the start and end of every IP-1 to IP-4 session, so no separate disk session is required.

**Deferred, non-blocking (full-scale benchmark qualification):**

- the four P4-R4 gates at their existing workloads (TEST-AND-ACCEPTANCE-PLAN §3);
- 10-of-10 runs on a reference machine qualified as in `docs/perf/REFERENCE-MACHINE.md`;
- the S31-scale attendance run;
- the 120-minute sustained sessions.

**Remaining roadmap.** Every remaining phase uses the same proportionate, risk-based approach. The depth of testing follows the risk. No new tooling, qualification infrastructure, review cycle or documentation requirement is added unless it addresses a material operational, security or data-integrity risk.

**Unchanged:**

- the permanent $0 testing policy;
- no merge, deployment, provisioning or spending without explicit Owner authorization;
- no gate is marked passed without recorded evidence.

**Where it applies:** TESTING-COST-POLICY §5 L1 and §5a; `docs/perf/REFERENCE-MACHINE.md`; PERF-TIMING-POLICY §4; phase-4 ROADMAP §3 (P4-R4), TEST-AND-ACCEPTANCE-PLAN §3, MVP-ACCEPTANCE-AND-GATE-PLAN §5.6 (gate classification), OPEN-DECISIONS §0n; IMPLEMENTATION-PLAN.

## December 31 operational launch decisions (Owner, 2026-12-25)

These apply the proportionate acceptance above to the December 31, 2026 launch. Nothing here authorizes a merge, deployment, provisioning or spending.

1. **Migration credential (R-TF3-3, PR #83 review; `docs/SECURITY-OPERATIONS.md` on that branch).** Migrations run in a separate run-to-completion migration service or an equivalent isolated release job. The migration (owner) credential is absent from the running API. There is no permanently running fourth service. The exact Railway build and runtime exposure, the credential lifecycle and the cost must be verified. Outside release windows the owner login is disabled where that is operationally safe; it must be proved that the next migration can reactivate it through an independently authorized administrator (amended 2026-12-25, single-administrator operating model below: through the designated administrator). Nothing is provisioned and nothing is spent until separately authorized. Supersedes PR #83's earlier conditional option A (owner credential held by the `api` service).
2. **S4 (PR #83 review finding: the runtime login's own persistent settings).** The transaction isolation level is fixed in the connection configuration. The residual ability of the runtime login to change its own password is **accepted**, provided the existing detection and recovery procedures are verified.
3. **N8 (PR #83 review finding).** The default `PUBLIC` `CONNECT` privilege on the application database is revoked. Explicit grants for the roles that need it are kept, and application operations and migrations are verified afterwards.
4. **IP-4 lock waits (option C).** The 15 ms limit stays for lock waits caused by kiosk capture. Scheduler and recalculation waits are reported separately and bounded below the transaction timeout. The 400 ms kiosk operation limit and every correctness assertion are unchanged.
5. **IP-4 comparison.** The first 7.5 minutes are compared with the final 7.5 minutes of the 30-minute session. The existing drift and memory limits are unchanged.
6. **Settlement.** A reported settlement period of 30–60 minutes is accepted for initial operations, provided attendance records remain correct, the pending status is visible and stale results cannot be approved. Settlement is never reported as completed before the work has actually finished.
7. **Release checks.** The scheduling smoke runs three consecutive times, in enforce mode, on the release commit. The original ≥ 50 person-days/second full-scale target is preserved and reported as **deferred, not passed**.
8. **Salah / PRESENCE.** PRESENCE attendance is excluded from the December 31 launch. The launch covers regular employee TIMED attendance only. PRESENCE remains built and tested, but is not part of the launch.
9. **Minor items.**
   - The warning-banner contrast issue is fixed before launch.
   - D-5 (PR #86, cross-program BUSY disclosure audit): the coverage audit treats coverage held by the changed assignment as that assignment's own commitment (confirmed).
   - The attendance-days-affected enhancement is deferred until after launch.
10. **IP-1 to IP-4 thresholds.** The thresholds and interpretations proposed in PR #85 (`docs/perf/INITIAL-WORKFORCE-ACCEPTANCE.md`) are approved, as amended by items 4 to 6 above.

**Gates.** TF1–TF6, P4-R1 to P4-R5, B13-5 and the performance gates stay **Open** until verified with recorded evidence.

## Owner decision package approvals (Owner, 2026-12-25)

The Owner approved items 1, 2, 3, 4, 5, 6, 7, 9, 11, 14, 15, 20 and 21 of `docs/phase-4/OWNER-DECISION-PACKAGE.md` as recommended, with the qualifications below (record: phase-4/OPEN-DECISIONS.md §0ao). **Approving a decision is not a completed technical verification, and does not close a release gate.** Nothing here authorizes a merge, deployment, provisioning, billing change or spending.

1. **TF1/TF2:** formally closed, on the implementation, tests and review merged in PR #74.
2. **TF3/B13-5 residuals:** accepted: the runtime login can change harmless session settings on itself; any future connection pooler must preserve the required connection options; the migration login-window script is verified by the rehearsal, not CI. Database role separation and other controls are not weakened. Not an authorization to merge PR #83, and D-14 is not complete.
3. **TF4:** option A. The database-level exception-reopening guard is deferred; API enforcement is retained. Residual risk and deferred improvement recorded.
4. **TF5 (E11):** the remediation procedure for unverifiable historical accounts is approved. Not applicable to the initial fresh production database.
5. **TF6 (E8):** option A. For the initial deployment, the completed synthetic migration rehearsal and a successful migration onto an empty database are accepted. Once real production data exists, every later migration needs a rehearsal against a restored backup. Production migration verification and the recovery drill are not waived.
6. **P4-R1, interim retention:** until IOK approves a formal records and privacy policy, attendance, kiosk and timesheet records are retained and not deleted automatically; data removed by authorized corrections may remain in provider backups until those backups expire; final retention periods are set by the formal records policy. This is interim, not permanent approval of indefinite retention.
7. **P4-R3 and F3 (4), privacy:** signed off for the initial scope only: adult employees, TIMED attendance only, no attendance participation by minors or volunteers. Employee IDs may exist for all workforce profiles, but an ID grants no attendance eligibility. Further privacy and security review is required before expanding the scope.
8. **Kiosk runbook (item 9):** KIOSK-SECURITY and KIOSK-TABLET-VERIFICATION approved, including enrollment, device loss, revocation, key handling and T1–T12. The documents are updated consistently with PR #90's employee ID. Physical tablet verification remains mandatory.
9. **IP-4 drift rule (item 11):** option A. The final-window p95 must not exceed 1.2 × the initial-window p95, over the approved 7.5-minute windows. The threshold is not changed after release-run results are seen.
10. **Railway spending controls (item 14, Option D):** on the existing Hobby plan, a US$15 usage alert and a US$25 hard limit; no plan upgrade. The Owner configures the billing controls. The billing semantics and the consequences of reaching the hard limit are documented in RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2. Not an authorization for provisioning, deployment, paid testing or additional infrastructure. Development and testing remain $0. **Superseded 2026-12-26 in part:** the US$25 hard limit is removed ("Railway spending controls amended" below).
11. **Recovery targets (item 15):** RPO at most 24 hours of data loss; RTO at most 4 hours; parallel paper attendance during the initial operational period. Verified by the required recovery drill; reassessed before parallel paper records stop.
12. **Phases 1 and 2 (item 20):** formally accepted on their acceptance records and the Owner's manual UAT. The employee ID requirement stays mandatory before the initial production deployment. Untested functionality is not classified as passed.
13. **Go-live criteria (item 21):** G1–G10, O1–O7 and the attendance accuracy requirements approved, with the employee ID requirement and the December 30 attendance-policy deadline. Approval of the criteria does not mean any gate has passed; each needs its documented evidence or an explicitly authorized disposition.

**Still open:** item 8 (IOK public egress IPs), item 10 (MacBook release runs and any resulting decision), items 12–13 (remaining PR merges, each separately), item 16 (provisioning and deployment), item 17 (release-window administrator), item 18 (Owners, authorized personnel, second schedule publisher), item 19 (Program record names), item 22 (physical tablet verification). Items 17, 18 and 19 were decided later the same day (next section).


## Single-administrator operating model (Owner, 2026-12-25)

IOK has one IT and software administrator. Requiring several independent technical administrators is not proportionate to IOK's current size and staffing. The Owner decided (decision package items 17, 18 and 19; record: phase-4/OPEN-DECISIONS.md §0ap):

1. **Release and migration-window administrator (item 17).** Rahil Ashraf is the sole HRMS Owner and IT administrator, and performs both application releases and the migration-window administration (opening and closing the owner login as the Railway `postgres` superuser).
2. **Personnel (item 18).** Rahil Ashraf is the sole HRMS Owner. A second Owner and a second schedule publisher are optional and deferred. The system keeps supporting additional Owners and administrators; none is required solely to satisfy initial deployment governance.
3. **Program record names (item 19).** Exactly "IOK Foundation" and "IOK Islamic School".

**Amendments.** This amends, for the single-administrator arrangement:

- R-TF3-3 (item 1 of "December 31 operational launch decisions" above): "reactivate it through an independently authorized administrator" now reads "reactivate it through the designated administrator, following the documented window procedure and the release record below".
- "Owner recovery (Batch 10)" and "MFA recovery (Batch 6b)" below: the "two-person, audited database procedure" and "keep at least two Owners" become the single-Owner recovery procedure in `docs/BACKUP-RECOVERY.md` §6a (prevention mandatory at launch; the database break-glass procedure documented and rehearsed before go-live, O-SA1).

**Retained unchanged (no technical control is weakened):** runtime and migration role separation; restricted runtime database permissions; temporary owner-login windows (NOLOGIN outside a release, a new password for every window); migration credential isolation (absent from the running API) and rotation; verification after every release that migration access is disabled (the close step and D-14); documented release and recovery procedures; MFA for the Owner; the in-code prohibitions on self-approval, self-entry, own-account administration and own employee-ID assignment or correction.

**PR #83 is unchanged and needs no change.** Its role scripts require only "a PostgreSQL superuser" as the administrator, and its SECURITY-OPERATIONS already allows the same person to hold the administrator and release-operator duties. D-14 remains mandatory on the deployment.

**Employee ID self-correction (reconciled with ID-2/PR #90 decision 3).** The prohibition stays in code: nobody may assign or correct the employee ID of a Person linked to their own account. For the sole Owner's own Person record the rule is procedural: the ID is entered correctly at creation (checked twice against the HR record before saving). If a correction is ever needed while no second Owner exists, it is an exceptional action with a written reason, entered in the release record and reviewed in the next monthly audit review. Honest limitation: a sole Owner's account cannot be linked to their own Person (linking one's own account is refused, `own_account_link`, and only an Owner can link an Owner), so the system will not recognise that Person as "self" and will not technically block the action. **No additional implementation is necessary before launch, and the case does not arise while no Owner Person exists (O-SA2):** the in-code rule is unchanged, the case is rare, and the compensating controls below detect it.

**Residual risks** of having no independent oversight:

- R-SA1: releases, migrations and owner-login windows are performed and checked by the same person.
- R-SA2: Owner actions (account changes, protected reads, employee-ID corrections, overrides) are not reviewed by a second administrator.
- R-SA3: the self-checks rely on account-to-Person links the sole Owner cannot create, so the sole Owner could act on their own Person record if one existed (attendance approval, manual entry, corrections, employee ID) without a technical block.
- R-SA4: single point of failure: absence, lockout or loss of the authenticator and recovery codes stops all administration (kiosk attendance itself does not depend on the Owner account).
- R-SA5: insider risk is not mitigated by a second person.

**Compensating controls (proportionate, no new feature):**

- C-SA1 (R-SA1): a written **release record** for every release: date, commit, migrations applied, owner-login window opened and closed times, the D-14 result, and confirmation that the owner login is closed again (`rolcanlogin = false`). Kept with the deployment documents.
- C-SA2 (R-SA1): the owner-login window is closed and the closure verified at the end of every release, without exception; the next release opens a new window with a new password.
- C-SA3 (R-SA1, R-SA2): Railway activity history, database logs and the application audit log are retained (per the approved interim retention).
- C-SA4 (R-SA2, R-SA3): a **monthly self-review** of the audit log using a fixed checklist (Owner actions, protected reads, employee-ID assignments and corrections, account and role changes, overrides, any action on the Owner's own Person), with the export kept; and a **quarterly sign-off by an IOK officer** (for example the board chair or treasurer), a non-technical attestation that the reviews happened. The officer receives no system access.
- C-SA5 (R-SA3): **binding procedural rule:** the Owner does not take part in attendance (O-SA2) and has no workforce profile, attendance enrollment, kiosk PIN, schedule or timesheet. The Owner never creates a Person for themselves, and never uses approval, manual entry, corrections, allocation decisions or employee-ID assignment or correction on any record of their own. C-SA4 is the detective control (any Person matching the Owner is a finding).
- C-SA6 (R-SA4): recovery prevention is mandatory before go-live (BACKUP-RECOVERY §6a): password manager; MFA with the same authenticator secret also on a secured backup device (a recovery code signs in but cannot re-enroll MFA, so this matters most); the 10 recovery codes printed and stored in two separate secure places, one copy sealed with an IOK officer.
- C-SA7 (R-SA4, R-SA5): add a second Owner when staffing allows; the system supports it without change.

**Open items O-SA1 and O-SA2: DECIDED 2026-12-25 (below).**

### O-SA1 and O-SA2 (Owner, 2026-12-25)

- **O-SA1, emergency database recovery:** a documented and **rehearsed** minimum viable break-glass database recovery procedure (BACKUP-RECOVERY §6a (d)) is **required before go-live**: the exact SQL written, rehearsed successfully on a synthetic local database, and the rehearsal recorded. Further scripting and automation are deferred to **January 15, 2027**, provided the initial procedure is sufficient and verified. Not deferred: the actual recovery capability, credential security, the prevention controls (§6a (a)) and the required recovery drill.
- **O-SA2, Owner attendance: RESOLVED.** Rahil Ashraf does not clock in or out; the role is HRMS administration only. Rahil Ashraf remains the sole HRMS Owner and IT administrator. No attendance enrollment, kiosk PIN, work schedule or timesheet approval arrangement is required for the administrative account, and no workforce profile is created solely because an administrative account exists. A second Owner and a second schedule publisher are optional and deferred. The Owner self-approval and employee-ID self-correction prohibitions are retained. No additional attendance approval workflow or exception is introduced for this account. Not to be asked again unless the operational scope changes.
- **Effect on the single-administrator controls:** R-SA3 is reduced, because no Owner Person record exists to act on; C-SA5 is the rule above and C-SA4 detects a breach. The employee-ID self-correction case for the Owner's own Person does not arise while no such Person exists.

## Employee ID decisions ID-1 to ID-5 (Owner, 2026-12-25)

Record: `docs/phase-4/EMPLOYEE-ID.md`. Closes MVP open question E9 (OPEN-DECISIONS §0ar).

- **ID-1 (approved).** The existing attendance number becomes the Person's permanent **employee ID**. There is no second identifier: the same value is shown on the profile and in the directory, searched, and typed at the kiosk with a separate private PIN. PIN issue, reset, suspension, restoration, unlock and revocation never change it, and it is kept across assignment changes, deactivation and reactivation.
- **ID-2 (option B).** Only an **Owner** may correct an existing employee ID, with a mandatory reason and a durable audit record and profile-history entry. The previous ID is **retired permanently**: never reusable by anyone, including the same Person. Historical attendance stays attributed to the Person (attendance is keyed by Person, not by the ID).
- **ID-3 (approved).** Anyone authorized to create workforce profiles (`workforce.manage`, organization-wide) assigns the ID at creation, and may assign one to a legacy profile that has none. Never to oneself.
- **ID-4 (approved).** IDs that differ only by leading zeros are the same ID and are refused (`00123` and `123` and `0123` cannot coexist; with 5–10 digits, `01234` and `001234` cannot). The representation entered is preserved exactly. Enforced by a database unique index on the zero-stripped value, not by a read-then-insert check.
- **ID-5 (approved).** No random generation. The ID is entered manually at profile creation (required by the API), 5 to 10 digits (0–9). The previous random attendance-number assignment is removed.
- **Enforcement.** Format, uniqueness, zero-equivalence and permanence are enforced in PostgreSQL (CHECK, unique indexes, an append-only reservation table whose only permitted change is retirement) and by the API; the UI only mirrors them.
- **Follow-up decisions (Owner, 2026-12-25, on PR #90; EMPLOYEE-ID.md §9):**
  1. **Required for every workforce profile**, including volunteers and minors (age-protected Persons). Holding an employee ID, with or without a PIN, grants no attendance or kiosk eligibility and no permission.
  2. **Audit redaction exemption, narrowly.** Only the explicitly named audit-detail fields `employeeId` and `previousEmployeeId`, at the top level of the details and only when the value is a valid employee ID, keep a 9-digit value. General SIN detection, free-text redaction (including reasons) and every other sensitive-data rule are unchanged.
  3. **No self-correction.** An Owner never corrects their own employee ID; another Owner must.
  4. **No all-zero ID**, at any length, refused by the database (CHECK on both tables), the API and contracts, the web forms and the kiosk. Otherwise valid IDs with leading zeros stay allowed. The migration refuses, and rewrites nothing, if an all-zero number already exists.

## Railway spending controls amended (Owner, 2026-12-26)

Amends decision package item 14 (Option D; "Owner decision package approvals" item 10 above). Record: RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2 (identical to phase-4/INITIAL-DEPLOYMENT-PLAN.md §10.3); phase-4/OPEN-DECISIONS.md §0as.

- **No hard spending limit.** HRMS runs on the existing Hobby subscription without a Railway hard spending limit. Reason: the hard limit applies to the Owner's entire workspace, including the separate existing SIS project, and the Owner does not want either application automatically interrupted because of combined resource usage. This supersedes the US$25 hard-limit requirement approved on 2026-12-25.
- **Retained:** the existing workspace usage alerts (already configured by the Owner); replica limits on each HRMS service (proposed: `api`, `web` and PostgreSQL each 1 vCPU and 1 GB, adjusted from synthetic-phase usage); minimal infrastructure (three services, one environment); the existing Hobby subscription with no plan upgrade; regular usage monitoring.
- **Monitoring:** HRMS resource usage is checked on the HRMS project's own usage page daily during the first two weeks of actual production operation, then weekly. The alerts are workspace-wide and include SIS, so they cannot isolate HRMS and may fire because of SIS usage.
- **Residual financial risk (accepted):** there is no automatic spending cutoff, so an anomaly is stopped only by the Owner acting on an alert or a usage check. Compute is bounded only by the per-service replica limits: at most about 3 × ($20 + $10) = US$90 a month if all three services ran at their caps for a whole billing cycle; storage and backups add a few dollars; network egress is not capped ($0.05 per GB; for example, 1 TB is about US$50). Expected usage stays about US$6–12 a month. Taxes and card fees are extra.
- **Response:** on an alert or unexpected usage the Owner checks HRMS project usage the same day. Stopping or scaling down an HRMS service is the Owner's manual decision, with the paper attendance procedure while it is down. SIS is never modified.
- **Not authorized:** provisioning, deployment, paid testing, a subscription upgrade, SIS changes or Railway setting changes. Development and testing remain $0. All other mandatory release and acceptance gates are unchanged.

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
- One kiosk clock-in automatically covers _eligible authorized timed assignments_, with no double counting of unique physical time.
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

- Exact program configuration (entered by IOK through the application; example program names are not seeded). The organization, the sole legal employer and the optional status of departments were confirmed on 2026-11-04 (below).
- Specific staff break durations, overtime policies, late/early matching windows and holiday rules.
- Leave accrual and employment law implementation details.
- QuickBooks subscription, supported Canadian APIs, export layouts, and final payroll responsibilities.
- Brand assets and deployment domains.
  Record new decisions in this file after explicit approval.

## Phase 1 decisions (approved 2026-11-03 with the Phase 1 plan)

The Phase 1 architecture and 10-batch sequence were approved, subject to these decisions.

- **Mail (Q1):** pluggable mail service. Initially, authorized one-time activation links are delivered by the inviting administrator; self-service email workflows are enabled when an email provider is configured.
- **MFA (Q2):** TOTP MFA in Phase 1, mandatory for Owner, Admin and Payroll Staff, with recovery codes, safe enrollment and recovery procedures.
- **Roles and audit (Q3):** only Owner manages custom roles by default. Audit-log access is its own permission and is not granted automatically to all Admins.
- **Owners (Q4):** multiple Owners allowed; the last active Owner is protected; emergency Owner recovery is secure, audited, and must not become an unrestricted privilege-escalation path.
- **Payroll Staff (Q5):** normally invited by an Owner through the UI, with a secure bootstrap command as fallback. Users may hold multiple roles, subject to strict privilege-escalation and self-approval protections. The seeded Payroll Staff role follows least privilege.
- **Sessions (Q6):** configurable; defaults 30-minute idle and 12-hour absolute timeout.
- **Scopes (Q7):** in Phase 1 only ORGANIZATION and SELF scopes are active; ASSIGNED_PEOPLE, PROGRAM and DEPARTMENT are reserved until Phase 2.
- **Branding (Q8):** replaceable placeholder logo and design tokens initially; the final UI must follow the IOK SIS design language.
- **Topology (Q9):** private backend behind same-origin frontend API forwarding; secure cookies, proxy trust and CSRF protection must be verified on Railway.
- **Password reset (Q10):** administrator-assisted reset initially; self-service email recovery once an email provider is configured.
- **Audit UI (Q11):** a simple, permission-controlled, read-only audit-log interface is part of Phase 1.
- **Deferrals (Q12):** Organization and Person records are deferred to Phase 2 (`User.personId` added then).
- **Language (Q13):** English only initially; UI text structured for future localization.
- **Lockout:** progressive, temporary login lockouts; never indefinite account lockout.
- **Secrets in logs:** invitation, recovery, MFA and bootstrap secrets never appear in ordinary logs.
- **Stack versions:** evaluate NestJS 12 and use the latest stable compatible versions with all dependencies pinned. Batch 1 outcome: NestJS 12.3.2, Prisma 7.10.1 (the npm `latest` tag pointed at an 8.0 release candidate, so the latest stable 7.x was chosen), TypeScript 6.0.3 (TypeScript 7 is not yet supported by typescript-eslint), Node.js 24 LTS, pnpm 10.34.9 (latest 10.x maintenance line; pnpm 11/12 to be evaluated separately), PostgreSQL 17 in CI/Docker.

## Phase 1 batch decisions

- **Built-in roles (approved 2026-11-03, Batch 5):** the four built-in roles are immutable through the API. Owners customize access using custom roles.
- **Account links (Batch 5):** invitations and administrator resets use single-use, expiring links whose token is stored only as a SHA-256 hash and travels in the URL fragment. Activation and reset never sign the user in; they sign in normally afterwards (the single sign-in path where MFA will be enforced). Acceptance re-authorises the inviter and the roles at that moment.
- **Payroll Staff setup (Batch 5, refines Q5):** Payroll Staff are invited by an Owner through the invitation API (the UI follows). No separate Payroll Staff bootstrap command exists: the only state in which nobody can invite is "no Owner", which the one-time Owner bootstrap covers, and a second command that grants a privileged role without an authenticated, authorised actor would be an unrestricted escalation path. Revisit only with an explicit decision.
- **Owner bootstrap (Batch 5):** an operator-run CLI creates a one-time Owner activation link (never a password). It works only while no active Owner exists and has no HTTP endpoint. Emergency Owner recovery remains a separate, deferred design.
- **User administration (Batch 6):** administering another account (edit, deactivate, reactivate, view or end its sessions, reset its password) requires being able to grant every role it holds or is invited with (deactivated accounts: the roles held at deactivation). Nobody administers their own account through these endpoints; self-service endpoints cover one's own sessions and password.
- **Deactivation and reactivation (Batch 6):** deactivation revokes the account's sessions, pending invitation and reset links, and **all its role grants** (reason `ACCOUNT_DEACTIVATED`, history kept). Reactivation restores no roles and no password: the account becomes ACTIVE with RESET_REQUIRED and a one-time reset link; roles are granted again explicitly. Deactivation is the only "soft delete"; nothing is hard-deleted.
- **Email changes (Batch 6, deferred):** administrators cannot change an account's email in Phase 1. A verified email-change workflow (link to the new address, notice to the old) is deferred until an email provider exists; see `docs/USER-ADMINISTRATION.md`.
- **MFA policy (Batch 6b, implements Q2):** TOTP is required when any currently effective grant is Owner, Admin or Payroll Staff, or confers any permission beyond the holder's own data (so custom roles cannot weaken it); SELF-only (Employee) accounts may enrol voluntarily, and an enrolled account always uses MFA. The decision is made on the server on every request from the grants used for authorisation; a password-only session that becomes privileged gets `403 MFA_REQUIRED` and must sign in again.
- **MFA sign-in (Batch 6b):** after a correct password, MFA accounts receive a short-lived, single-purpose challenge (VERIFY, or enrollment-only ENROLL), never a session; the session is issued only by the transaction that verifies the second factor. MFA attempts share the progressive lockout with password attempts but are bounded by their challenge rather than refused by the lock (avoiding a permanent lockout). TOTP secrets are AES-256-GCM encrypted with an environment key required in every environment.
- **MFA recovery (Batch 6b):** recovery codes (80-bit, hashed, single use) for users; administrative reset only with account control and separation of duties (one administrator may not reset both the password and the MFA of an account within 24 hours). Password resets never remove MFA. Emergency recovery of a sole Owner without authenticator or codes remains deferred; keep at least two Owners (amended 2026-12-25: a sole Owner is approved; see the single-administrator operating model and `docs/BACKUP-RECOVERY.md` §6a).
- **Web app foundation (Batch 7, implements Q9):** the Next.js app forwards same-origin `/api/v1/*` to the private API through an allowlisting forwarder (fixed destination, validated paths, header allowlists, `no-store`); the API has no CORS. Page guards and menu visibility are usability only; the API authorises every request. Sign-in material (MFA challenges, recovery codes) lives in memory only. Details: `docs/FRONTEND.md`.
- **Placeholder brand (Batch 7, refines Q8):** no official IOK logo is in the repository, so the UI uses a text monogram and placeholder design tokens defined in one place; no logo was invented or downloaded. Replace once IOK supplies assets.
- **Navigation for unbuilt modules (Batch 7):** sidebar items appear only when the user's permissions cover the module; modules not built yet are shown disabled with the phase they arrive in, never as working links or pages.
- **Official MFA app (approved 2026-11-03, Batch 7):** Google Authenticator is the official and only recommended MFA application; user-facing screens and documentation name only it. The TOTP implementation is unchanged, and the app is neither detected nor enforced (standard TOTP codes do not identify the generating app).
- **Administration navigation (Batch 8, as proposed in the Batch 8 authorization):** an "Administration" sidebar group with Users, Invitations and Roles & Permissions; account security (sessions, password and MFA resets) lives on the user detail page. Each entry needs the matching organisation-wide permission, so SELF-scoped access (Employees) sees no administration. The pages use the existing Batch 4–6b APIs without backend changes; whether the signed-in user controls a particular account is left to the API, whose refusal is shown in place.
- **Audit log viewer (Batch 9, implements Q11 and Q3):** read-only `GET /audit/events` behind `audit.read` organisation-wide (activated from RESERVED by migration; Owner holds it, Admin does not, custom roles may include it). Keyset pagination newest first (time, then id), at most 100 per page, no total count and no export. Responses omit full IP addresses and user agents and re-redact reasons and details. Reads are not themselves audited yet (deferred).
- **Client IP trust boundary (Batch 9, security fix):** the web forwarder no longer relays the browser's `X-Forwarded-For`; it forwards one validated address taken from the hop appended by `WEB_TRUSTED_PROXY_HOPS` trusted proxies (Railway: 1; local: 0, none forwarded), and the API trusts exactly one hop (`TRUST_PROXY_HOPS=1`). Railway's edge behaviour must be verified in Batch 10.
- **Production configuration guards (Batch 10, security hardening):** in production the API refuses to start unless `TRUST_PROXY_HOPS=1`, the rate limiter is enabled, and the MFA key is not one of the published synthetic test keys. The web server refuses to start unless `API_INTERNAL_URL` and `WEB_TRUSTED_PROXY_HOPS` are set explicitly. Messages name the variable, never its value. Railway deployments start with `WEB_TRUSTED_PROXY_HOPS=0` until check D-4 confirms the edge appends the client address (`docs/DEPLOYMENT.md`).
- **Client address from `X-Real-IP` on Railway (2026-12-27, D-4/D-8 finding):** on Railway the last `X-Forwarded-For` entry is not the client (observed: one client `srcIp` in Railway's HTTP log, three different non-client addresses recorded by the API; their owner was not established), so `WEB_TRUSTED_PROXY_HOPS=1` keyed rate limits, audit/session addresses and the kiosk network check on those addresses. New opt-in `WEB_CLIENT_IP_HEADER=x-real-ip` (requires hops ≥ 1) takes exactly one valid IPv4/IPv6 literal from `X-Real-IP` and never falls back to `X-Forwarded-For`; anything else forwards no address (fail closed to the shared web-server bucket). Default (`x-forwarded-for`) behaviour is unchanged. Trusting `X-Real-IP` depends on Railway overwriting a client-supplied value, which must be proven by D-4 with a forged `X-Real-IP`; API `TRUST_PROXY_HOPS=1` is unchanged. Accepted IPv6 values are canonicalised (IPv4-mapped forms become IPv4) so one client has one key; requests without a usable value are counted in a once-a-minute warning (no value logged). Tracked limitation: per-IP limits key on single IPv6 addresses (rotation within a /64 escapes them; per-account limits still apply). Rollback is `WEB_CLIENT_IP_HEADER` unset plus `WEB_TRUSTED_PROXY_HOPS=0`.
- **HSTS (Batch 10, pending IOK's domain decision):** the public web app sends `Strict-Transport-Security: max-age=31536000` in production. `includeSubDomains` and `preload` are not set, because they affect every IOK subdomain; IOK decides.
- **Rate-limit store (Batch 10, confirms the single-instance assumption):** request and sign-in rate limits stay in memory per API instance; the progressive account lockout is in the database. Phase 1 runs one API instance. A shared store (PostgreSQL or Redis) is a future decision, not added for hypothetical scale.
- **Owner recovery (Batch 10):** no emergency Owner-access bypass is implemented. Prevention (two or more Owners, recovery codes in a safe, MFA key escrow) is the control; a two-person, audited database procedure must be designed and approved by IOK before go-live (`docs/BACKUP-RECOVERY.md`). Amended 2026-12-25 (single-administrator operating model): a single-Owner procedure, BACKUP-RECOVERY §6a; its database break-glass procedure (§6a (d)) is required, documented and rehearsed, before go-live (O-SA1, decided 2026-12-25).

## Phase 2 organizational clarification (approved 2026-11-04)

These were stated by IOK as approved business requirements in the Phase 2 design revision. The rest of the Phase 2 design remains a proposal until approved (`docs/phase-2/`).

- **One organization:** Institute of Knowledge Foundation (IOK). Single-organization system; no multi-tenant infrastructure.
- **One legal employer:** Institute of Knowledge Foundation is the sole current legal employer of IOK's paid personnel. IOK Islamic School, IOK Masjid, Weekend School and Full-Time Hifdh are not separate legal employers. A legal-employer abstraction is kept for future flexibility without multi-employer workflow complexity.
- **Programs are the primary operational units:** configurable records (for example IOK Masjid, IOK Islamic School, Weekend School, Full-Time Hifdh, future programs); example names are not hardcoded.
- **Departments are optional:** IOK has no formal departments; people, engagements, assignments, supervision and scoped access must work without any department record.
- **Staff may work across multiple programs** with one Person identity.
- **One employment engagement may contain assignments in multiple programs.**
- **Programs do not create separate employment relationships.**

## Phase 2 design decisions (approved 2026-11-04, PR #13 review)

The overall program-centred Phase 2 architecture (`docs/phase-2/`) is approved, with these decisions. Later-batch decisions remain open until their gates.

- **Roadmap (P34):** the 13-batch Phase 2 sequence (2.12 merge optional); each batch needs its own authorization.
- **Departments (P35):** deferred entirely (no table, API, UI or `assignments.department_id`); the DEPARTMENT scope stays inert. Introduction later is additive.
- **WorkLocation (P5, D1):** the location entity is `WorkLocation`.
- **No organization ids (P6, D2):** singleton `organizations` row; no `organization_id` on business tables.
- **Legal employer (P36):** one seeded Institute of Knowledge Foundation row; no create or deactivate path in Phase 2.
- **Programs (P38):** optional informational operational dates and optional program–work-location links; neither affects access.
- **Time zone (P47):** all work locations use America/Toronto.
- **Position category (P3):** optional free text.
- **Admin organization management (P12a):** ADMIN holds `organization.read` and `organization.manage` (programs, positions, work locations, operating/display names, ordinary configuration).
- **Protected legal identity (safeguard on P12a and P36):** legal identity is distinct from display/operating names. The organization's legal name and the legal employer's legal name and status are changed only through an Owner-only, non-delegable permission (`organization.manage_identity`) with a reason, typed confirmation and audit; the time zone and the singleton are changed only by a reviewed migration. Database triggers refuse these changes on any other path. ADMIN can never hold the identity permission (non-delegable permissions belong only to OWNER).
- **Specification deviations D1–D6** approved and applied to `HRMS-SPEC.md` §3: WorkLocation; no organization ids; assignment + person supervision + program oversight (no access by designation); preserved append-only qualification-verification evidence with derived current eligibility; calendar-date effective periods in America/Toronto; documents with immutable versions and append-only verifications.

## Phase 2 Batch 2.3 decisions (approved by IOK 2026-11-04)

Approved with the Batch 2.3 authorization. P10, P14, P16 and every later-batch decision remain open or deferred; nothing here implies their approval. Implementation notes: `docs/phase-2/BATCH-2.3-NOTES.md`.

- **Date of birth (P7):** not required for every Person; collected only for an identifiable legal or operational purpose (including age-specific rules). The age threshold is 18 (Ontario). A missing date of birth never blocks creating a Person, and age protection works without one.
- **Age classification and protection (P39):** every new Person has an explicit `ageCategory` (`KNOWN_ADULT`, `KNOWN_MINOR`, `UNKNOWN`) with no default. `UNKNOWN` is protected exactly like `KNOWN_MINOR`. Conflicting evidence resolves to the more protective interpretation; nobody uncertain is treated as an adult. Reclassification needs explicit authority (`workforce.manage` + `workforce.read_minors`, organization-wide), a reason, the record version and an audit event.
- **Emergency contacts (P8):** optional; name, optional relationship, phone and priority only; protected tier-2 data; never required to create a Person.
- **Excluded information (P9):** no Social Insurance Number, home or residential address, banking details, medical or health information or photographs in Phase 2: not in tables, API schemas, fixtures or frontend code. Genuine payroll needs are revisited in Phase 6 with a separate privacy review.
- **Duplicate detection (P13):** deterministic rules only (exact normalized legal name, exact work email, exact work phone); no fuzzy, external or `pg_trgm` similarity matching. Possible duplicates go through the confirmation workflow without exposing Persons the caller may not see; confirmations are recorded and audited.
- **Audited protected reads (P31):** reads of protected personal details and of protected history are audited (document downloads when that module exists); routine directory queries are not. Audit records never contain raw protected values.
- **Organization-wide Person management (P32):** `workforce.manage` is organization-wide only. Program-scoped managers never create or edit the central Person identity; they will manage authorized assignments through later workflows.
- **Employee self-access (P12b):** Employees may read their own protected details once their account is securely linked to a Person (Batch 2.5); no self-edits in Phase 2. `documents.read` SELF belongs to Batch 2.10. The built-in EMPLOYEE role (SELF scope only) holds `workforce.read_protected`, added by the protected built-in-role migration `20261106130000_employee_self_protected_details`; ADMIN and PAYROLL_STAFF do not hold it.
- **P12b implementation clarification: Employee delegation (approved by IOK 2026-11-04):** the Phase 1 rule that an actor may delegate only permissions they hold organization-wide is kept, with exactly one exception: `workforce.read_protected` in the **built-in EMPLOYEE role granted at SELF scope** (`BUILT_IN_SELF_GRANT_EXCEPTIONS` in `apps/api/src/access/delegation.ts`). So an authorized Admin can invite, grant and administer Employees without holding that permission, whose effect is limited to the grantee's own records. It does not apply to custom roles, other built-in roles, other scopes or custom-role definitions, and it changes nothing about self-grants, Owner delegation, session validation, MFA or built-in-role integrity. Batch 2.5 remains the boundary for linking accounts to Persons and for self-service Person endpoints.

## Phase 2 Batch 2.4 decisions (approved by IOK 2026-11-04)

Approved with the Batch 2.4 authorization (engagements and assignments backend). Every later-batch decision remains open; nothing here implies its approval. Implementation notes: `docs/phase-2/BATCH-2.4-NOTES.md`.

- **Concurrent engagements (P15, revised):** a Person may hold several engagements at once, including paid and volunteer engagements simultaneously. Engagements of different kinds never warn. An overlapping engagement of the **same kind** is refused with `409 POSSIBLE_DUPLICATE` until it is resubmitted with a justification (`concurrentJustification`), which is stored and audited (`workforce.engagement.concurrent_confirmed`). There is no database exclusion constraint (P19 withdrawn). An idempotent replay returns the original response and never creates a second engagement.
- **Employment categories (P17):** optional `FULL_TIME`, `PART_TIME`, `FIXED_TERM`, `CASUAL`; descriptive only (no rules depend on them); allowed only on paid kinds (`EMPLOYMENT`, `TEMPORARY_PAID`), never on `VOLUNTEER`.
- **End reasons (P18):** `COMPLETED`, `RESIGNED`, `ENDED_BY_ORGANIZATION`, `OTHER`, required when ending an engagement or assignment. The free-text reason is kept only in workforce revisions and audit events.
- **Program required (P20, revised):** every assignment names an active program (`program_id` NOT NULL). There is no department model; organization-wide work uses a program IOK defines.
- **Calendar-date periods (D5, confirmed for implementation):** engagement and assignment periods are calendar dates in America/Toronto with an inclusive end date. Phases (`upcoming`, `current`, `ended`) are derived from today's organization date at read time; no background job changes records when a date passes.

## Phase 2 Batch 2.5 implementation clarifications (2026-11-04, for review)

Batch 2.5 (account linking backend) implements the approved design (ARCHITECTURE §4.6–§4.7,
API-CONTRACTS §4); it needed no new decision. Clarifications, recorded in
`docs/phase-2/BATCH-2.5-NOTES.md` and awaiting review with the PR:

- **Decision (IOK, 2026-11-04, PR #18 review): SELF access to Person data is restricted to
  `/me/*` for Batch 2.5.** A SELF grant covers the caller's own linked Person only through
  `GET /me/person`, `GET /me/person/protected-details` and `GET /me/assignments`.
  `/people/:id` (and its sub-routes), `/engagements/:id` and `/assignments/:id` stay
  organization-scoped, as in Batches 2.3 and 2.4, so own-record history, revision reasons and
  record ids are not exposed through them. This is narrower than API-CONTRACTS `Cov(person)`.
  Widening SELF to those routes needs a separate decision; the resolver already supports it,
  so the change would be additive.
- **Defence-in-depth trigger** `users_person_link_guard`: a new link needs an ACTIVE Person and
  a non-deactivated account, and an account is never re-pointed without unlinking first.
- **`linked_account_active`** is raised when the linked account is not DEACTIVATED.
- Lists use the `{items}` envelope; link responses carry tier-1 summaries with new versions.

## Phase 2 Batch 2.6 implementation clarifications (2026-11-05, for review)

Batch 2.6 (workforce frontend) adds no decision and no backend change. Recorded in
`docs/phase-2/BATCH-2.6-NOTES.md`:

- **P10 remains open.** My record is read-only (the recommended behaviour); no self-editing is
  implemented. P10 still needs IOK's explicit final confirmation.
- **SELF access stays on `/me/*`** (the Batch 2.5 decision); the profile and directory pages are
  never opened to SELF-only accounts.

## Phase 2 Batch 2.7 decisions (approved by IOK 2026-11-06)

Approved with the Batch 2.7 authorization (supervision and oversight backend). P21's
three-relationship model (D3) remains approved. **P40 remains deferred to Batch 2.8**, as do
P22, P11 and P24; nothing here implies their approval. Implementation notes:
`docs/phase-2/BATCH-2.7-NOTES.md`.

- **Who may supervise (P33):** any ACTIVE Person with a current engagement of any kind,
  volunteers included, may be named supervisor.
- **Circular supervision (P41):** overlapping person-level (general) supervision cycles are
  refused (A → B → … → A, at any date the relationships share), and so is overlapping mutual
  assignment supervision within the same program. Mutual assignment supervision across
  different programs is permitted with a warning.
- **Program oversight (P45):** informational oversight of a program with the designations
  `COORDINATOR` and `SUPERVISOR`, managed organization-wide (`assignments.manage`
  organization-wide). A designation confers no HRMS access of any kind.
- **Relationships are not permissions (P21, D3; unchanged):** assignment supervision, person
  (general) supervision and program oversight are effective-dated records. None of them
  creates, changes or implies a role grant; access arrives only with explicit scoped grants
  (Batch 2.8).

## Phase 2 Batch 2.7 implementation clarifications (2026-11-06, for review)

Batch 2.7 implements the approved P21, P33, P41 and P45. The following interpretations go beyond
their exact wording and await review with the PR (details in
`docs/phase-2/BATCH-2.7-NOTES.md`, "Implementation clarifications"):

- P33 eligibility also applies to oversight designations, and is checked when a relationship is
  created; nothing ends automatically when a supervisor's engagement ends, and a Person with open
  relationships or designations cannot be deactivated until they are ended explicitly.
- At most one ACTIVE PRIMARY relationship per target on any date; no overlapping duplicate from
  the same supervisor.
- Ending an assignment ends its supervision on the same day (refused if a relationship would
  start later); cancelling it cancels its supervision; a program with current or upcoming
  oversight cannot be deactivated.
- Reasons are kept in revisions and audit events only (no `reason` column).
- Age-protected supervisors are not named on `GET /me/assignments` to callers without
  `workforce.read_minors`.

## Phase 2 Batch 2.8 decisions (approved by IOK 2026-11-06)

Approved exactly as recommended, with the Batch 2.8 authorization (program and supervisor scope
authorization backend). Implementation notes: `docs/phase-2/BATCH-2.8-NOTES.md`.

- **Person-level supervision access (P40):** an ASSIGNED_PEOPLE grant covers a general
  supervisee's profile and all of their current and upcoming assignments. General supervision
  still confers nothing without an independent access grant, and only organization-wide
  `assignments.manage` can establish general supervision.
- **Effective-date access (P22):** PROGRAM coverage includes current and upcoming assignments.
  After an assignment's inclusive end date it confers no scoped coverage, beginning the
  following calendar day (America/Toronto). Organization-wide readers keep history.
- **Invitations (P11):** scoped grants cannot be assigned through invitations; they are
  configured after account activation. The Phase 1 invitation tables are unchanged.
- **Custom roles (P24):** the recommended HR Officer, Safeguarding Officer, Program Manager,
  Supervisor and Records Reconciler roles are documented, not seeded; an Owner creates them.

## Phase 2 Batch 2.8 review amendments (approved by IOK 2026-11-06, PR #21 review)

Decided during the review of PR #21, before merge. They narrow access or add audit detail only;
no approved rule is widened. Details: `docs/phase-2/BATCH-2.8-NOTES.md` ("Review amendments")
and `docs/phase-2/BATCH-2.8-SECURITY-REVIEW.md`.

- **History program context (Q1):** narrows ARCHITECTURE §8.3 and PERMISSIONS-AND-SCOPES
  ("revisions filtered by entity coverage"). Every unit-scope reader (PROGRAM and
  ASSIGNED_PEOPLE alike) sees an assignment's revisions, and those of supervision on it, only
  when the program each revision recorded equals the assignment's current program. After a
  transfer, the destination program does not see the history written in the previous program.
  Organization-wide readers keep complete history. Person, work-contact and engagement revisions
  are not program-specific and are unchanged.
- **Transfer reason (Q2):** the free-text reason of a `transferred` assignment revision is
  withheld (`null`) from unit-scope readers; the revision itself is shown. Organization-wide
  readers see the reason.
- **Deactivating a supervisor anchor (Q3):** amends the Batch 2.5 contract ("the account is not
  changed" on Person deactivation) only in that deactivation is now **refused** (`409
  CONFLICT`) while an unrevoked, unexpired ASSIGNED_PEOPLE grant is anchored to the Person.
  Nothing is revoked automatically: an authorized account administrator revokes the grants first
  through the access API (Phase 1 account-control rules unchanged). A database trigger enforces
  the same rule (also for a change to `MERGED`), so reactivation can never restore supervisor
  access by itself. The account itself is still not changed by deactivation.
- **Coverage extension audit marker (Q4):** when an assignment creation or transfer gives the
  actor coverage of the Person (`workforce.read`, `read_minors` or `read_protected`) that they
  did not have before, the audit event carries `coverageExtended: true` and
  `extendedPermissions`; otherwise neither field is present.
- **Recording (Q5):** these amendments are recorded here, beside the Batch 2.8 decisions; the
  earlier Batch 2.5 text is left as written and amended by this entry.
- **F4 (security review finding 4): Option 1, accept and document.** Creating an assignment in a
  covered program for a Person the caller can already see extends the caller's PROGRAM-scoped
  coverage, including `read_protected` held at PROGRAM scope, from the moment of creation (P22
  counts upcoming assignments, however far ahead they start). Audited by the creation event (with
  the Q4 marker) and by every protected-details read.
- **Previous-program supervision (R1, approved 2026-11-06):** PROGRAM and ASSIGNED_PEOPLE readers
  do not see assignment-supervision relationships that ended before the assignment's most recent
  transfer into its current program (lists, end/cancel lookups and history). Current and upcoming
  relationships stay, subject to the other checks. Organization-wide readers see everything; no
  relationship record is altered or deleted. The cutoff is the organization-local date of the
  latest `transferred` revision; when an assignment's revisions cannot support it (none, or the
  latest does not record the current program), every ended relationship is hidden from unit
  scopes (fail closed). A database trigger now refuses any program change committed without its
  transfer revision.
- **Supervision ending on the transfer day (L2, approved 2026-11-06):** for PROGRAM and
  ASSIGNED_PEOPLE readers, an assignment-supervision relationship ending on the assignment's
  transfer date stays visible on that date (inclusive end dates) and is hidden from the
  following America/Toronto calendar day. It uses the same verified transfer cutoff and
  request-local date as R1, still fails closed where the history is untrustworthy, and changes
  no record, audit history or effective-date semantics; organization-wide readers keep complete
  history; current and upcoming relationships stay, subject to R7 and age protection.
- **Supervisor-Person visibility (R7, fix required, 2026-11-06):** a unit-scope reader is given
  another Person's name or id in a supervision or oversight projection only when their
  `workforce.read` covers that Person (and `workforce.read_minors` when age-protected), or when
  it is the reader's own linked Person. Applies to `GET /assignments/:id/supervision`,
  `GET /people/:id/supervision`, `primarySupervisor`, supervision history revisions, supervision
  end/cancel lookups (`404` otherwise) and program oversight listed through PROGRAM-scoped
  `workforce.read`. Unchanged: organization-wide readers, `organization.read` holders on
  oversight (Batch 2.7), and `/me/assignments` (self-service supervisor names, Batch 2.7); SELF
  grants are not used.


## Phase 2 Batch 2.10 decisions (approved by IOK 2026-11-07)

Approved with the Batch 2.10 (documents, qualifications, eligibility and Google Drive
integration, backend) authorization. Development uses synthetic files and mocked Google Drive
API responses only.

- **P12c (approved):** the built-in ADMIN role receives non-restricted `documents.read` and
  `documents.manage`. ADMIN does **not** receive `documents.verify`, `documents.read_restricted`,
  `workforce.read_protected`, `workforce.read_minors` or `workforce.merge` through this change.
- **P23 (approved):** restricted document categories require organization-wide
  `documents.read_restricted`. The only exception is explicitly permitted SELF access where the
  category's self-service visibility allows it. Restricted documents are never reachable through
  PROGRAM or ASSIGNED_PEOPLE scopes alone. A restricted category's self-service visibility
  defaults to `HIDDEN`.
- **P26 (approved):** no document categories or qualification types are seeded.
- **P29 (approved):** at most 10 MB per upload; PDF, JPEG and PNG only (checked by content
  signature, not by the declared type); 30 uploads per user per 10 minutes.
- **P43 (approved):** production document endpoints stay unavailable (`503`) until approved
  storage and the required safeguards are configured. Production never falls back to local or
  memory storage; the API refuses to start in production with either configured.
- **P44 (approved):** historical eligibility-decision snapshots are deferred to Phase 3 or 5.
  All qualification verification evidence is preserved now (append-only, tied to an exact
  qualification version and exact document versions).
- **EMPLOYEE self-read (approved):** the built-in EMPLOYEE role receives `documents.read` at
  SELF scope. It reaches only the caller's own linked Person, only for categories whose
  self-service visibility is `VISIBLE`. It confers no document management, no verification, no
  restricted organizational access and no access to other people's documents; protected-
  information and age-protection rules still apply.
- **Google Drive identity (approved, subject to IOK confirming its Workspace supports it):** a
  dedicated Google Cloud service account, added to the HRMS Shared Drive as **Contributor**
  (`writer`), not Content manager. Contributor can create files but cannot move or delete them;
  it can still edit existing files, so the role alone does not make evidence immutable. Required
  safeguards: one Drive file per version; SHA-256 integrity checks; no intentional overwriting;
  restricted Shared Drive membership; detection of missing or altered files; audit records and
  independent backups; no public sharing links; no document access that bypasses HRMS
  authorization. The OAuth scope is `drive.file` only; whether it suffices for every required
  operation must be verified against a synthetic test Shared Drive before use. There is no
  automatic fallback to a broader scope or a higher Shared Drive role. Domain-wide delegation is
  **not** approved.
- **Orphaned Drive objects (approved):** durable, database-backed tracking and reconciliation.
  When a Drive upload succeeds but the PostgreSQL transaction fails, HRMS records (or later
  recovers) the object identifier, marks it for administrator review and never exposes it as an
  HRMS document. Cleanup is a documented manual procedure performed by a separately authorized
  Shared Drive administrator; HRMS performs no automatic quarantine move or deletion.
- **P28 (partially decided):** Google Drive is the intended provider. Still open: Canadian data
  residency (not to be relaxed without IOK's explicit approval), Workspace edition capabilities,
  Shared Drive configuration, final authentication setup, retention and version protection,
  independent backups, credential management and recovery procedures.
- **P30 (open):** no real employee document may be uploaded to production until a scanning
  system and the related safeguards are reviewed and approved. Batch 2.10 implements no malware
  scanning; every version records the explicit scan status `NOT_SCANNED`.

## Phase 2 Batch 2.10 review decisions (approved by IOK 2026-11-07, PR #23)

- **Decision 12 (approved):** changes that declassify a restricted category or change its
  self-service or program visibility require organization-wide `documents.read_restricted` in
  addition to `organization.manage`. The security fix (H1) and its regression test stay.
- **Decision 13 (approved):** qualifications are person-level records. PROGRAM and
  ASSIGNED_PEOPLE readers with effective `documents.read` coverage of a Person may view that
  Person's qualifications. Eligibility remains narrowed to assignments the reader covers.
  Evidence document ids, metadata, version details and downloads must independently satisfy
  document authorization; restricted or otherwise inaccessible evidence is never exposed merely
  because its qualification is visible.
- **Decision 14 (approved):** person-level documents in categories explicitly configured with
  `programVisible` may be accessible across the Person's covered programs without a
  transfer-date cut-off. Assignment-linked documents keep their transfer-history protections.
  Restricted-document and age-protection rules are unchanged. The Batch 2.11 category UI must
  explain the privacy implications of enabling program visibility.

## Phase 2 Batch 2.10 implementation clarifications (2026-11-07, for review)

Details in `docs/phase-2/BATCH-2.10-NOTES.md` (clarifications 1–14) and
`BATCH-2.10-SECURITY-REVIEW.md`. In short: self-service document reads at `/me/documents`
(SELF reaches `/me/*` only); restricted documents need organization-wide `documents.read` **and**
`documents.read_restricted`; changing who may see a restricted category also needs
`documents.read_restricted` (security review H1); a new document must be visible to its uploader;
assignment-linked documents follow R1-style transfer protection; a qualification decision is never
made by its creator or the author of the decided version; orphans replace the earlier
"compensating delete"; the EMPLOYEE/SELF delegation exception also covers `documents.read`.

## Phase 2 Batch 2.13 security decisions (approved by IOK 2026-11-08, PR #25)

Approved after the Batch 2.13 security review (`phase-2/BATCH-2.13-SECURITY-REVIEW.md`).

- **B13-1: account linking needs protected-details authority (closes security finding H1).**
  - **What changes:**
    - Linking and unlinking a user account to or from a Person now also require
      **organization-wide `workforce.read_protected`**. Every earlier requirement stays:
      organization-wide `workforce.manage` and `users.manage`, account control, Person
      visibility, no self-link, state and version checks.
    - Ordinary Administrators can no longer link or unlink, even accounts they invited, activated
      or otherwise control. Owners and HR Officers (custom role with `workforce.read_protected`)
      may, subject to every existing restriction.
    - Successful reads of `GET /me/person/protected-details` are audited
      (`workforce.person.protected_viewed`, `view: self_protected_details`) in accordance with P31.
      This reverses the Batch 2.5 clarification "not audited (own data)".
    - `/me` document downloads keep their existing audit. No audit event contains protected values
      or document contents.
  - **What it amends:**
    - the Batch 2.5 linking policy (ARCHITECTURE §4.6, rule 1);
    - acceptance scenario A8 (the linking actor);
    - the P12b clarification's reliance on Batch 2.5 as the linking boundary.
  - **Tests:** `account-link-escalation.int-spec.ts` (the full attack chain),
    `account-link.int-spec.ts`, `workforce.e2e.ts` A8.
- **B13-2: verification decision order (ratified).**
  - Two identical consecutive decisions on the same document or qualification version do not both
    succeed: the second gets `409 CONFLICT`.
  - A permitted change of decision (for example VERIFIED → REVOKED) appends a new record.
  - History and evidence are preserved.
- **B13-3: qualification separation of duties (ratified).**
  - The author of a qualification correction cannot verify that corrected version, even holding
    `documents.verify`.
  - The existing restrictions on the subject (the Person), the creator and other disallowed
    verifiers are unchanged.
- **B13-4: `workforce.manage` requires `workforce.read` in a role.**
  - **Enforcement:** it applies through role validation on creation, on every edit and on reactivation (`400`
    otherwise), from `PERMISSION_DEPENDENCIES` in `packages/contracts/src/permissions.ts`.
  - **Remediation, without broadening:** a custom role created before the rule is never changed
    automatically and confers **no** `workforce.manage` (fail closed) until an Owner adds
    `workforce.read` or removes `workforce.manage`. The query to find such roles is in
    `ACCESS-CONTROL.md`.
  - **Built-in roles:** unaffected (Owner and Admin hold both).
- **B13-5: separate database roles in production.**
  - A migration/owner role owns the schema; the runtime role has DML only and cannot disable
    integrity triggers.
  - Documented in `SECURITY-OPERATIONS.md` ("Database roles"), with permissions and a rollout
    procedure.
  - Production credentials are **not** changed and nothing is deployed in Batch 2.13.
- **B13-6: recovery of accounts linked to a Person (approved 2026-11-08; closes re-review finding
  A1; modifies the approved Phase 1 account-administration rules).**
  - **Rule:** for an account linked to a Person, the administrative operations that can make it
    usable by their operator also require organization-wide `workforce.read_protected`:
    - password reset;
    - MFA reset;
    - reactivation;
    - invitation reissue;
    - a new invitation for the email of a pending linked account (it reuses the account; added
      after the independent re-review, finding F1).

    All existing requirements stay: `users.manage`, account control, delegation, no
    self-management, separation of duties.
  - **Enforcement:** inside the transaction and before any token is created; refusals are audited
    without secrets.
  - **Links issued before a link:** linking an account revokes its pending reset links and expires
    a pending invitation link (reissuable by an authorized person). A link handed out before the
    account was linked therefore cannot take it over.
  - **Remaining delivery risk:** recovery links are still delivered manually to the authorized
    operator. That workflow is documented as **not production-ready** for linked accounts; it is
    allowed only under the restricted procedure in `USER-ADMINISTRATION.md` until decision
    **B13-7** (secure delivery) is made.
  - **Credentials set before the link (re-review F2):** resolved by decision **B13-8** below.
  - **Tests:** `account-recovery-escalation.int-spec.ts` (chains 1–9, plus 4b for the new-invitation
    path).
- **B13-7: delivery of recovery links for accounts linked to a Person (approved 2026-11-08).**
  - **Production requirement:** before recovery of linked accounts is enabled in production,
    recovery links must be delivered **directly to a previously verified, employee-controlled
    channel**, never to the operator. Not built in this batch; no email provider is configured.
  - **Interim:** the restricted manual procedure in `USER-ADMINISTRATION.md` is approved **only as an
    interim administrative process for controlled testing**. It is **not** evidence that
    production recovery is secure.
  - **Required now and enforced by the API:**
    - verified identity: every recovery of a linked account must record how the account holder's
      identity was verified (`identityVerification.method`: `IN_PERSON` or
      `VIDEO_WITH_PHOTO_ID`). It is refused with `400` and audited otherwise, before any link
      exists;
    - restricted personnel: B13-6;
    - audited recovery: the method is audited, never an ID number;
    - documented delivery: the procedure.
- **B13-8: credentials and sessions from before an account is linked (approved 2026-11-08, with
  strengthened protections; closes re-review finding F2; changes the approved Batch 2.5 behaviour
  that SELF access worked at once in the same session).**
  - **At link:**
    - every session of the account ends (`ACCOUNT_LINKED`), and so do open sign-in challenges;
    - pending reset links are revoked and pending activation links expired.
  - **Credential provenance:**
    - A password is **trusted** only if it was established by redeeming a one-time link whose
      issuer held organization-wide `workforce.read_protected` when it was issued, or the operator
      bootstrap command (the Owner it creates holds that permission anyway).
    - A holder's own password change keeps the provenance.
    - Provenance is recorded on links (`issuer_trusted`) and on the account
      (`credential_trusted`).
    - Unknown provenance, including everything that existed before this decision, is
      **untrusted** (fail closed).
  - **Untrusted password at link:** it stops working at once (`RESET_REQUIRED`, in the same
    statement as the link). The legitimate holder regains access only through B13-6 recovery by an
    Owner or HR Officer with a recorded identity check (B13-7), and chooses the new password
    themselves.
  - **MFA factors:** an authenticator and recovery codes enrolled under an untrusted credential
    are revoked at link (re-review). This counts as an MFA reset for separation of duties: the
    person who linked cannot also issue the password reset.
  - **Trust is re-checked at redemption:** the issuer must still hold the authority and be active.
  - **Invariant:** a database CHECK (`users_linked_credential_trusted`) forbids a linked account
    with a usable untrusted password. Redeeming an untrusted link for a linked account is refused
    (defence in depth).
  - **Migration:**
    - accounts linked before the rule fail closed: `RESET_REQUIRED`, their links revoked or
      expired;
    - the migration aborts if no unlinked Owner able to sign in would remain to recover the
      others.
  - **Not changed:** legitimate linking by an HR Officer or Owner. An account whose password is
    trusted signs in again and has SELF access.
  - **Bootstrap:** the operator command refuses a pending account linked to a Person (re-review
    Low-1). Its privileges are otherwise unchanged.
  - **Tests:**
    - `account-link-credentials.int-spec.ts` (attack chains, legitimate linking, recovery,
      activation, races, deactivation, defence in depth);
    - `credential-provenance-migration.int-spec.ts`;
    - `identity-bootstrap.int-spec.ts`;
    - `workforce.e2e.ts` "B13-7/B13-8".

## Phase 3 architecture (approved by IOK 2026-11-08, PR #26)

- **What was approved:** the Phase 3 Scheduling and Supply Coverage architecture, Revision 3
  (commit `a2b5257677651745ad33f6b073e51de910f46247`, baseline `6878700`).
  - It covers the architecture, domain model, scheduling workflows, authorization model, API
    and database design proposals, and the phased roadmap.
  - **Precedence:** `docs/phase-3/ARCHITECTURE-CLARIFICATIONS.md`, then
    `ARCHITECTURE-REFINEMENTS.md` where not superseded, then the Revision 1 documents.
- **Decisions S1–S43:** approved individually, with their final Revision 3 recommendations.
  The record is in `docs/phase-3/OPEN-DECISIONS.md` §0.1.
- **Specification deviations SD1–SD5:** approved for the Phase 3 design (§0.2):
  - one assignment per occurrence;
  - the organization time zone;
  - structured weekly recurrence;
  - pay-arrangement categories only;
  - append-only exceptions and revisions.
- **Phase 2 compatibility changes C1–C7:** approved, subject to implementation and testing in
  their batches (§0.3). Every existing Phase 2 security guarantee stays effective.
- **Conditions:**
  - **S11 / C1:** `btree_gist` preferred. Provider support and installability are verified
    before Batch 3.1. The trigger-based fallback needs **separate owner approval** and the
    R10.6 tests (§0.4).
  - **S13, S34, S35, S43:**
    - existing eligibility requirements migrate to `UNCLASSIFIED`;
    - new requirements are explicitly classified;
    - downgrading `BLOCKING` and activating enforcement need the Owner-only
      `organization.manage_safeguarding`;
    - the classification, impact report and Owner confirmation procedure applies before
      enforcement on real data;
    - enforcement never activates silently;
    - there is no Phase 3 override;
    - no legal or professional rules are invented (§0.5).
  - **Boundaries:** a scheduled duty is not attendance, completed work or payable hours. The
    `ExpectedWorkSegment` contract distinguishes original, coverage and uncovered intervals.
    Attendance is Phase 4; compensation and payroll are later phases (§0.6).
  - **S31:** the volumes are initial test targets, not forecasts.
- **Roadmap and acceptance:**
  - Batches 3.1–3.8 are approved **for planning only**. Each needs separate implementation
    authorization, verification, independent review and merge approval. **Batch 3.1 is not
    authorized.**
  - SA1–SA96 are the initial acceptance baseline.
- **Operational questions remain open** (§0.8), and all Phase 2 production restrictions remain
  in force.
- **Not authorized by this approval:** implementation, migrations, merging, deployment and
  Phase 3 acceptance.

## Phase 3 Batch 3.1A review decisions (approved by IOK 2026-11-09, PR #27)

- **D1 (approved):** the template-date uniqueness of duties ignores cancelled duties
  (`shift_occurrences_template_date_key`, an equality-only exclusion constraint). Template
  regeneration cancellations may be recreated when the rule changes again; individually
  cancelled or detached duties are never silently recreated; revision and exception history
  stays immutable.
- **D2 (revised):** cancelling a duty requires a structured category (`ILLNESS`, `ABSENCE`,
  `SCHEDULE_CHANGE`, `PROGRAM_CHANGE`, `ASSIGNMENT_ENDED`, `ENTERED_IN_ERROR`, `OTHER`) and the
  mandatory free-text reason; both are stored and audited.
- **D3 (approved; refined 2026-11-09):** optional `templateId` on one-off creation records an
  `ADDED_DATE` exception, which must represent a date **outside** the template's recurrence
  rule and within its active dates: a date with a non-cancelled duty of the template is
  `409 OCCURRENCE_ALREADY_SCHEDULED`; a date the rule includes is refused even before
  materialization; individually cancelled or detached dates are not restored through
  `ADDED_DATE`. All authorization, assignment, location and overlap checks apply.
- **D4 (approved for 3.1A):** a program transfer is refused while live duties exist, until
  Batch 3.2 provides the effective-date and resolution workflow.
- **D5 (revised):** creating a historical duty is refused by default; an explicit, audited
  backfill by an organization-wide schedule manager with a mandatory reason is allowed, never
  for one's own assignment. Historical schedules create no attendance, approved hours or payroll
  entitlement.
- **I1 (revised):** `409 SCHEDULE_IMPACT` carries schedule counts and dates only for callers
  whose `schedules.read` covers the affected assignments.
- **Performance (conditional):** the 300 ms 26-week materialization target stays; measured on
  S31 volumes after optimization (see `docs/perf/phase-3-3.1a.md`).

