# Phase 4, Batch 4.5A — Full Attendance Derivation and Queue Completion: Notes

**Status:** implemented on `feature/phase-4-batch-4.5a-attendance-derivation` from `main` `b31e698` (tree `1e3394c`), Draft PR, awaiting independent review results, verification and separate merge approval. **Batch 4.5B, 4.6 and later batches are not authorized.**

Owner decisions: OPEN-DECISIONS §0i (Q1–Q11 and the required-break clarification). Verification: BATCH-4.5A-LOCAL-VERIFICATION.md. Review: BATCH-4.5A-SECURITY-REVIEW.md.

## 1. Scope

**In 4.5A:**

- canonical half-open interval arithmetic over integer milliseconds (`attendance-derivation/intervals.ts`);
- the pure derivation (`derive.ts`): physical time, allocations to published TIMED segments, as-of overlap classification, unscheduled and ambiguous time, paid, unpaid, mixed and unclassified breaks, unique and attributed worked time, unique and attributed scheduled time (SA24), expected, CONFIRMED and FLAGGED presence counts, derivation exceptions;
- the canonical derivation hash (`canonical-hash.ts`, `IOK-ATT-DERIV-1`), per Person-day and per assignment-day;
- the window loader (`derivation-inputs.ts`) and writer (`derivation.ts`);
- the completed recompute consumer (`attendance-jobs/physical-recompute.job.ts`): full acknowledgement, physical-only fallback, UNDERIVABLE;
- additive schema: `attendance_days` full columns and states, `attendance_allocations`, `attendance_day_assignments`, exception supersession columns, the request guard rule and invariants D1–D3;
- controlled supersession of derivation-owned exceptions (Q4);
- an additive `derivationBacklog` object in `GET /attendance/jobs/status`.

**Not in 4.5A** (Q1, Q3, Q6, Q8, Q9): the Phase 2/3 recompute triggers (publication of timed evidence, overlap creation and revocation, assignment changes, policy changes), `ATTENDANCE_EVIDENCE_AFFECTED`, `attendanceDaysAffected`, the web label, the attendance read endpoints (4.5B); manual allocation decisions and AT85, exception lifecycle actions, corrections, approvals, invalidation (4.6); frontends (4.7, 4.8); compensation and payroll (Phase 6).

## 2. Owner decisions applied (OPEN-DECISIONS §0i)

| Decision                      | Where                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q2 strict as-of authorization | `authorizationInForce`: approved ≤ T < revoked, plus programs, validity dates, organization-slot scope and ONE_TIME naming; allocations are cut at every approval and revocation instant |
| Q3 deferred decisions         | `ALLOCATION_DECISIONS_INPUT = { schema: 1, items: [] }` in every hash; no table, no workflow                                                                                             |
| Q4 controlled supersession    | `supersedeStale`, `supersedeStaleSegments`, `supersedeCancelledPrompts`; database guard enforces who, what and why                                                                       |
| Q5 unclassified breaks        | a break in unallocated time follows the session's ORGANIZATION revision; without a classification it is UNCLASSIFIED and never deducted                                                  |
| Q7 current assignment fields  | the assignment's id, dates and status are hashed; context comes only from `assignment_context_history`; any unresolvable segment makes the day UNDERIVABLE                               |
| Q10 presence counts           | `presence_expected_count`, `presence_confirmed_count` (CONFIRMED only), `presence_flagged_count`                                                                                         |
| Q11 states and milliseconds   | `PHYSICAL_ONLY`, `FULL`, `PROVISIONAL`, `UNDERIVABLE`; `*_ms` BIGINT columns; minutes only from the union                                                                                |
| Required-break rule           | `REQUIRED_BREAK_NOT_TAKEN` counts only break time unpaid under every overlapping allocation; details `meaning: REQUIRED_UNPAID_BREAK_NOT_SATISFIED`                                      |

## 3. Calculation rules

All arithmetic is over half-open `[start, end)` instants in integer milliseconds; totals are measures of unions, never sums.

- **Physical** `|S|`: the union of the owner date's CLOSED sessions (S6: a session belongs to the date it starts). OPEN and UNRESOLVED sessions have no end: they contribute nothing and make the day **PROVISIONAL**.
- **TIMED segments**: published ORIGINAL (minus published releases) and published CONFIRMED COVERAGE of the Person, from `ExpectedWorkService.forPerson`; UNCOVERED never; EXPLORING never releases; drafts and cancellations absent. A segment is TIMED when its own assignment's policy, resolved at the segment's date and start instant with the historical context, is TIMED. PRESENCE and NONE segments receive no time.
- **Allocation** of a segment to a closed session: `segment ∩ session`, cut at every point where the overlap classification can change; each row stores the segment's identity, its 4.4 semantic fingerprint (version 1), the policy revision, and its frozen published program.
- **Overlap classification** (Q2, AI20): a piece overlapped by another assignment's piece is AUTHORIZED only if, for every such assignment, an authorization was in force at that instant; otherwise UNAUTHORIZED with an `UNAUTHORIZED_OVERLAP` exception per side (owner program: that side's program). Allocations are never removed.
- **Unscheduled** `S − ⋃T`: UNSCHEDULED rows, never attributed; AMBIGUOUS when two or more of the Person's assignments could have received it at its start (an assignment whose policy cannot be established counts as a candidate: fail safe). The kiosk declaration is copied as a hint only.
- **Breaks** (P4-D14, P4-D29, AT79, Q5): each break piece is UNPAID at Person level only if unpaid under every allocation it overlaps; PAID if paid under all; MIXED otherwise; in unallocated time it follows the session's ORGANIZATION revision or is UNCLASSIFIED. **Net unique** = `|S| − |unpaid|` (CHECK-enforced). Each allocation subtracts its own unpaid part.
- **Attributed** per assignment-day: `|⋃ allocations − unpaid parts under that assignment|`; may sum to more than unique time (School 7 h + Hifdh 2 h = 9 h against 7 h unique).
- **Scheduled (SA24, P4-D33)**: unique = `|⋃ TIMED segments of the date|`; attributed = `|⋃ the assignment's TIMED segments|`; PRESENCE as counts only.
- **Exceptions**: UNSCHEDULED_ATTENDANCE and AMBIGUOUS_ALLOCATION (BLOCKS_APPROVAL), UNAUTHORIZED_OVERLAP (BLOCKS_APPROVAL), REQUIRED_BREAK_NOT_TAKEN (REVIEW), LATE_START and EARLY_DEPARTURE (INFO, grace P4-D13, not judged while a session of the duty is open), LOCATION_MISMATCH (INFO, P4-D27: a kiosk clock-in or clock-out inside a duty at a different work location). Dedupe key: type and SHA-256 of the cause fingerprint.

## 4. Overnight and daylight saving

A session belongs to its start date; its allocations keep each segment's own date. The consumer derives a **window**: the owner dates `D − 1 … D + 1` of the request date `D`, and rebuilds the assignment-days of `D − 2 … D + 2` from the fresh owners and the stored allocations of the outer owners (an allocation reaches at most one date either side: sessions ≤ 16 h, duties ≤ 24 h). Only dates with evidence, a request or an earlier row are materialized. Durations are instant differences (AT19: 9 h autumn, 7 h spring).

## 5. Hashes and reproducibility

- `derivationHash(value) = SHA-256("IOK-ATT-DERIV-1\n" + canonicalJson(value))`, keys sorted, integers only, ISO-8601 UTC instants.
- **Person-day hash**: version, sessions and breaks with their event ids, the segments' substance (role, occurrence, assignment, program, coverage, release ids, date, interval, fingerprint, policy revision and mode), the assignment inputs (Q7), the authorization approval and revocation instants used, presence fingerprints and confirmations, the empty decision input, and all outputs.
- **Assignment-day hash** (P4-D17, F6): that assignment's segments, allocations, presence, the session and break intervals **clipped** to its windows, the ids of events inside them, the assignment inputs and outputs. Evidence outside the assignment's windows does not change it.
- Revision numbers are stored with each allocation but not hashed (R-4.4-1): a cosmetic republication changes no hash; a material change does. Re-deriving unchanged inputs gives byte-identical hashes (integration and unit tests).

## 6. Queue completion

- **Claim**: requests with `processed_at IS NULL`, due and unleased, `FOR UPDATE SKIP LOCKED`, 5-minute lease.
- **Process** (one transaction): Person `FOR NO KEY UPDATE` → the Person's pending requests of the window `FOR UPDATE` → derive and write the window → acknowledge every locked request (`processed_at` and the newest physical generation) **only if** its generation is unchanged (folded into the UPDATE; a mismatch rolls everything back).
- A newer input waits for the Person lock and then opens a NEW pending request (the acknowledged row is final): never hidden (database guard: `processed_at` only with the newest physical generation).
- **Transient failure**: the attempt rolls back; a fallback transaction writes the request date's 4.3B physical projection, withdraws its earlier full values and allocations (state `PHYSICAL_ONLY`) and marks its assignment-days `PHYSICAL_ONLY`, acknowledges the physical generation only, and records attempts, backoff and a non-sensitive code. The full derivation is retried.
- **Deterministic defect** (a segment's policy, context or effective dates cannot be established): the owner day is **UNDERIVABLE** with a code (`POLICY_CONTEXT_UNRELIABLE`, `ASSIGNMENT_NOT_IN_EFFECT`, …), its allocations removed, its exceptions untouched, the request acknowledged (the state records the failed derivation); new input reconsiders it.
- The job keeps its name (`PHYSICAL_RECOMPUTE`) and schedule; no new infrastructure. `GET /attendance/jobs/status` adds `derivationBacklog` (pending, oldest, retrying, UNDERIVABLE days; aggregates only).

## 7. Exception supersession (Q4)

- Only the derivation (transaction-local `iok.attendance_derivation = on`) may move an exception to SUPERSEDED, recording `superseded_at`, `superseded_reason` and `superseded_derivation_hash`; the row, its details and dedupe key are preserved; SUPERSEDED is final.
- `CAUSE_NO_LONGER_DERIVED`: OPEN exceptions the same derivation step raised (`derivation_owner_date`, derivation types only) whose cause is no longer derived. A cause that still exists is raised again under the same key.
- `PRESENCE_NOT_CONFIRMED`: only `PUBLISHED_CANCELLATION` (no longer published live), `PUBLISHED_RELEASE` (the holder's duty wholly released by published releases) or `PUBLISHED_COVERAGE_WITHDRAWN` (the substitute's published coverage withdrawn). A re-timed or reassigned responsibility, a policy change or a late FLAGGED confirmation never supersedes it (reassignment escalated as R-4.5A-3).
- Never: RESOLVED or DISMISSED rows, capture-time or security exceptions, SCHEDULE_CHANGED_AFTER_CAPTURE (database guard).

## 8. Database (migrations `20261202120000_attendance_derivation_enums`, `20261202130000_attendance_derivation`)

- Enum values FULL, PROVISIONAL, UNDERIVABLE; enums `attendance_allocation_role`, `attendance_overlap_status`.
- `attendance_days`: 16 nullable columns; `attendance_days_derivation_check` ties every value to its state, `net_unique_ms = physical_ms − break_unpaid_ms`, `physical_minutes = physical_ms / 60000`, AI15 bounds.
- `attendance_allocations`: written only by the derivation (guard), replaced as a set per owner date, never updated, never truncated; ownership checked (closed session of the Person and owner date; the Person's assignment; the published holder or substitute; date and frozen program match). **No foreign key to Phase 2/3 rows** (no key-share lock while the consumer holds the Person: the 4.4 F1 cycle class).
- `attendance_day_assignments`: written only by the derivation, never deleted; state CHECK (FULL/PROVISIONAL with values and hash, PHYSICAL_ONLY or UNDERIVABLE with nulls).
- `attendance_exceptions`: `derivation_owner_date`, supersession columns and CHECK; guard replaced (every earlier rule kept; supersession rules added).
- `attendance_recompute_requests` guard replaced (every earlier rule kept; `processed_at` only with the newest physical generation).
- Invariant view: every earlier row plus D1 (allocation inside a closed session of its Person and owner date), D2 (no allocation of an owner day without a valid derivation), D3 (attributed time never exceeds its allocations).

## 9. Concurrency

Lock order unchanged (CONCURRENCY §3): the consumer takes the Person `FOR NO KEY UPDATE`, then request rows; it reads Phase 2/3, policy and overlap data without locks and writes only attendance rows. No new Person-after-duty step; the 4.4 F1/R1–R3 fixes are untouched. Barrier tests (both orders where symmetric): capture versus consumer, two workers on one Person-day, two workers on neighbouring windows of an overnight session, break evidence versus derivation, overlap revocation versus derivation, publication versus derivation, presence confirmation versus processing (4.4 R14, updated), restart after claim, failure after the physical projection before acknowledgement.

Policy writes take no Person lock (prospective only). The consumer reads under READ COMMITTED; a policy commit between two of its reads can only concern dates after today (R-4.5A-5).

## 10. Changes to earlier tests (semantics changed by approval)

4.3B/4.4 tests that asserted "`processed_at` is never set" now assert the 4.5A acknowledgement: a processed request is final and a later input opens a new pending request (administration 3 tests, administration-concurrency 6/8 and 7, presence AT22 day row, presence-concurrency R14). The 4.4 migration test deploys through its own migration before checking its guards (the 4.3B precedent).

## 11. Remaining for 4.5B

Publication, overlap, assignment and policy recompute triggers (Q2, Q6, Q7 requirement); the superset Person lock and REASSIGN pre-lock; `ATTENDANCE_EVIDENCE_AFFECTED` and `attendanceDaysAffected` (Q8); the read endpoints with clipping (Q9); AT60, AT61, AT74 (trigger part), AT75, AT76 (Phase 3 path), AT80, AT21/AT21b API level.

## 12. Residuals

Carried forward unchanged (BATCH-4.4-NOTES §13 and SECURITY-REVIEW §3): the 4.3B L2 generic authorization wording; N09; the session-rules prefetch race; the app-clock queue lease (also the full acknowledgement); clock and time-sync limits; audit UUID redaction; the meanings of `409 CONFLICT`; today's-age protection; preservation holds; attendance-evidence retention; safeguarding restrictions; direct/session-mode database connections; F8 database-role separation; bundled Prisma `effect` and Next.js `minimatch`; nonce-bootstrap replay and IPv6 throttling; production rollout restrictions; R-4.4-1 (decided), R-4.4-2 (decided), R-4.4-3 to R-4.4-8.

New (R-4.5A-n): see BATCH-4.5A-SECURITY-REVIEW §3.
