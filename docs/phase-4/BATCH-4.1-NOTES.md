# Phase 4, Batch 4.1 — Attendance Domain and Policy Foundation

**Status: implemented on `feature/phase-4-batch-4.1-attendance-policy-foundation`; Draft PR for Owner review. Not merged.** Batch 4.1 was authorized on 2026-11-19. No other Phase 4 batch is authorized.

## 1. Baseline

| Item                  | Value                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Approved baseline     | `main` at `c7a7a480e2e6e315d3f8470505d3bdac110b03a7` (verified; tree `2ea70362a1818aa8c1a095c4f0ffc066a1fd8279`) |
| Previous `main`       | `f64d9bba881ec9183b82c45b0f82ef01a61c8078`                                                                       |
| Merged planning PR    | rahilashraf/iok-hrms#39 (squash)                                                                                 |
| Branch                | `feature/phase-4-batch-4.1-attendance-policy-foundation`, created from the verified baseline                     |
| Working tree at start | Clean                                                                                                            |

## 2. Owner decisions recorded (OPEN-DECISIONS §0a)

- **Formal architecture approval (2026-11-19):** P4-D1 to P4-D33, both review rounds' corrections, and the nine-batch roadmap.
- **P4-O1 option (a):** no separate PIN effective dates; PIN eligibility follows current eligible assignments and policies.
- **Independent administrative PIN suspension and restoration** (distinct from reset and unlock): recorded now, **implemented in Batch 4.2**. Nothing about PINs is built in 4.1.
- **P4-D34 (new, option A):** every first revision, later revision, first binding (including the first organization default) and replacement takes effect **tomorrow at the earliest** in the organization time zone. Today or earlier is `400 RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`.
- **Historical program access:** historical attendance stays reviewable after an assignment ends, but only with the reviewer's **current** permissions and the historical assignment-scope rules.

## 3. Baseline reconciliation (before code)

| #   | Finding                                                                                                                                                                                                                                                                                                                                                           | Treatment                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | **Historical assignment context.** An assignment's position and program are edited in place (`PATCH /assignments/:id`), with no effective date. History exists only as API-written `workforce_revisions` snapshots with a recorded instant. Program changes are database-enforced to write one (`assignments_transfer_revision_guard`); position changes are not. | The resolver uses an assignment's position and program on date D only if its latest recorded revision matches the current row **and** no position or program change was recorded on or after D. Otherwise `409 POLICY_CONTEXT_UNRELIABLE` (unless an ASSIGNMENT binding wins, which needs no context). Current values are never substituted for unknown history. See §6.3 and the residuals (§12). |
| R2  | **Invariant id collision.** DATA-MODEL used AI13 for binding contiguity; CONCURRENCY uses AI13 for presence revisions.                                                                                                                                                                                                                                            | Binding contiguity renumbered **AI21** (DATA-MODEL §12, CONCURRENCY §2, ARCHITECTURE-REVIEW F11). Documentation correction only.                                                                                                                                                                                                                                                                   |
| R3  | **"Contiguous per target" versus ending an override.** DATA-MODEL refuses gaps per target, and the approved API has only create and replace.                                                                                                                                                                                                                      | Enforced strictly: a target's bindings form one contiguous chain; no operation ends a binding without a successor. Removing an override (falling back to a lower level) is **not** possible in 4.1 and would need a new contract and decision (§12).                                                                                                                                               |
| R4  | **Superseding a future revision.** A revision closes its predecessor the day before; a new revision starting on or before the latest revision's start would close it before it begins.                                                                                                                                                                            | A new revision must start **after** the latest revision starts (`409 CONFLICT`). The same rule applies to binding replacements (`409 POLICY_BINDING_CONFLICT`).                                                                                                                                                                                                                                    |
| R5  | **Permission scopes.** The reserved catalogue allowed DEPARTMENT for `attendance.*`; the approved matrix does not.                                                                                                                                                                                                                                                | Scopes set exactly to PERMISSIONS-AND-SCOPES §2 (DEPARTMENT removed; it was inert and no grant could use it).                                                                                                                                                                                                                                                                                      |
| R6  | **Reserved permissions in custom roles.** Authorization never checked catalogue status, so a custom role listing a reserved key already "held" it; activation plus a new route would make it effective.                                                                                                                                                           | The migration **stops** if any custom role lists `attendance.read`, `attendance.manage`, `attendance.approve` or `kiosks.manage`, so the Owner reviews it first. None exists in the synthetic databases.                                                                                                                                                                                           |
| R7  | **Session rules for a non-TIMED organization default.** P4-D29 reads whole-session rules from the organization revision, which might be PRESENCE or NONE.                                                                                                                                                                                                         | Rules carry an optional `session` block (required for TIMED). Batch 4.3 must refuse timed capture when the organization revision in force has no session rules. Recorded for 4.3.                                                                                                                                                                                                                  |
| R8  | **Bindings are not listable.** The approved contract has no `GET /attendance/policy-bindings`.                                                                                                                                                                                                                                                                    | `GET /attendance/policies/:id` includes the policy's bindings (current and replaced). No new route.                                                                                                                                                                                                                                                                                                |
| R9  | **Archiving.** The approved contract has no archive route.                                                                                                                                                                                                                                                                                                        | Status ACTIVE/ARCHIVED exists and is enforced (no new revisions or bindings for an archived policy; historical resolution unaffected). No archive route in 4.1 (it needs a contract addition, Batch 4.8 or a later decision).                                                                                                                                                                      |

## 4. Scope implemented

- Attendance policy domain: policies, immutable revisions, append-only bindings.
- Contracts module `packages/contracts/src/attendance.ts`: modes, statuses, levels, rules schema with mode compatibility, requests, responses, resolution, diagnostics, documented defaults.
- Resolution service: `resolvePolicy(assignmentId, date)`, the batched `resolveForPerson(personId, from, to)`, and `organizationRevision(date)` (P4-D29).
- Permission activation and the approved P4-D31 semantics.
- DEVICE audit actor foundation (staged).
- Policy administration and resolution API (§8).
- Invariant view `attendance_invariant_violations` (AI7, AI8, AI21).
- Tests: unit, contract, integration, database, concurrency, security, migration; mutation checks.

**Not implemented (later batches):** kiosk devices, enrollment and signing, PINs and their lifecycle (including suspension), raw evidence, clock-in and clock-out, sessions, breaks, presence, allocations, exceptions, corrections, approvals, recalculation, any attendance or kiosk frontend, payroll and volunteer workflows. No route exists for any of them.

## 5. Data model and constraints (migrations `20261125120000_attendance_enums`, `20261125130000_attendance_policy_foundation`)

| Table                         | Key rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attendance_policies`         | Case-insensitive unique name (citext); ACTIVE/ARCHIVED; `version`. Identity, name and creation metadata immutable; every update increments `version` by one. Never deleted or truncated.                                                                                                                                                                                                                                                                                                                                            |
| `attendance_policy_revisions` | `revision` 1..n per policy (unique); `effective_from`/`effective_to` with `effective_to ≥ effective_from`; exclusion: no overlapping ranges per policy (AI8). Content immutable; the only update is the one-time closing of an open revision. Inserted open-ended, in sequence, starting the day after the predecessor's end, into an ACTIVE policy (policy row locked). Commit-time check: chain 1..n, contiguous, only the latest open. Never deleted.                                                                            |
| `attendance_policy_bindings`  | Levels ASSIGNMENT, POSITION, PROGRAM, ORGANIZATION; DEPARTMENT refused (CHECK and insert guard). `target_id` NOT NULL; the ORGANIZATION target is the organization's id. Exclusion: no overlapping bindings per (level, target) (AI7). Insert guard: valid target for the level, ACTIVE policy in force on the start date, open-ended, continues the target's chain (same `binding_key`, `supersedes_id`, no gap). Append-only: the only update closes a binding once (version 1→2). Commit-time chain check (AI21). Never deleted. |
| `audit_events`                | `actor_device_id` (nullable). `audit_events_actor_check` now: USER ⇒ user id, no device; SYSTEM/CLI ⇒ label, no user, no device; DEVICE ⇒ device id, no user. **`audit_events_device_actor_staged_check` refuses every DEVICE row** until Batch 4.2 adds `kiosk_devices` and the foreign key in the same migration that drops this CHECK.                                                                                                                                                                                           |

**Database enforcement versus API enforcement:** the time-relative rule (effective date after today, P4-D34) is enforced by the API with its injected clock and the organization time zone, not by the database, because "today" comes from the API clock (existing convention, DATA-MODEL conventions). Everything else listed above is enforced by the database.

## 6. Resolution semantics

1. **Assignment in effect:** ACTIVE (not cancelled) and the date within its start and end; otherwise `409 ASSIGNMENT_NOT_IN_EFFECT`.
2. **Precedence (P4-D1 option b):** ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION. DEPARTMENT is never consulted. The first level with a binding in force on the date wins **entirely**; no field is merged.
3. **Historical context (R1):** POSITION and PROGRAM need the assignment's context on the date; when it cannot be established, `409 POLICY_CONTEXT_UNRELIABLE` with cause `ASSIGNMENT_CONTEXT_CHANGED` or `ASSIGNMENT_CONTEXT_UNRECORDED`.
4. **Revision on the date:** the winning policy's revision whose range contains the date; never the newest. Archived status does not hide historically valid bindings.
5. **Conflicts:** two bindings of one target in force on a date (impossible through the database) produce `409 POLICY_RESOLUTION_CONFLICT` with the binding ids, never a choice.
6. **Nothing applies:** `409 POLICY_UNRESOLVED` (cause `NO_ORGANIZATION_BINDING` or `NO_REVISION_ON_DATE`); no substitute policy.
7. **Consistency and performance:** facts are loaded in one REPEATABLE READ transaction with four statements whatever the number of assignments and dates (no N+1). No cross-request cache. The batched resolver uses the same decision function and is verified against single resolution.
8. **Whole-session rules (P4-D29):** `organizationRevision(date)` selects the ORGANIZATION revision independently of any assignment's winner; Batch 4.3 records it on the session.

## 7. Permissions (PERMISSIONS-AND-SCOPES §2)

| Permission                   | Status       | Scopes                              | Sensitivity | Depends on           | Role defaults               |
| ---------------------------- | ------------ | ----------------------------------- | ----------- | -------------------- | --------------------------- |
| `attendance.read`            | ACTIVE       | ORG, PROGRAM, ASSIGNED_PEOPLE, SELF | STANDARD    | `workforce.read`     | OWNER, ADMIN, EMPLOYEE SELF |
| `attendance.manage`          | ACTIVE       | ORG, PROGRAM, ASSIGNED_PEOPLE       | SENSITIVE   | `attendance.read`    | OWNER, ADMIN                |
| `attendance.approve`         | ACTIVE       | ORG, PROGRAM, ASSIGNED_PEOPLE       | SENSITIVE   | `attendance.read`    | OWNER, ADMIN                |
| `attendance.manage_pins`     | ACTIVE (new) | ORG, PROGRAM                        | SENSITIVE   | `attendance.read`    | OWNER, ADMIN                |
| `attendance.reopen`          | ACTIVE (new) | ORG                                 | RESTRICTED  | `attendance.approve` | OWNER only (not ADMIN)      |
| `attendance.policies.manage` | ACTIVE (new) | ORG                                 | RESTRICTED  | `attendance.read`    | OWNER, ADMIN                |
| `kiosks.manage`              | ACTIVE       | ORG                                 | RESTRICTED  | —                    | OWNER, ADMIN                |

PAYROLL_STAFF holds none (P4-D21). P4-D31 descriptions: manage = "Record manual attendance and correct attendance records in scope (never one’s own)"; approve = "Approve attendance days (never one’s own)". **Activation is catalogue status only**: in 4.1 only `attendance.read` and `attendance.policies.manage` are enforced by routes. No kiosk, PIN, capture, correction, approval or reopen route exists. The Attendance navigation entry remains the existing "arrives in Phase 4" placeholder (no link).

## 8. API (API-CONTRACTS §10)

| Route                                                 | Authority                                                                                      | Notes                                                                                                                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /attendance/policies`                            | `attendance.read` or `attendance.policies.manage` at ORGANIZATION                              | Cursor by id, `limit` ≤ 200, optional `status`                                                                                                         |
| `GET /attendance/policies/:id`                        | same                                                                                           | Revisions and bindings (current and replaced)                                                                                                          |
| `POST /attendance/policies`                           | `attendance.policies.manage` at ORGANIZATION (re-checked in the transaction, MFA)              | `{name, reason, revision: {mode, rules, effectiveFrom}}`; Idempotency-Key; `409 CONFLICT` duplicate name                                               |
| `POST /attendance/policies/:id/revisions`             | same                                                                                           | `{version, mode, rules, effectiveFrom, reason}`; Idempotency-Key; `409 CONFLICT` stale version or start not after the latest; `409 POLICY_NOT_ACTIVE`  |
| `POST /attendance/policy-bindings`                    | same                                                                                           | `{policyId, level, targetId?, effectiveFrom, reason}`; Idempotency-Key; `409 POLICY_BINDING_CONFLICT` when the target already has a binding            |
| `PATCH /attendance/policy-bindings/:id`               | same                                                                                           | `{version, policyId, effectiveFrom, reason}`: closes the current binding and appends its successor; `409 POLICY_BINDING_CONFLICT` if replaced or stale |
| `GET /attendance/policy-resolution?assignmentId&date` | `attendance.read` covering the assignment on that date with current grants; SELF for one's own | Age protection by `workforce.read_minors`; hidden assignments are `404`                                                                                |

New error codes: `RETROACTIVE_CHANGE_REQUIRES_RECALCULATION` (400), `POLICY_BINDING_CONFLICT`, `POLICY_NOT_ACTIVE`, `POLICY_UNRESOLVED`, `POLICY_CONTEXT_UNRELIABLE`, `POLICY_RESOLUTION_CONFLICT`, `ASSIGNMENT_NOT_IN_EFFECT` (409). Problem extension `attendancePolicyDiagnostic` (ids and levels only). Audit actions: `attendance.policy.created`, `attendance.policy.revised`, `attendance.policy_binding.created`, `attendance.policy_binding.replaced`. **Not implemented:** `POST /attendance/recalculations/preview` and `POST /attendance/recalculations` (no route; no placeholder).

## 9. Organization default onboarding and the configuration IOK must supply

No policy, binding or default value is seeded. Before attendance can be captured (Batch 4.3 onward), an Owner or Administrator with `attendance.policies.manage` must, with MFA:

1. create the organization-default policy with IOK's chosen **mode** and rules, effective tomorrow or later (P4-D34);
2. bind it at ORGANIZATION level with the same or a later start date;
3. optionally add PROGRAM, POSITION and ASSIGNMENT policies and bindings.

**Values IOK must decide and supply** (none is invented; the API refuses missing values):

| Setting                                                                            | Approved default to consider (not applied)                 | Decided by IOK         |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------- |
| Organization default mode (TIMED, PRESENCE or NONE)                                | —                                                          | Required               |
| Recording methods (KIOSK, MANUAL) and kiosk actions                                | —                                                          | Required               |
| Whole-session rules: maximum session, long-session threshold, required-break rules | 960 min maximum (P4-D12); no threshold; no required breaks | Required for TIMED     |
| Break availability and PAID/UNPAID classification                                  | —                                                          | Required for TIMED     |
| Late and early-departure grace (classification only)                               | none                                                       | Required (may be null) |
| Presence windows (PRESENCE)                                                        | 30 before / 60 after (P4-D11)                              | Required for PRESENCE  |
| Presence not-confirmed exception                                                   | —                                                          | Required for PRESENCE  |
| Approval required; approval-blocking exception types                               | ARCHITECTURE §8 defaults (P4-D16)                          | Required               |
| Employee correction requests enabled                                               | —                                                          | Required               |
| Program, position and assignment overrides                                         | —                                                          | Optional               |

Fixed and not configurable: rounding NONE, early arrival UNSCHEDULED, out-of-window and unscheduled presence FLAG, unscheduled timed time FLAG. Overtime, holiday and compensation rules do not exist in Phase 4. Configuring real IOK policies is **not** authorized by this batch.

## 10. Concurrency and lock order

Access-control lock (shared) → idempotency key → binding-target advisory lock (class 7102) → policy row (`FOR SHARE` for bindings, `FOR UPDATE` for revisions) → binding row `FOR UPDATE`. The database guards take the same target lock and policy lock, so writers outside the API serialize identically. No workforce or scheduling row is locked, so no new edge is added to the Phase 2/3 lock graph. The P4-D30 Person lock is **not** implemented (Batch 4.3).

## 11. Acceptance evidence (Batch 4.1 portion only)

| AT   | Batch 4.1 evidence                                                                                                                                                 | Classification                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| AT32 | Unit and integration: org default, program, position and assignment overrides; whole-policy (no merge); DEPARTMENT refusal; missing default; boundaries; conflicts | Resolution part complete                                                                                 |
| AT33 | Historical and future revisions resolve by date; identical results after the clock moves past them; batched equals single                                          | **Partial**: derivation hash, recalculation and stored revision ids on derived records are later batches |
| AT40 | Policy writes audited (actor, subject, reason); failed audit write rolls back; audit append-only unchanged; DEVICE actor staged                                    | **Partial**: policy and audit foundation only                                                            |
| AT70 | Phase 1–3 suites: integration 1,264/1,264, browser 159/159 twice, perf smoke 14/14, S31 10/10 (BATCH-4.1-LOCAL-VERIFICATION)                                       | Pass for the regression scope of 4.1                                                                     |

No other acceptance scenario is claimed.

## 12. Residuals and deferred items

- **Historical assignment context (R1). Resolved in Batch 4.1A** (Owner decisions H1–H3; BATCH-4.1A-ARCHITECTURE): dates before and after a transition now resolve with their own recorded context; only a transition day, or unknown legacy context, fails closed. Original record: policy resolution for dates on or before a recorded position or program change is refused unless an ASSIGNMENT binding applies. Affected: `GET /attendance/policy-resolution` and the internal resolvers; later, attendance capture (4.3/4.4) and derivation (4.5) for days around a transfer. **Smallest compatible solution (needs Owner approval before any Phase 2 change):** (a) add a deferred position-change revision guard mirroring the existing program guard, so position history becomes database-guaranteed; and/or (b) record effective-dated assignment context (an effective date on transfers). Until then the fail-closed behaviour stands.
- **Historical PROGRAM scope (security review S4). Resolved in Batch 4.1A** (PROGRAM readers are authorized by the program on the requested date). Original record: authorization of `GET /attendance/policy-resolution` uses the assignment's **current** program for PROGRAM-scoped readers, not its program on the requested date. After a transfer from Y to X, a Y reader loses, and an X reader gains, access to the earlier dates. Exposure is limited: those dates fail with `POLICY_CONTEXT_UNRELIABLE` unless an ASSIGNMENT binding wins. Resolved together with R1 (effective-dated assignment context).
- **Ending an override** (R3) needs a new contract operation and decision.
- **Archive route** (R9) not in the approved contract.
- **DEVICE actor** foreign key and the removal of the staged CHECK are Batch 4.2.
- **Session rules for a non-TIMED organization default** (R7): Batch 4.3 must handle it.
- **Dependency advisory** GHSA-7589-6fvf-x4pw (`effect`, via Prisma tooling, high): pre-existing, not upgraded; Owner decision needed (BATCH-4.1-LOCAL-VERIFICATION §4).
- All production restrictions remain (§13).

## 13. Production restrictions (unchanged; none waived)

F8, F3, D-5, D-7, D-8, D-10, D-G13, P38C-L2, D-4, P4-R1, P4-R2, P4-R3, kiosk credential and secret prerequisites, and the operational deployment restrictions (ROADMAP §3). Batch 4.1 deletes nothing and introduces no retention period. Safeguarding stays inactive.
