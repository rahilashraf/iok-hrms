# Phase 4, Batch 4.1A — Historical Assignment Context and Authorization Integrity: Notes

**Authorized:** 2026-11-20, with Owner decisions H1, H2 and H3 (OPEN-DECISIONS §0b).
**Baseline:** `main` `3387490a5bfd11eef7f68cc8b5984d1610112a6a` (tree `1f0147f6e221a78c3fbf130fe84e31fc3b2bf230`; rahilashraf/iok-hrms#40 merged).
**Branch:** `feature/phase-4-batch-4.1a-historical-assignment-context`.
**Design:** BATCH-4.1A-ARCHITECTURE.md. **Verification:** BATCH-4.1A-LOCAL-VERIFICATION.md. **Reviews:** BATCH-4.1A-SECURITY-REVIEW.md.

## 1. Scope

**In scope (delivered):**

- effective-instant assignment context history (`assignment_context_history`) written by database triggers at the authoritative transition instant (H1);
- one instant shared by the Phase 3 transfer cut (TR), the workforce revision and the history;
- a database guard for position changes (H3);
- conservative legacy reconstruction with provenance per interval;
- per-date attendance policy resolution from the recorded context, with transition days ambiguous (H2);
- historical PROGRAM scope for `GET /attendance/policy-resolution` (S4 correction);
- the internal instant contract `contextAt` for later batches.

**Not in scope (unchanged restrictions):** retroactive context corrections, future-dated or caller-dated transfers, any change to the TR boundary, Batch 4.1B (dependency remediation), Batch 4.2 and later, kiosk authentication, attendance capture, dependency upgrades, safeguarding activation, deployment and production migrations. No new public API field, route or error code.

## 2. Reliability guarantees

| Guarantee                                                                                       | Enforced by                                                           |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Every assignment has one contiguous context chain from creation, ending in its current values   | Deferred commit checks on the history and on `assignments`            |
| Intervals never overlap; exactly one current interval                                           | GiST exclusion constraint; partial unique index                       |
| History is append-only (one-time close only); rows are written only by assignment changes       | Update, delete, truncate and insert guards                            |
| A position or program change is recorded at one instant shared with its revision and the TR cut | API (`updateAssignment`) + transition trigger                         |
| A position change cannot commit without its revision (program: unchanged guard)                 | `assignments_position_revision_guard` (deferred)                      |
| A change made by direct SQL is still recorded, at the transaction time (provenance `DIRECT`)    | Transition trigger                                                    |
| A transition cannot precede or equal the current interval's start                               | Transition trigger; API answers `409 CONFLICT` first                  |
| Every `TRANSITION` interval matches a revision recorded at its instant                          | Deferred commit check and invariant view (reviews S1, RR1)            |
| Unknown legacy history is never presented as known                                              | Migration classification; `reliable = false`; resolver and authorizer |

## 3. Remaining unknown contexts

- **Legacy assignments whose revision chain is incomplete or inconsistent** (BATCH-4.1A-ARCHITECTURE §3): context is **unknown before the migration instant**. Policy resolution on those dates is `POLICY_CONTEXT_UNRELIABLE` (`ASSIGNMENT_CONTEXT_UNRECORDED`) unless an ASSIGNMENT binding wins; PROGRAM readers get `404`; `contextAt` returns `UNKNOWN`. The migration day itself is unknown for the date as a whole.
- **Transition days** (H2): ambiguous for date-only questions by design; instant questions (`contextAt`) are exact.
- There is **no way to repair** an unknown interval: retroactive corrections are deferred (H3). A later, separately authorized correction workflow would append evidence; it would not rewrite these rows.

The number of unknown legacy assignments in a real database is reported by `SELECT count(*) FROM assignment_context_history WHERE provenance = 'UNKNOWN_LEGACY'` after the migration. No production data exists; the test databases show both classes (LOCAL-VERIFICATION).

### 3.1 Legacy limitations accepted by the Owner (4.1A-Q1, 2026-11-20)

Three classes of context, distinguished by `provenance`:

| Class                   | Provenance                                                                           | Meaning                                                                                                | Use                                   |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| Verified post-migration | `CREATED`, `TRANSITION`, `DIRECT`, `MIGRATION_BASELINE` (from the migration instant) | Written by the database at the change, under the 4.1A guards                                           | Reliable                              |
| Reconstructed legacy    | `RECONSTRUCTED`                                                                      | Derived from a pre-4.1A revision chain that passed every consistency test (BATCH-4.1A-ARCHITECTURE §3) | Reliable, **with limited provenance** |
| Unknown legacy          | `UNKNOWN_LEGACY`                                                                     | Chain incomplete, inconsistent or unprovable                                                           | Never reliable; fails closed          |

**What is not claimed.** A complete-looking chain does not prove that no unrecorded direct-SQL change happened before 4.1A.

- **Programs:** program changes needed their revision from migration `20261112120000` onward.
- **Positions:** position changes had no guard until 4.1A. A position change A→B→A made by direct SQL without a version increment leaves no evidence and cannot be detected.

Nothing is fabricated or repaired; no automatic or retroactive correction exists.

**Effect on policy resolution.** Reconstructed context is used like verified context for POSITION and PROGRAM resolution. A wrong pre-4.1A position (the undetectable case above) could therefore select a different POSITION-level binding for a legacy date. Two limits bound this:

- no attendance policy existed before Batch 4.1, which forbids effective dates on or before its own "today" (P4-D34);
- policy bindings take effect no earlier than the day after they are created.

So a reconstructed date can resolve only if it falls on or after the first binding's effective date and before this migration. Unknown legacy context keeps failing closed.

**Effect on historical authorization (conservative).** PROGRAM scope relies only on the **program** component, which was database-guarded from `20261112120000` onward. Reconstructed intervals before that date carry the same limitation; unknown intervals are refused (`404`).

**Effect on future attendance derivation (Batches 4.3–4.5).**

- Capture records instants after 4.1A, where context is verified.
- Re-derivation of pre-4.1A dates must:
  - read `provenance`;
  - surface `reconstructed: true` (now returned by the day context) as limited-provenance evidence, never as verified context;
  - keep failing closed on `UNKNOWN_LEGACY`.

## 4. Authorization correction (S4)

PROGRAM-scoped readers are authorized by the assignment's program **on the requested date**, from the history, against their **current** active program grants. Transition days and unknown context are refused (`404`, no context diagnostic, the same answer as a hidden or missing assignment). Organization-wide readers, SELF and ASSIGNED_PEOPLE are unchanged. MFA, age protection (`workforce.read_minors` today), current-permission enforcement (a revoked grant loses access) and privacy-preserving errors are preserved. Authorization runs before resolution, so an ASSIGNMENT binding can never widen access. The definitive correction was implemented; no interim protection was needed.

## 5. Migration

`20261126120000_assignment_context_history` (forward-only):

- creates the table, constraints, guards, triggers and the position revision guard;
- replaces the invariant view `attendance_invariant_violations` (adds `ACX`; the Batch 4.1 rows are unchanged);
- reconstructs legacy history (§3 of the architecture document) **before** the triggers exist; no existing row, revision or audit event changes (upgrade test fingerprint).

**Impact:** one row per assignment plus one per recorded context change (two for unknown legacy assignments). The reconstruction is one pass per assignment in the migration transaction (timing: LOCAL-VERIFICATION). **Rollback:** none provided (forward-only convention). Not run against production (not authorized).

**Direct-SQL behaviour change:** a position change by direct SQL without its revision is now refused at commit (H3). No API path is affected.

## 6. API changes

None to routes, request or response schemas, or error codes. Behaviour:

- `GET /attendance/policy-resolution`: dates before and after a transition resolve with their own context (previously refused on and before the change); a transition day is `409 POLICY_CONTEXT_UNRELIABLE` (`ASSIGNMENT_CONTEXT_CHANGED`); PROGRAM readers are scoped by the date's program.
- `PATCH /assignments/:id`: may answer `409 CONFLICT` if a position or program change would take effect at or before the current context's start (same instant, a clock behind the database clock against a migration or direct-SQL start, or a test clock).
- Internal: `AttendancePolicyService.contextAt(assignmentId, instant)`.

## 7. Scheduling effects

None functional. The TR cut reads the captured transition instant (`ImpactContext.transitionAt`) instead of a separate clock read in the same request. Phase 3 suites pass unchanged (LOCAL-VERIFICATION).

## 8. Files

- `apps/api/prisma/migrations/20261126120000_assignment_context_history/migration.sql` (new), `prisma/schema.prisma` (model `AssignmentContextHistory`, back-relations).
- `apps/api/src/attendance/assignment-context.ts` (new), `policy-resolution.ts`, `attendance-policy.service.ts`.
- `apps/api/src/workforce/work.service.ts`, `people.service.ts`, `scope-coverage.ts` (`openSql` exported).
- `apps/api/src/scheduling/workforce-impact.service.ts` (`ImpactContext.transitionAt`).
- Tests: `test/assignment-context-history.int-spec.ts`, `test/assignment-context-migration.int-spec.ts` (new); `src/attendance/assignment-context.spec.ts` (new); `policy-resolution.spec.ts`, `test/attendance-policies.int-spec.ts`, `test/work-migration.int-spec.ts`, `test/scheduling-migration.int-spec.ts`, `test/people.int-spec.ts` (expectations updated: the Batch 4.1 "unreliable before a transfer" behaviour is replaced by H1/H2; the trigger and exclusion-constraint inventories gain the new objects; `TRUNCATE workforce_revisions` is now refused by the foreign-key rule first). The Batch 4.1 barrier test in `attendance-policies.int-spec.ts` was made deterministic (BATCH-4.1A-SECURITY-REVIEW §3).
- Docs: this file, BATCH-4.1A-ARCHITECTURE, -LOCAL-VERIFICATION, -SECURITY-REVIEW; OPEN-DECISIONS §0b, ROADMAP, README, DATA-MODEL §11.1, ATTENDANCE-POLICY-ENGINE §7.1, PERMISSIONS-AND-SCOPES §3, API-CONTRACTS §10, PHASE-3-INTEGRATION §1.1, TEST-AND-ACCEPTANCE-PLAN §1.1, BATCH-4.1-NOTES §12, BATCH-4.1-SECURITY-REVIEW §4, phase-2 ARCHITECTURE §6.1.

## 9. Residuals and dispositions

Recorded in OPEN-DECISIONS §0b (brief §21). In addition:

- **Writer setting is a soft guard** against deliberate direct SQL (any session can set it); the commit-time chain check still holds. Control: database role separation F8 before production (as Batch 4.1 S7).
- **Legacy direct-SQL position changes without a version bump (security review S3)** cannot be detected by any recorded evidence: before this migration position changes had no database guard, so A→B→A by direct SQL that left `version` unchanged produces a chain that looks complete. **Accepted by the Owner with explicit limitations (4.1A-Q1, §3.1).**
- **Phase 3 backstop guards and the transition instant (architecture review A1):** see BATCH-4.1A-ARCHITECTURE §7. **Approved (4.1A-Q2); paused on 4.1A-Q2a** (§10).
- **`today` and the transition instant are two clock reads (reviews S6, A6):** predates 4.1A; across local midnight the template-cut date and the duty cut can differ by one request's duration. Not changed (outside the authorized change).
- **Instant contract for capture (architecture review A3, re-review RR4):** Batch 4.3 must read the context under the Person or assignment lock (P4-D30), and add a batched form (`contextAtMany`) and a set-based SQL predicate (`tstzrange @>`). A `DIRECT` interval start (truncated) can be 1 ms before its revision's `recorded_at` (rounded); compare with that tolerance or not at all.
- **Per-level refinement not adopted:** on an ambiguous day, resolution fails even when the date's single position would decide the POSITION level. This is the conservative reading of H2; a refinement would need an Owner decision.

## 10. 4.1A-Q2: transition-instant consistency in the Phase 3 guards (paused for 4.1A-Q2a)

**Guards concerned.** Each decides "not yet started" for a transfer with the database's `now()`, the transaction start:

- `assignment_schedule_guard`: duties left in the old program;
- `assignment_coverage_guard`: coverage left in the old program;
- the `coverage_assignments` commit check (S12, the same clause from the coverage side).

The TR cut, the revision and the history use the API's captured instant **T**, read a few milliseconds later inside the same transaction. Any duty starting between `now()` and T is "started" for the API but "not started" for the guards, so the commit is refused (fail closed; never a wrong write).

**Why the correction needs a decision.** T is produced by the application clock (the injected `Clock`; months ahead of the database clock in the test suites). The database can verify a timestamp only against its own clock. The Owner's requirement to reject an unauthorized historical or future timestamp therefore needs a defined window between the two clocks. Within it T is accepted; outside it the commit is refused. Nothing defines that window today: not its size, not who may set it, not how test databases with injected clocks are treated. These are new rules, so implementation is paused (the Owner's instruction).

**Direction of risk.**

- A **past** T only makes the guards stricter: more duties count as not started, so more commits are refused.
- A **future** T would weaken them: duties that have not started would be treated as started and could stay in the old program. Only the future side is a safety concern.

**Options for 4.1A-Q2a:**

| Option              | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                      | Effect                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A (recommended)** | The guards use T only if it is the instant of the assignment's current `TRANSITION` interval written in this transaction, backed by its revision, and within [`transaction_timestamp()` − W, `clock_timestamp()` + W]; otherwise the commit is refused. W is stored in a database-owned settings row that the application role cannot change (F8); production W is small (for example 5 s, Owner to choose); test databases set a wide W. | Exact Phase 3 semantics in production; rejects substituted timestamps beyond W; needs the W value and the test policy.                                                 |
| B                   | The database clock becomes the authority for transition instants: the API reads `clock_timestamp()` in the transaction and uses it for the cut, the revision and the history; the guards verify it exactly.                                                                                                                                                                                                                               | No tolerance needed. But the TR cut's time source changes from the injected clock, which changes Phase 3 transfer semantics in tests (and in principle in production). |
| C                   | Keep the guards on `now()` (status quo) and record the residual.                                                                                                                                                                                                                                                                                                                                                                          | Fail closed for duties starting within milliseconds of a transfer; no new rule.                                                                                        |

No guard has been changed. The transition setting already stays set until commit (`921fe5d`), so Option A or B can be applied narrowly once decided.
