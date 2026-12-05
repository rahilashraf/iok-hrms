# Phase 4 — Permissions and Scopes

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).** **Batch 4.2 (2026-11-21) implements the kiosk device and PIN authentication parts; the implemented contract, deviations and residuals are in [BATCH-4.2-NOTES.md](BATCH-4.2-NOTES.md).**

## 1. Approved basis

- **Reserved permissions:**
  - `attendance.read`: any scope;
  - `attendance.manage`: ORG, DEPT, PROGRAM, ASSIGNED_PEOPLE;
  - `attendance.approve`: same scopes, sensitive, never one's own;
  - `kiosks.manage`: ORG only, restricted.
- **Role defaults:** ADMIN holds all four; EMPLOYEE holds `attendance.read` at SELF; PAYROLL_STAFF holds none.
- **Reserved descriptions** (Phase 1 catalogue): `attendance.manage` "propose corrections" and `attendance.approve` "approve corrections". This package proposes a different split (manage = record and correct evidence directly; approve = approve attendance days). The Owner approved this semantic change (**P4-D31** option a, review F16), with the separation-of-duties controls in §4. The catalogue descriptions are updated in Batch 4.1, not before.
- **Rules that continue:** MFA for access beyond one's own data; age protection through `workforce.read_minors`; DEPARTMENT scope is inert.

## 2. Permission matrix

**Implemented in Batch 4.1**: the catalogue below is active, with these scopes, sensitivities, dependencies and role defaults (BATCH-4.1-NOTES §7). Only `attendance.read` and `attendance.policies.manage` are enforced by routes so far; the others gate routes of later batches.

| Permission                   | Status   | Scopes                              | Sensitivity           | Depends on                     | Covers                                                                                                                                                                                 |
| ---------------------------- | -------- | ----------------------------------- | --------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attendance.read`            | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE, SELF | —                     | `workforce.read` (except SELF) | Daily views, timesheets, events, exceptions, approvals in scope                                                                                                                        |
| `attendance.manage`          | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE       | Sensitive             | `attendance.read`              | Manual entries, corrections, voids, exception resolution, correction-request decisions (P4-D31). Person-level evidence needs coverage of every affected assignment, or ORG (review F6) |
| `attendance.approve`         | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE       | Sensitive; never self | `attendance.read`              | Approve or reject Person-assignment-days                                                                                                                                               |
| `attendance.reopen`          | **New**  | ORG (P4-D18, approved)              | Restricted            | `attendance.approve`           | Reopen approved days and resolved exceptions                                                                                                                                           |
| `attendance.manage_pins`     | **New**  | ORG, PROGRAM                        | Sensitive             | `attendance.read`              | Attendance numbers, PIN issue and reset, unlock                                                                                                                                        |
| `attendance.policies.manage` | **New**  | ORG (P4-D2)                         | Restricted            | `attendance.read`              | Policies, revisions, bindings, recalculation                                                                                                                                           |
| `kiosks.manage`              | Activate | ORG                                 | Restricted            | —                              | Device lifecycle, networks, health                                                                                                                                                     |

**Proposed role defaults:**

| Role                                | Permissions                                                                                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OWNER                               | All, at ORGANIZATION                                                                                                                                                        |
| ADMIN                               | read, manage, approve, manage_pins, kiosks.manage (approved), and policies.manage (P4-D2: ORG only). `attendance.reopen` **not** by default (Owner only, or a custom role). |
| EMPLOYEE                            | `attendance.read` SELF (approved)                                                                                                                                           |
| PAYROLL_STAFF                       | **None** in Phase 4 (P4-D21)                                                                                                                                                |
| Custom "Program Attendance Manager" | read, manage, approve, manage_pins at PROGRAM (example, not seeded)                                                                                                         |
| Custom "Supervisor"                 | read, approve at ASSIGNED_PEOPLE (example)                                                                                                                                  |

## 3. Scope rules

- **Program attribution:** attendance records are attributed by **assignment**. A grant at PROGRAM P covers attendance attributed to an assignment in P **for the dates of that attendance**, whether or not the assignment is still current (re-review finding 12). Otherwise an approver would lose a day of an assignment that ended the next day, contradicting the duty-date model of P4-D17. Workforce reads keep the existing resolver (current or upcoming); this rule applies only to attendance records.
- **Historical program (Batch 4.1A, S4 correction; H2):** the program used for a PROGRAM grant is the assignment's program **on the attendance date**, from the recorded context history, checked against the reader's **current** active grants. A date with two programs (a transfer during the day) or with unknown legacy context is not covered by any PROGRAM grant (privacy-preserving `404`). Organization-wide readers, SELF (own records) and ASSIGNED_PEOPLE (supervision on the date) are unaffected. An ASSIGNMENT-level policy binding never widens access. Implemented for `GET /attendance/policy-resolution`; later attendance reads reuse the same rule.
- **Person-level data of multi-program Persons:**
  - physical sessions and unique totals are Person-level;
  - a PROGRAM-scoped (or ASSIGNED_PEOPLE) reader sees session and break times **only** for the Person's attributed day where they hold a covered assignment, **clipped** to the covered allocations (review F6), and never Person-level unique totals (the CLIPPED view; Q10, OD-3; Batch 4.5B-2);
  - **cross-program aggregate** (P4-D17, approved with a condition): other programs' attendance appears only as one number, "other assignments: N minutes", for a **completed** day. It never shows intervals, start or end times, live status, program, position, location or device names, so a reader cannot infer where the Person was or when.
  - the aggregate is **omitted** for age-protected Persons, and whenever it could reveal protected status; showing it never requires or implies `workforce.read_minors` in another program. It is also omitted (never partial) when any other scheduled piece of the date lacks reliable attribution; that `null` is a one-bit inference accepted temporarily as residual R-B2-2 (OPEN-DECISIONS §0k);
  - a reader's live view ("clocked in now") shows a status only while the Person is inside one of the reader's covered allocations.
  - **exceptions** of a multi-program Person are shown to a program reader with their times clipped to that reader's covered allocations; times outside them read "outside your program's time". Person-level exceptions follow OD-4: NETWORK_UNEXPECTED, UNSCHEDULED_PRESENCE, UNSCHEDULED_ATTENDANCE and AMBIGUOUS_ALLOCATION are hidden; session-linked ones appear minimally (no times) only when their session intersects covered time.
- **Exceptions** are owned by `owner_program_id` when they relate to one assignment. Person-level exceptions (MISSING_CLOCK_OUT, UNSCHEDULED_ATTENDANCE) are owned by **every** program in which the Person has a TIMED assignment that day (the schema stores them with `owner_program_id = NULL`; ownership for resolution is decided in 4.6). Resolving one needs `attendance.manage` covering every affected assignment, or ORG (P4-D17; review F6).
- **ASSIGNED_PEOPLE** (supervisors): the supervised Persons and assignments. **For approval**, the relationship in force on the duty date applies (P4-D17, approved; review F16), so that a supervisor who has since left cannot approve, and a new supervisor does not approve days they did not supervise. Ordinary workforce reads follow the existing resolver (current or upcoming relationship). **Attendance day reads** use the supervision in effect on the attendance date with a current grant; supervision begun after the date never counts (OD-2, Batch 4.5B-2). This is aligned with ARCHITECTURE §10 and OPEN-DECISIONS P4-D17 and §0k.
- **SELF:** own records only. Whether the employee also sees who approved or corrected a record follows P4-D19 (approved): role labels such as "your supervisor", not names.
- **Protected Persons:**
  - any attendance read about an age-protected Person requires `workforce.read_minors` in the same scope (existing `minorOkSql`);
  - device locations and kiosk logs are visible only to `kiosks.manage`;
  - kiosk display rules are in KIOSK-SECURITY §4.7.
- **Payroll Staff:** no attendance-edit authority (approved principle). Read access to **approved** attendance is a Phase 6 decision (P4-D21).

**Batch 4.2 (implemented):** `kiosks.manage` (ORGANIZATION) for devices, networks and device notices. `attendance.manage_pins`: reads need coverage of one open assignment of the Person; issue, number change, unlock, suspend and restore need coverage of **every** open assignment or ORGANIZATION scope, and ORGANIZATION scope when the Person has none (4.2-Q3); age-protected Persons also need `workforce.read_minors` coverage (otherwise `404`). Lockout notices go to ORGANIZATION-scoped `attendance.manage_pins` holders, filtered by `workforce.read_minors`. Self-set PIN is SELF with password and TOTP step-up.

## 4. Separation of duties (API-enforced)

| Rule                                                | Enforcement                                                                                                                      |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| No self-approval                                    | `attendance.approve` refused when the actor's linked Person is the subject (`403 SELF_APPROVAL`)                                 |
| No self-correction acceptance                       | Correction-request decider ≠ requester's Person                                                                                  |
| Correction author ≠ approver of the same derivation | P4-D28 (approved): refused, except an explicitly authorized ORG override with a documented reason. Self-approval has no override |
| Manual entry of one's own attendance                | Refused for `attendance.manage` on oneself (`403 SELF_ENTRY`); allowed only via a correction request                             |
| PIN issuance to oneself                             | Refused; self-service PIN uses the SELF route with password plus TOTP step-up (review F15)                                       |
| PIN issuance for a multi-program Person             | Needs `attendance.manage_pins` covering every current assignment, or ORG (review F15)                                            |
| Correcting Person-level evidence                    | Needs `attendance.manage` covering every affected assignment, or ORG (review F6)                                                 |
| Reopen                                              | Restricted permission, reason, audit                                                                                             |

## 5. Audit

Every attendance write is audited with the actor, reason, subject and redacted diff:

- manual and correction events, voids;
- exception resolution, approvals, reopen;
- policy changes, recalculations;
- PIN issue and unlock;
- device lifecycle.

**Reads** of protected Persons' attendance are audited as the existing protected-read pattern does (B13 precedent).
