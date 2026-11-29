# Phase 4, Batch 4.5B-2 — Attendance day reads: FULL/CLIPPED views, historical authorization, protected-read audit

**Status:** implemented on `feature/phase-4-batch-4.5b2-attendance-reads` from `main` `2d23134906a34bd2b7581495e5b1f09fd20dc453` (tree `18c6991bcbc222bd93a3660fc477d6073fa862e0`), Draft PR, awaiting review and separate squash-merge authorization. **Batch 4.6 and later batches are not authorized.**

**Decisions:** OPEN-DECISIONS §0k (OD-1 to OD-10 and the five final confirmations) and §0j (Q10–Q16). Verification: BATCH-4.5B2-LOCAL-VERIFICATION.md. Review: BATCH-4.5B2-SECURITY-REVIEW.md.

## 1. Scope

**In 4.5B-2:**

1. `GET /api/v1/attendance/people/:personId/day?date=YYYY-MM-DD` and `GET /api/v1/me/attendance/day?date=YYYY-MM-DD`, both `attendance.read`, `Cache-Control: no-store`, strict query (`attendanceDayQuerySchema`; unknown parameters are refused).
2. The contract `packages/contracts/src/attendance-day.ts` (`attendanceDayViewSchema`, strict objects throughout).
3. Attendance-only historical authorization (`attendance-read/attendance-read-access.ts`), composed from the existing helpers without changing them.
4. The pure view builder (`attendance-read/attendance-day-view.ts`): FULL and CLIPPED, clipping, `coveredSessionMs`, `otherAssignmentsMs`, exceptions, presence, derivation state.
5. The read service (`attendance-read/attendance-read.service.ts`): T1 snapshot and T2 protected-read audit.
6. The audit action `attendance.day.protected_viewed`.
7. Tests (unit, integration, route protection, performance, mutations) and the documentation corrections (§7).

**Not in 4.5B-2:** the daily program view, timesheets and other §6 reads; approval fields and workflows (OD-9, Batch 4.6); any frontend page; any migration; any change to `assertMayResolve`, `openSql`, the shared workforce coverage helpers or the derivation engine.

**No migration.** The batch adds no table, column, index, trigger or enum value. The audit action is a contract catalogue entry; `audit_events.action` is free text.

## 2. Views

`visibility` is decided from the route T1 established, never from coverage completeness:

| Route        | How it is established                                                                           | Visibility |
| ------------ | ----------------------------------------------------------------------------------------------- | ---------- |
| SELF         | `/me/...`, or the Person route for one's own linked Person, with a SELF `attendance.read` grant | `FULL`     |
| ORGANIZATION | `attendance.read` at ORGANIZATION scope                                                         | `FULL`     |
| SCOPED       | PROGRAM or ASSIGNED_PEOPLE `attendance.read` covering at least one assignment on the date       | `CLIPPED`  |

**FULL:** the stored physical projection; Person-level totals (FULL or PROVISIONAL derivations only; `null` otherwise, never zero); the Person-day hash and `underivableCode`; every allocation piece (ORIGINAL, COVERAGE, UNSCHEDULED); every session and break; every exception that is not stale (OD-7); CONFIRMED and FLAGGED presence.

**CLIPPED** (Q10, OD-3, OD-4):

- `assignments`: only covered assignments, with the assignment-day values and hash.
- `allocations`: only covered ORIGINAL/COVERAGE pieces (never UNSCHEDULED or another assignment's piece); `overlapAuthorizationIds` only when both of the authorization's assignments are covered.
- `sessions`: only CLOSED sessions, intersected with the union of covered pieces (one entry per covered piece); breaks intersected with that piece. Open and unresolved sessions never appear.
- `presence`: only confirmations of a covered occurrence (no unscheduled presence).
- `exceptions`: assignment-owned ones only when their assignment and program are covered on their date; an UNAUTHORIZED_OVERLAP interval is clipped to covered time and never carries the other side's count. Person-level UNSCHEDULED_ATTENDANCE, AMBIGUOUS_ALLOCATION, UNSCHEDULED_PRESENCE and NETWORK_UNEXPECTED are hidden; MISSING_CLOCK_OUT, BREAK_END_MISSING, LONG_SESSION and REQUIRED_BREAK_NOT_TAKEN appear only as type, severity and status when their session intersects covered time.
- `physical`, `totals`, `personDayHash` and `underivableCode` are always `null`.
- `coveredSessionMs`: the measure of the **union** of covered pieces whose local date is the requested date (clocked-in time inside covered duties, breaks included; not scheduled time). `null` without a FULL or PROVISIONAL derivation.
- `otherAssignmentsMs` (Q11, OD-5, R-B2-2): `null` unless the stored state is FULL, nothing is pending, the date is before the organization's local today and the Person is not age-protected. It is also `null` when any non-covered ORIGINAL/COVERAGE piece of the date is not reliably attributed (the assignment invalid on the date, no single reliable non-reconstructed program, or a frozen program that differs from it). Otherwise it is the measure of (union of the non-covered scheduled pieces) minus (the covered set). UNSCHEDULED and ambiguous time is never included. It is never partial.

**Derivation state** (Q13): `state` (`NONE` when no row), `version`, `derivedAt`, `recomputePending` (an unprocessed request for the Person within D−2..D+2), `retrying` (a pending request whose last attempt failed; no error text), and `current` = FULL or PROVISIONAL with nothing pending. Values are the stored derivation, never recomputed. Nothing in the view means approved or payable.

**Dates** (OD-6): allocation pieces carry `ownerDate` (the session's attribution date) and `localDate` (the date the piece counts for). The facts include pieces whose owner date or local date is the requested date; coverage and the aggregate are judged on the piece's local date. Arithmetic is on instants, so DST days are exact (unit test, 2027-11-07).

### 2a. L3 redaction in CLIPPED (Owner decision 1, 2026-11-29; OPEN-DECISIONS §0l)

- `assignments[].programId`: only when the program is one of the reader's PROGRAM grants, otherwise `null`. A supervision-only reader never learns a program identifier.
- `allocations[].overlapStatus` (now nullable): `NONE` is always shown. `AUTHORIZED` and `UNAUTHORIZED` are shown only when every overlapping scheduled piece of another occurrence (from any date) is covered for the reader, and every cited authorization has both sides covered. Otherwise the field is `null`: withheld, never replaced by `NONE`.
- **Piece merging:** contiguous pieces of one occurrence, role, session and dates are merged when either one's status is withheld. Durations are summed, ids are unioned and then filtered, and the status is `null`. The derivation's split points would otherwise reveal an uncovered duty's start and end.
- **UNAUTHORIZED_OVERLAP exceptions:** hidden from a CLIPPED reader unless every assignment they overlap is covered (supersedes Q12 for that case). When shown, they carry the single-fragment own-side interval.
- **Partner facts:** T1 loads every scheduled piece that overlaps the view's pieces and exception intervals, from any date (`partnerPieces`, with explicit `timestamptz` bounds). It is never returned. Partners are judged on their own local date; a partner outside D−1..D+1 has no pair, so it is treated as uncovered (fail closed).
- FULL views, covered intervals and attributed totals are unchanged.
- These rules apply to every CLIPPED reader.
- **Decision 2:** an ended assignment of a protected Person does not bypass current `read_minors` (identical 404).
- **Decision 3:** an unresolved earlier session keeps `otherAssignmentsMs` `null` (L-b).

## 3. Historical authorization (OD-1, OD-2, OD-5; confirmation 4)

For each assignment of the Person on D−1, D and D+1 (`loadPairs`, one statement per date):

- **valid:** the assignment and its engagement are ACTIVE (never CANCELLED) with `start_date <= date <= end_date` (open end allowed). An ended assignment stays readable for the dates it covered; a future start never covers.
- **byProgram:** `historicalProgramCoveredSql(read.programs, …, date)` — every context interval touching the date has a reliable, non-reconstructed program within the reader's **current** PROGRAM grants, and there is exactly one program (a transfer day fails closed even for a reader of both programs).
- **bySupervision:** `assignmentCoveredSql({ anchor }, …, date)` with the reader's current linked Person — supervision in effect on the date; supervision begun after it never counts.
- **reliableProgram:** the single reliable, non-reconstructed program of the assignment on the date, else `null`.

A piece, exception or presence row is covered when its pair is valid and either covered by supervision, or covered by program **and** its frozen program equals the reliable program **and** is one of the reader's programs.

`workforce.read_minors` is required for an age-protected Person on every non-SELF route (`minorOkSql`, evaluated today, Q15).

**Refusals** (no existence disclosure):

- No `attendance.read` reach at all (Payroll Staff, workforce-only readers): `403`, recorded as an access denial, before any Person lookup.
- `/me` without a linked Person: `404` (`NOT_LINKED`); without a SELF grant: `403`.
- Unknown or MERGED Person, protected Person without `read_minors`, or no covered assignment on the date: the same `404` body (`No person with this ID.`), decided in T1 before any attendance fact is read.

## 4. Snapshot and protected-read audit (OD-10; confirmation 3)

**T1** is one `REPEATABLE READ` transaction set `READ ONLY`: grants, the account link, coverage, the history pairs, the protected flag, the day row, assignment-days, allocations, exceptions, sessions, breaks, presence and pending requests all come from one snapshot. The derivation consumer commits a derivation with its acknowledgement atomically, so the view never combines a derivation with another state's request status. T1 takes no row locks and no advisory locks.

**T2** runs only for an age-protected Person (SELF included), after T1 commits and before the response is released:

1. `AccessMutations.run(..., { lock: 'shared' })` takes the access-control advisory lock in shared mode (grant and link changes take it exclusively) and reloads the reader's grants.
2. It revalidates the **exact route** T1 used, with current state:
   - SELF: the account is still linked to the Person and still holds a SELF `attendance.read` grant (usable with no assignment);
   - ORGANIZATION: `read_minors` still satisfied and `attendance.read` still ORGANIZATION;
   - SCOPED: `read_minors` still satisfied and every pair T1 covered is still valid and covered by the same route (supervision, or program with the same reliable program).
     The recheck can only refuse; it never changes the view.
3. It records `attendance.day.protected_viewed` (actor, subject Person, `{ view, date, visibility, route }`; no totals, programs, devices or locations).

A failed revalidation is the same generic `404`; any other failure (the audit write) is a generic `503 SERVICE_UNAVAILABLE` with no attendance data. A grant revoked while T2 waits for the lock is seen by the recheck (integration test). An unprotected Person's read writes no audit event.

## 5. Performance (Q16, OD-8)

`test/attendance-day-read-performance.perf-spec.ts`: p95 ≤ 300 ms per view (FULL with 3 overlapping assignments and 12 sessions with breaks; CLIPPED with the aggregate; a protected Person including T2; a pending day). Results in LOCAL-VERIFICATION.

## 6. Files

- `packages/contracts/src/attendance-day.ts` (new), `index.ts`, `audit.ts` (action).
- `apps/api/src/attendance-read/` (new module: access, view, service, controller, module, unit spec); `app.module.ts` registration.
- `apps/api/test/attendance-day-read.int-spec.ts`, `attendance-day-read-performance.perf-spec.ts` (new); `route-protection.int-spec.ts` (two entries).

## 7. Documentation corrected (confirmation 5)

- ARCHITECTURE §12: PROGRAM/ASSIGNED_PEOPLE readers receive CLIPPED, never Person-level totals.
- OPEN-DECISIONS P4-D17 ("Visibility across programs"): superseded for reads by Q10/Q11 and OD-3; §0k added.
- API-CONTRACTS §5a and §6: the day reads are implemented; totals are FULL-only.
- TEST-AND-ACCEPTANCE-PLAN: AT42 (day-detail reads gated and audited) and §5 (Person day detail p95 ≤ 300 ms).
- PERMISSIONS-AND-SCOPES §3: CLIPPED without unique totals; the aggregate's `null` (R-B2-2); OD-4 exceptions; attendance day reads use supervision on the date (OD-2); Person-level exception ownership note.

## 8. Residuals

**New:**

- **R-B2-1** (open, derivation residual, OD-7): UNDERIVABLE and failure-fallback days leave earlier OPEN derivation exceptions (`derivation_owner_date` set). The read hides them while the day is not FULL or PROVISIONAL; the rows remain.
- **R-B2-2** (open, Low, accepted temporarily): a `null` `otherAssignmentsMs` on a completed, non-protected day tells a CLIPPED reader that another assignment had unreliable context that day (one bit). Avoiding it would mean dropping the aggregate.

- **L-a** (open, Low, review): T2 also rechecks D−1 pairs, which no released item uses. A context change touching only D−1 (or D+1), committed during a protected SCOPED read, causes a spurious generic 404. It only narrows access; a retry succeeds.
- **L-b** (open, Low; **kept** by Owner decision 3): an OPEN or UNRESOLVED session that started before D keeps `otherAssignmentsMs` `null` for later dates until it is resolved. No lookback cutoff; to be revisited with the future correction workflow.
- **L3** (**resolved**, Owner decision 1, §2a).
- **Minors and OD-1** (**decided**, Owner decision 2: fail closed, unchanged; regression test added).
- **L3-x** (**decided** 2026-11-29, privacy-first; OPEN-DECISIONS §0m): hidden from CLIPPED readers who cannot see every side; a read-layer redaction only. **Batch 4.6 requirement:** approval checks use the complete authorized internal exception state, never the redacted read response, so a partially authorized user cannot approve a blocked day because a blocking exception was hidden from them.
- **L1-agg** (**decided** 2026-11-29: a narrow exception to L3; §0m): a single duration with every Q11 restriction. The inference (non-zero means other scheduled work exists) is an accepted, documented limitation alongside R-B2-2.

- **Performance gates** (open, **no waiver**, §0m): investigation in LOCAL-VERIFICATION §3.3. Profiling and remediation design are in §3.5: latency-bound per statement (planning, ORM per-statement cost, duplicate presence reads), not I/O or locking. A small efficiency batch (C1–C3) and a reference environment are proposed; neither is authorized.: the presence gate (consumer ≥ 50/s; lock hold ≤ 15 ms) and the derivation gate (≥ 50/s) fail in the current container on both this branch and `main` `2d23134` alike (LOCAL-VERIFICATION §3). Thresholds are unchanged.

**Carried (unchanged):** PB2, PB3, PB5–PB7, PB8-8, PB12–PB17, PB15 headroom, N-B1–N-B3, and every earlier residual (BATCH-4.5B1-NOTES §10 and before).
