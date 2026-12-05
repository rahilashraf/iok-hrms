# Phase 4, Batch 4.5B-2 — Independent Security and Correctness Review

**Scope:** the attendance day reads (BATCH-4.5B2-NOTES.md): contracts, `attendance-read/` (access, view, service, controller), the audit action, the tests and the documentation corrections.

**Method:** an independent read-only reviewer, working from a clean export of the commit under review (never the working tree, which a mutation run was editing). The brief listed the Owner decisions (OPEN-DECISIONS §0k) and asked specifically for an adversarial review of the two-transaction design (T1 snapshot, T2 revalidation and audit). The first review was of `86fa1bc`. The fixes are in `3b8c38c`, re-reviewed from a clean export of that commit, whose files were checked against `git show`. The reviewer ran no tests; every verdict comes from reading the code.

## 1. Findings and resolutions (first review, `86fa1bc`)

| #   | Severity | Finding                                                                                                                                                                                                                                                                         | Resolution (`3b8c38c`)                                                                                                                                                                                                                                                                                             |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H1  | High     | T2 revalidated only the date-D pairs. A CLIPPED view also releases pieces and exceptions judged on D+1 (an overnight piece of a session owned by D). Revoking one program grant between T1 and T2 would therefore still release that program's D+1 piece of a protected Person. | `route.covered` keeps every covered pair of D−1, D and D+1, and T2 reloads pairs for the same dates (`readDates`). New integration test: "SCOPED: losing the coverage of an overnight piece of D+1 before T2 completes prevents release" (404, no audit row, the next read omits the piece). Mutant M26 is killed. |
| M1  | Medium   | OD-7 staleness was judged by the requested date's state, not the exception's own derivation owner day. Across midnight, a stale exception from an UNDERIVABLE D−1 showed on D, or a stale exception from D showed on D+1.                                                       | T1 loads `ownerDayStates` for the date, the exceptions' derivation owners and the owners of crossing sessions. An exception is hidden unless its own owner day is FULL or PROVISIONAL; a missing row hides it. Unit test "OD-7 across days"; mutant M27 is killed.                                                 |
| M2  | Medium   | `otherAssignmentsMs` could be partial: pieces of D owned by D−1 come from D−1's derivation, but only D's state was checked.                                                                                                                                                     | `null` unless every session owned by an earlier date that reaches into D (org-time-zone day bounds, T1) is CLOSED with a FULL owner day, and every piece of D has a FULL owner day. Unit test; mutants M28a–c.                                                                                                     |
| L1  | Low      | FULL listed sessions owned by other dates that were loaded only for clipping.                                                                                                                                                                                                   | FULL lists only sessions owned by the date. Unit test; mutant M29.                                                                                                                                                                                                                                                 |
| L2  | Low      | The clipped UNAUTHORIZED_OVERLAP interval spanned from the first covered fragment to the last, so it included the uncovered gaps between them, and it used all covered pieces.                                                                                                  | It is computed from the exception's own covered pieces, and shown only as a single contiguous fragment (otherwise `null`). Unit test; mutants M08e and M08f.                                                                                                                                                       |
| L3  | Low      | On the ASSIGNED_PEOPLE route, `assignments[].programId` can name a program outside the reader's grants (it is the covered assignment's own program). `allocations[].overlapStatus` reveals that an overlapping assignment exists.                                               | **Not changed — needs an Owner decision** (§4).                                                                                                                                                                                                                                                                    |
| L4  | Low      | The occurrence-id regex in the exceptions join accepted malformed values such as 36 dashes, which made the `::uuid` cast fail with a 500.                                                                                                                                       | Strict 8-4-4-4-12 regex.                                                                                                                                                                                                                                                                                           |
| L5  | Low      | Access denials were recorded on a second pool connection while T1 still held its own.                                                                                                                                                                                           | A `DeniedRead` sentinel ends T1 first; the denial is recorded afterwards, and the response is still a 403 that comes before any existence check.                                                                                                                                                                   |

Also raised for the Owner (Info, fails closed): `minorOkSql` uses _current_ `read_minors` coverage (Q15). A PROGRAM reader therefore cannot read a minor's days once the minor's assignment has ended, which may sit uneasily with OD-1 for minors.

## 2. Verified as correct

- **Two-transaction design (after H1):** sound.
  - T1 takes no row or advisory locks.
  - T2 takes the shared access-control lock (grant and link changes take it exclusively), reloads grants after the lock, and revalidates the exact route T1 used, never wider:
    - ORGANIZATION needs `read.org`;
    - SELF needs the link and the SELF grant (no assignment needed, `read_minors` not required);
    - SCOPED needs each pair T1 covered to be covered by the same route.
  - Nothing is released on any throw.
- **Error mapping:** an audit write throws a non-`AppException`, which becomes the generic 503 with no data (integration test with a failing trigger). A revalidation `AccessRefusal` becomes the same 404 body as T1's.
- **Deadlock:** no deadlock risk was found with the derivation consumer; it takes no advisory locks, and T1 takes none.
- **SQL injection:** none. `Prisma.raw` receives only literal aliases; dates, the time zone and arrays are bound parameters.
- **Dates and numbers:** the query is strict; dates are real calendar dates; `today` is computed in the organization's time zone; the crossing-session bounds are absolute local midnights (DST-safe); bigint totals are safe-integer checked.
- **CLIPPED content:** no Person totals or hash, no unscheduled or ambiguous pieces, no open sessions, OD-4 exception hiding, presence only for covered occurrences, and no approval or payroll fields. Audit metadata is `{ view, date, visibility, route }` only.
- **Existence disclosure:** the bodies for an unknown Person, an uncovered Person and a protected Person without `read_minors` are byte-identical. A 403 appears only without any `attendance.read` reach.

## 3. Re-review result (`3b8c38c`)

All seven fixes are correct and complete. **No new Critical, High or Medium findings.** New Low items, both accepted as fail-closed residuals:

- **L-a (Low):** the T2 recheck also includes D−1 pairs, which no released item depends on. A context change touching only D−1 (or D+1), committed during a protected SCOPED read, causes a spurious generic 404. A retry succeeds. It only narrows access and writes no audit row.
- **L-b (Low):** an OPEN or UNRESOLVED session that started before D keeps `otherAssignmentsMs` `null` for every later date until it is resolved. This follows "never partial", but a forgotten clock-out turns the aggregate off indefinitely. The Owner may wish to confirm it or bound the lookback.

Info: the pending window D−2..D+2 does not reach the owner day of a session longer than 48 hours, but that owner day's FULL-state check still applies. No integration test covers a crossing session on a DST date; the unit test covers the interval logic.

## 3a. L3 correction reviews (Owner decision 1, 2026-11-29)

**Review of `5e80992`: not yet approved.**

- **High:** a clipped UNAUTHORIZED_OVERLAP exception still exposed the uncovered duty's exact interval, because the L2 interval reads the unmerged pieces.
- **Medium:** the overlap-partner check used only the loaded pieces. A partner from another local date in an overnight session was missed, so a status could be disclosed.
- **Low:** the aggregate's existence signal (L1-agg), the merge widening (now documented in the contract), and the two meanings of `programId: null` (accepted, documented).

**Fixed in `2ee7f32` and `51bcb85`:**

- overlap exceptions are hidden unless every overlapped assignment is covered;
- `partnerPieces` covers every overlapping scheduled piece from any date;
- new unit and integration tests (a revoked authorization, an unloaded partner) and mutants M33–M35.

**Re-review of `51bcb85`: H1 and M1 fixed; no regressions; no Critical, High or Medium findings.**

- **Low:** the partner-window `Date` parameters lacked explicit `::timestamptz` casts, so a non-UTC session TimeZone could shift the window. Fixed in `e3dce9b`, together with a `reduce` in place of the argument spread.
- **Info:** exceptions can now be hidden from every non-organization reader of a one-sided overlap (escalated as L3-x).

Verified:

- **Bounding window:** sufficient; partners always come from the same session and derivation.
- **Partners outside D−1..D+1:** over-hide only.
- **Remaining L3 leaks:** none found across allocations, sessions, assignments, presence, exceptions and `coveredSessionMs`.
- **Decision 2 test:** meaningful.

## 4. Owner decisions requested (no code changed)

1. ~~**L3:**~~ decided 2026-11-29 (§3a). Previously: keep or hide `assignments[].programId` on the ASSIGNED_PEOPLE route when the program is outside the reader's grants, and keep or reduce `allocations[].overlapStatus` (AUTHORIZED or UNAUTHORIZED) when the other side is not covered.
2. **Minors and OD-1:** confirm that current `read_minors` coverage (Q15) governs historical reads of a minor's ended assignments (today this fails closed).
3. **L-b:** confirm that an unresolved earlier session keeps the aggregate off, or bound the lookback.

## 5. Owner decisions on the escalated items (2026-11-29, OPEN-DECISIONS §0m)

- **L3-x:** privacy-first hiding is approved as a read-layer redaction. Batch 4.6 must check approvals against the complete internal exception state, never the redacted response.
- **L1-agg:** the Q11 aggregate is a narrow, documented exception to L3.
- No code changed in this round.

## 6. Batch 4.5P remediation review (2026-11-30; `cc47ccb`, re-checked at `6b187ea`)

An independent read-only reviewer worked from a clean export, with the Owner's C1/C2/C3 requirements.

**Verdict:** C1, C2 and C3 are acceptable. C2 and C3 are proven exactly equivalent. C1 is equivalent in every realistic case, with one edge case in which the new result is the more complete one. No Critical, High or Medium findings.

**Verified:**

- no change to lock order, isolation, transaction boundaries or new locks;
- no change to authorization, the 4.5B-2 read endpoints, contracts or data exposure;
- C2 set equality is exact (NULLs, duplicates, missing occurrences), and the md5 terms are unchanged;
- the trigger-disabling test is safe (DDL inside a transaction that always rolls back, guard verified re-enabled, integration files run serially).

| #      | Severity | Finding                                                                                                                                                            | Resolution                                                                                                         |
| ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Low-1  | Low      | C1 can differ from a fresh single-date read for a segment starting after midnight of its date; the window resolves it, the old read did not                        | Documented in the C1 code comment and the notes (4.5P-L1); no code change                                          |
| Info-1 | Info     | The C1 comment overstated the lock argument (the F3 comment says some inputs are not Person-serialized)                                                            | Comment rewritten: watermark reads plus request and generation acknowledgement, with the lock protocol (`6b187ea`) |
| Low-2  | Low      | The DDL test holds ACCESS EXCLUSIVE until rollback; default 5 s transaction timeout                                                                                | `SET LOCAL lock_timeout = '5s'` and a 15 s transaction timeout (`6b187ea`)                                         |
| Info-2 | Info     | The race tests' fault injection depends on query order (`calls === 3`)                                                                                             | Accepted: the first order asserts the rollback actually happened, so a misplaced injection fails loudly            |
| Low-3  | Low      | No B-tree index on `coverage_assignments(substitute_person_id)`: the coverage branch is a sequential scan in both forms; the new form does one scan instead of two | Recorded as 4.5P-L3; a schema change is out of scope                                                               |

## 7. Pre-merge review against `main` `0509a33` (2026-12-04)

PR #49 was merged with `main` `0509a33` (Batch 4.7A) at `fbda648`. The two changes touch disjoint files and there were no conflicts.

An independent read-only reviewer then worked from the merged head, with the batch requirements and the focus areas listed in this document. The reviewer found no Critical, High or Medium defects.

| #      | Severity | Finding                                                                                                                                                                                                                                                                                                                                    | Resolution                                                                                                                                                                                                                                      |
| ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Low-1  | Low      | For SCOPED reads, T2 accepted a pair that T1 covered by both supervision and PROGRAM on whichever route still held. T1's view had used both routes: supervision releases pieces whatever program they record, and PROGRAM shows the program id. So a revocation of one route before T2 completed did not prevent release (confirmation 3). | **Fixed.** T2 now requires every route a pair had in T1 to still hold. The integration test "losing one of the two routes T1 used" covers both directions: it fails on the previous code (`200`) and passes with the fix (`404`, no audit row). |
| Low-2  | Low      | The reviewer reported that extreme dates (`9999-12-31`, years `0000`–`0099`) would reach `addDays` and fail with a 500 or use the wrong century                                                                                                                                                                                            | **Not reproducible:** `calendarDateSchema` already limits dates to `1900-01-01`–`2999-12-31` (`packages/contracts/src/organization.ts`), so these dates are refused with a 400 before the service runs. No change.                              |
| Info-3 | Info     | Refused reads of protected Persons are not audited: the 404 without `read_minors`, the 404 for no coverage on the date, and the T2 revalidation refusal. Only the 403 "no reach" is recorded.                                                                                                                                              | As specified (§3 of the notes; the tests assert "no audit row"). Auditing probes for minors would be a product decision for the Owner. No change.                                                                                               |
| Info-4 | Info     | Test gaps: OD-2 supervision that ended after D (and before D); Person-level supervision outside the reader's programs; the actor, outcome and subject of the protected-read audit row                                                                                                                                                      | Recorded as follow-ups. The route-switch case is now covered (Low-1).                                                                                                                                                                           |
