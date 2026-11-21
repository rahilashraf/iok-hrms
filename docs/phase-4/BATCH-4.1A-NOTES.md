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

| Class                | Provenance                                                                               | Meaning                                                                                                                  | Use                                                         |
| -------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Verified             | `CREATED`, `TRANSITION`, `DIRECT`, and `MIGRATION_BASELINE` (from the migration instant) | Written by the database at the change, under the 4.1A guards; for the baseline, the assignment's values at the migration | Reliable                                                    |
| Reconstructed legacy | `RECONSTRUCTED` (always **before** the migration instant)                                | Derived from a pre-4.1A revision chain that passed every consistency test (BATCH-4.1A-ARCHITECTURE §3)                   | Reliable for policy resolution, **with limited provenance** |
| Unknown legacy       | `UNKNOWN_LEGACY`                                                                         | Chain incomplete, inconsistent or unprovable                                                                             | Never reliable; fails closed                                |

Every reconstructed chain is split at the migration instant, so all context from 4.1A onward is verified (`MIGRATION_BASELINE`, then transitions). The day context reports `reconstructed: true` only for dates touched by a reconstructed interval.

**What is not claimed.** A complete-looking chain does not prove that no unrecorded direct-SQL change happened before 4.1A.

- **Programs:** program changes needed their revision once migration `20261112120000` was **applied** in a given database. Nothing records whether a reconstructed interval predates that.
- **Positions:** position changes had no guard until 4.1A. A position change A→B→A made by direct SQL without a version increment leaves no evidence and cannot be detected.

Nothing is fabricated or repaired; no automatic or retroactive correction exists.

**Effect on policy resolution.** For dates before the migration instant, reconstructed context is used like verified context for POSITION and PROGRAM resolution. The undetectable case above (a wrong pre-4.1A position) could therefore select a different POSITION-level binding on such a date.

A binding can apply to such a date only if its effective date falls on or before it. P4-D34 requires effective dates after the creation day, so a binding can cover only dates after it was created and before the migration. P4-D34 is enforced by the API with its injected clock (Batch 4.1 residual S7); direct SQL could backdate a binding, and F8 is the control. Unknown legacy context keeps failing closed.

**Effect on historical authorization: strictly conservative.** Reconstructed context never establishes PROGRAM scope; those dates are `404` for PROGRAM-scoped readers. Unknown context is also `404`. Organization-wide readers (who still get the policy answer) and SELF are unaffected.

**Effect on future attendance derivation (Batches 4.3–4.5).**

- Capture records instants after 4.1A, where context is verified.
- Re-derivation of dates before the migration must:
  - read `provenance`;
  - treat `reconstructed: true` as limited-provenance evidence, never as verified context;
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
- **Phase 3 backstop guards and the transition instant (architecture review A1):** resolved by 4.1A-Q2 (§10).
- **`today` and the transition instant are two clock reads (reviews S6, A6):** predates 4.1A; across local midnight the template-cut date and the duty cut can differ by one request's duration. Not changed (outside the authorized change).
- **Instant contract for capture (architecture review A3, re-review RR4):** Batch 4.3 must read the context under the Person or assignment lock (P4-D30), and add a batched form (`contextAtMany`) and a set-based SQL predicate (`tstzrange @>`). A `DIRECT` interval start (truncated) can be 1 ms before its revision's `recorded_at` (rounded); compare with that tolerance or not at all.
- **Per-level refinement not adopted:** on an ambiguous day, resolution fails even when the date's single position would decide the POSITION level. This is the conservative reading of H2; a refinement would need an Owner decision.

## 10. 4.1A-Q2: transition-instant consistency in the Phase 3 guards (implemented)

**Guards changed** (each previously decided "not yet started" for a transfer with `now()`, the transaction start):

- `assignment_schedule_guard`: duties left in the old program;
- `assignment_coverage_guard`: coverage left in the old program;
- the `coverage_assignments` commit check (S12, the same clause from the coverage side).

Each guard now calls `assignment_transition_cut(assignment)`. Their exact Phase 3 bodies are kept; only that one expression changed.

**The validated instant.** `assignment_transition_cut` returns the transition instant T only if **all** of these hold:

1. T is the instant of the assignment's current `TRANSITION` interval, written by the same writer as the current assignment row (same `xmin`; a transition inside a savepoint fails this). That T belongs to **this** transaction follows from condition 3;
2. an assignment revision recorded at exactly T was written by that same writer;
3. T lies within this transaction's own database time: `transaction_timestamp() ≤ T ≤ clock_timestamp()`.

Otherwise it returns `now()`, exactly the previous behaviour. A duty starting at or before a returned T has really started by the time the guard runs. So the guard is never weaker than the truth:

- a substituted future or historical instant is never used;
- a savepoint, a different row or a missing revision is never trusted;
- no tunable window and no new business rule are involved.

**Effect.**

- The guards and the API's TR cut agree whenever the application's T falls inside the transaction's own database time. This holds when the application and database clocks differ by less than the time between the transaction's start and T (if the application clock is behind), or between T and the guard at commit (if it is ahead): milliseconds to tens of milliseconds. Otherwise the guards keep their previous fail-closed behaviour (review FR3). Without that condition, a duty starting within milliseconds of a transfer could still be refused. That is safe, but it means the A1 mismatch is closed only under synchronised clocks. No test exercises the API path with a real clock: the boundary test takes T from the database clock. API-level agreement in production is therefore **not verified**.
- Where the application instant lies outside the transaction's database time (clock skew, or a test clock months away), the guards keep their previous, fail-closed behaviour.
- Transfer semantics, savepoint and transaction protections, and the deterministic same-instant `409` are unchanged.

**Evidence.** `test/transition-instant-guards.int-spec.ts` runs seven concurrent transactions on one real boundary, each started before S (the start of a duty or coverage) and transferring after it. The schedule guard is exercised by transferring a duty holder. The coverage guard and the coverage commit check are exercised by transferring a substitute and re-writing its coverage. The outcomes:

- the validated instant moves the cut, and the commit succeeds (schedule and coverage);
- a future instant, a savepoint transition, and a direct change without an instant each fall back to the transaction start, and are refused.

Function-level cases cover a malformed, past or unrelated instant; a transition without its revision; an instant before the transaction start; and a revision written inside a savepoint. A boundary that would fall at or after 23:45 Toronto time skips the test with an explicit message.

Mutants: LOCAL-VERIFICATION §6.

**Deliberately unchanged:** the occurrence-side commit check (`shift_occurrence_commit_check`) and the invariant views I6 and I6C keep `now()`. A transfer moves only duties that have not started, and the views are read after commit, so the transaction start is never the transfer boundary for them (review FR9).

**4.1A-Q2a (Owner confirmation requested, review FR4).** The Owner asked that substituted timestamps be rejected. The guards **ignore** them: they never use an unauthorized instant, and they fall back to the previous behaviour. The transition trigger itself still _accepts_ a supplied instant from direct SQL: it records T in the history, backed by a revision at T, which is the H1 residual S1. Refusing such a transition outright would need a defined window between the application and database clocks, plus a test-clock policy. That would be a new rule, and it is not implemented. F8 remains the control against direct-SQL writers (4.1A-Q3). **Owner: please confirm that "ignored by the guards, recorded under the F8 residual" satisfies "reject".**
