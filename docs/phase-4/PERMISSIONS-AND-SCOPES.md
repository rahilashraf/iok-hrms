# Phase 4 — Permissions and Scopes

**Status: PROPOSED for Owner review.**

## 1. Approved basis

- **Reserved permissions:**
  - `attendance.read`: any scope;
  - `attendance.manage`: ORG, DEPT, PROGRAM, ASSIGNED_PEOPLE;
  - `attendance.approve`: same scopes, sensitive, never one's own;
  - `kiosks.manage`: ORG only, restricted.
- **Role defaults:** ADMIN holds all four; EMPLOYEE holds `attendance.read` at SELF; PAYROLL_STAFF holds none.
- **Reserved descriptions** (Phase 1 catalogue): `attendance.manage` "propose corrections" and `attendance.approve` "approve corrections". This package proposes a different split (manage = record and correct evidence directly; approve = approve attendance days). That semantic change is **P4-D31** (review F16); the alternative keeps the reserved meaning, so that a manager's correction is only a proposal until an approver accepts it.
- **Rules that continue:** MFA for access beyond one's own data; age protection through `workforce.read_minors`; DEPARTMENT scope is inert.

## 2. Proposed permission matrix

| Permission                   | Status   | Scopes                              | Sensitivity           | Depends on                     | Covers                                                                                                                                                                                                             |
| ---------------------------- | -------- | ----------------------------------- | --------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `attendance.read`            | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE, SELF | —                     | `workforce.read` (except SELF) | Daily views, timesheets, events, exceptions, approvals in scope                                                                                                                                                    |
| `attendance.manage`          | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE       | Sensitive             | `attendance.read`              | Manual entries, corrections, voids, exception resolution, correction-request decisions (if P4-D31 approves the new meaning). Person-level evidence needs coverage of every affected assignment, or ORG (review F6) |
| `attendance.approve`         | Activate | ORG, PROGRAM, ASSIGNED_PEOPLE       | Sensitive; never self | `attendance.read`              | Approve or reject Person-assignment-days                                                                                                                                                                           |
| `attendance.reopen`          | **New**  | ORG (recommended; P4-D18)           | Restricted            | `attendance.approve`           | Reopen approved days and resolved exceptions                                                                                                                                                                       |
| `attendance.manage_pins`     | **New**  | ORG, PROGRAM                        | Sensitive             | `attendance.read`              | Attendance numbers, PIN issue and reset, unlock                                                                                                                                                                    |
| `attendance.policies.manage` | **New**  | ORG (P4-D2)                         | Restricted            | `attendance.read`              | Policies, revisions, bindings, recalculation                                                                                                                                                                       |
| `kiosks.manage`              | Activate | ORG                                 | Restricted            | —                              | Device lifecycle, networks, health                                                                                                                                                                                 |

**Proposed role defaults:**

| Role                                | Permissions                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OWNER                               | All, at ORGANIZATION                                                                                                                                                 |
| ADMIN                               | read, manage, approve, manage_pins, kiosks.manage (approved), and policies.manage (proposed). `attendance.reopen` **not** by default (Owner only, or a custom role). |
| EMPLOYEE                            | `attendance.read` SELF (approved)                                                                                                                                    |
| PAYROLL_STAFF                       | **None** in Phase 4 (P4-D21)                                                                                                                                         |
| Custom "Program Attendance Manager" | read, manage, approve, manage_pins at PROGRAM (example, not seeded)                                                                                                  |
| Custom "Supervisor"                 | read, approve at ASSIGNED_PEOPLE (example)                                                                                                                           |

## 3. Scope rules

- **Program attribution:** attendance records are attributed by **assignment**. A grant at PROGRAM P covers attendance whose assignment is in P, for Persons whose assignment in P is current or upcoming (the existing resolver).
- **Person-level data of multi-program Persons:**
  - physical sessions and unique totals are Person-level;
  - a PROGRAM-scoped reader sees a session's times and unique totals **only** for the Person's attributed day where they hold a covered assignment, with session and break times **clipped** to the covered allocations (review F6);
  - other programs' allocations appear only as a summary ("other assignments") with no program names. P4-D17 decides whether even that is shown.
- **Exceptions** are owned by `owner_program_id` when they relate to one assignment. Person-level exceptions (MISSING_CLOCK_OUT, UNSCHEDULED_ATTENDANCE) are owned by **every** program in which the Person has a TIMED assignment that day, and resolved by any one of them.
- **ASSIGNED_PEOPLE** (supervisors): the supervised Persons and assignments. **For approval**, the relationship in force on the duty date is recommended (P4-D17, review F16), so that a supervisor who has since left cannot approve, and a new supervisor does not approve days they did not supervise. Read access follows the existing resolver (current or upcoming relationship). This is aligned with ARCHITECTURE §10 and OPEN-DECISIONS P4-D17.
- **SELF:** own records only. Whether the employee also sees who approved or corrected a record is part of P4-D19 (recommended: role labels such as "your supervisor", not names).
- **Protected Persons:**
  - any attendance read about an age-protected Person requires `workforce.read_minors` in the same scope (existing `minorOkSql`);
  - device locations and kiosk logs are visible only to `kiosks.manage`;
  - kiosk display rules are in KIOSK-SECURITY §4.7.
- **Payroll Staff:** no attendance-edit authority (approved principle). Read access to **approved** attendance is a Phase 6 decision (P4-D21).

## 4. Separation of duties (API-enforced)

| Rule                                                | Enforcement                                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| No self-approval                                    | `attendance.approve` refused when the actor's linked Person is the subject (`403 SELF_APPROVAL`)     |
| No self-correction acceptance                       | Correction-request decider ≠ requester's Person                                                      |
| Correction author ≠ approver of the same derivation | P4-D28 (recommended on; ORG override with reason)                                                    |
| Manual entry of one's own attendance                | Refused for `attendance.manage` on oneself (`403 SELF_ENTRY`); allowed only via a correction request |
| PIN issuance to oneself                             | Refused; self-service PIN uses the SELF route with password plus TOTP step-up (review F15)           |
| PIN issuance for a multi-program Person             | Needs `attendance.manage_pins` covering every current assignment, or ORG (review F15)                |
| Correcting Person-level evidence                    | Needs `attendance.manage` covering every affected assignment, or ORG (review F6)                     |
| Reopen                                              | Restricted permission, reason, audit                                                                 |

## 5. Audit

Every attendance write is audited with the actor, reason, subject and redacted diff:

- manual and correction events, voids;
- exception resolution, approvals, reopen;
- policy changes, recalculations;
- PIN issue and unlock;
- device lifecycle.

**Reads** of protected Persons' attendance are audited as the existing protected-read pattern does (B13 precedent).
