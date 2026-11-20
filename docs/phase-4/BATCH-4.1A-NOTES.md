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
- **Legacy direct-SQL position changes without a version bump (security review S3)** cannot be detected by any recorded evidence: before this migration position changes had no database guard, so A→B→A by direct SQL that left `version` unchanged produces a chain that looks complete. **Owner acceptance requested.** No production data exists; the test databases were written by the API.
- **Phase 3 backstop guards and the transition instant (architecture review A1):** see BATCH-4.1A-ARCHITECTURE §7. **Owner decision requested** whether a later batch should make those guards read the transition instant.
- **`today` and the transition instant are two clock reads (reviews S6, A6):** predates 4.1A; across local midnight the template-cut date and the duty cut can differ by one request's duration. Not changed (outside the authorized change).
- **Instant contract for capture (architecture review A3, re-review RR4):** Batch 4.3 must read the context under the Person or assignment lock (P4-D30), and add a batched form (`contextAtMany`) and a set-based SQL predicate (`tstzrange @>`). A `DIRECT` interval start (truncated) can be 1 ms before its revision's `recorded_at` (rounded); compare with that tolerance or not at all.
- **Per-level refinement not adopted:** on an ambiguous day, resolution fails even when the date's single position would decide the POSITION level. This is the conservative reading of H2; a refinement would need an Owner decision.
