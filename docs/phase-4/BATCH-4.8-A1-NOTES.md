# Batch 4.8 A1 — Attendance read APIs (record)

Authorized by the Owner after PR #64 merged (main `1e49bb0`); decisions OPEN-DECISIONS §0ad (G1–G4) and §0ae. API and contracts only: no frontend pages, no migrations, no exception linking (G4).

## 1. Routes

All routes need `attendance.read` for the resource and return `Cache-Control: no-store`. Schemas: `packages/contracts/src/attendance-reads.ts` (and the `personId` field in `attendance-approvals.ts`).

| Route                                    | Readers                                                    | Result                                                                             |
| ---------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `GET /attendance/people/:id/timesheet`   | any reader covering the Person on at least one period date | one timesheet; `FULL` (SELF, ORGANIZATION) or `CLIPPED` (PROGRAM, ASSIGNED_PEOPLE) |
| `GET /me/attendance/timesheet`           | SELF                                                       | the linked Person's own timesheet, `FULL`                                          |
| `GET /attendance/timesheets?programId`   | PROGRAM or ORGANIZATION (`403` for ASSIGNED_PEOPLE only)   | timesheets of the program's Persons, keyset-paged by Person (≤ 10)                 |
| `GET /attendance/day?date&programId?`    | PROGRAM, ASSIGNED_PEOPLE or ORGANIZATION                   | one row per covered Person on the date, keyset-paged by Person (≤ 100)             |
| `GET /attendance/approvals?…&personId`   | unchanged                                                  | the existing list, narrowed to one Person (G2)                                     |
| `GET /me/attendance/correction-requests` | SELF                                                       | the account's own requests, newest first, keyset-paged (G3)                        |

**Periods (P4-D23).** `week=<Monday>` (Monday to Sunday) or `from` and `to` (1 to 31 days inclusive), never both, never neither (`400`).

## 2. Privacy by construction

Every timesheet day and every daily-list row is built from the Batch 4.5B-2 day view (`buildViewFor` → `buildDayView`) for the same Person, date, visibility and per-date coverage. So:

- **Historical scope.** Coverage is evaluated per date (program grants on the assignment's reliable program that date; supervision only on dates it was in effect, OD-2). A `CLIPPED` timesheet lists only dates the reader covered; a Person covered on no period date is the generic `404` (identical to an unknown Person).
- **No Person-level totals for program readers.** `CLIPPED` days and periods carry `totals: null` and only `coveredSessionMs`; no hash, no `otherAssignmentsMs` (timesheets never carry it, not even `FULL`).
- **No hidden exception counts.** Counts are of the exceptions the view shows (open; open and `BLOCKS_APPROVAL`).
- **No assignment or program inference.** `programId` is shown only where the day view shows it; a period's assignment program only when uniform across listed days. A `programId` filter on the daily list matches only through ORGANIZATION scope or a PROGRAM grant on that program; supervision never matches it (so a supervisor cannot probe an assignment's program). Without `programId`, supervision-covered Persons are listed.
- **Protected Persons.** Only with `workforce.read_minors`, otherwise absent from lists and the generic `404` for single reads. Each protected Person shown is revalidated in a second transaction under the shared access lock and audited with the existing `attendance.day.protected_viewed` action (`details.view` = `attendance_timesheet`, `attendance_timesheets` or `attendance_day_list`; no attendance values). A failed audit is `503` and nothing is returned.
- **SELF.** `/me/...` routes resolve only the account's linked Person (no id parameter).
- **Approval vs settlement.** Daily-list assignments carry `approvalStatus` (stored decision, `PENDING` when none) and `settled` (§0aa decision 5) separately; both `null` for volunteer assignments and days without a derivation row.
- **Snapshot and determinism.** Each request reads in one `REPEATABLE READ READ ONLY` transaction; nothing is derived, recomputed or written (except the protected-read audit row). Sums are of the stored per-day values.

## 3. G2 and G3

- **G2:** one added predicate (`da.person_id = :personId`) inside the existing scoped query. A hidden, protected-without-`read_minors`, uncovered or unknown Person yields the same empty page as a Person with no rows; pagination, authorization, settlement and recomputation semantics are unchanged.
- **G3:** same eligibility as withdraw (SELF `attendance.read`, a linked Person, `requested_by_user_id` = the account). A successor account linked later to the same Person does not see its predecessor's requests. The decider is never named. Cursor: `<created_at to the millisecond>.<id>`. For a protected Person the list is audited with `attendance.correction_request.protected_viewed` (`view: attendance_correction_requests`, `operation: own_list`, item count); a failed audit is `503`.

## 4. Owner decisions (OPEN-DECISIONS §0ae A1-Q1 to A1-Q3)

All three were approved by the Owner on 2026-12-18 (A1-Q3 provisionally). They were recorded in the PR #65 metadata at merge and written here by the Phase 4.8 F2 documentation follow-up; no A1 behaviour or performance threshold changed.

1. **Daily-list `status` for PROGRAM and ASSIGNED_PEOPLE readers.** API-CONTRACTS §6 lists a status column for every reader, but the approved `CLIPPED` rule (Q10, OD-3) never shows an open session. A live status (clocked in, on break) would disclose one. A1 returns `status: null` for `CLIPPED` rows. Options were: keep (recommended), or approve a clipped status derived only from covered pieces. **APPROVED (A1-Q1): keep `status: null` for `CLIPPED` rows.**
2. **`programId` optional on `GET /attendance/day`.** §6 shows `programId` in the path query; A1 makes it optional so ASSIGNED_PEOPLE readers (who must not filter by program) can list their supervised Persons. With it, behaviour is as §6 describes. **APPROVED (A1-Q2).**
3. **Program timesheet page size.** TEST-AND-ACCEPTANCE-PLAN's performance target names a page of 50 Persons × 14 days. After review finding M1, A1 caps a page at 10 Persons (≤ 31 days each) until the performance gate measures it; the target itself is unchanged and the gate stays open. Options were: keep 10 until measured (recommended), or raise to 50 after batching `loadPairs` and measuring. **APPROVED PROVISIONALLY (A1-Q3):** the 10-Person limit is provisional and must be reassessed on reference hardware before production acceptance; the performance target and gate are unchanged and stay open.
4. **Volunteer assignments** show `approvalStatus: null` (volunteer approval is Phase 5, P4-D32).

## 5. Independent security review

No Critical or High findings. Fixed in this PR:

- **M1 (bounded work):** the read transaction now has an explicit `maxWait` 10 s / `timeout` 30 s (not Prisma's 5 s default), and program timesheets are at most 10 Persons per page (each ≤ 31 days).
- **L1:** the own-requests cursor must round-trip as a real instant (a rolled-over `02-30` is `400`, never a `500`).
- **L2:** pages are filled past any Person the per-date gate drops, and the cursor is always the last Person returned (`keysetPage`).

**Re-review of the fixes:** no Critical, High or Medium. Fixed: a read that outruns its transaction bound (P2028) is the generic `503`, not a `500`; the own-requests cursor year must be ≥ 2000 (year 0 would reach PostgreSQL). Accepted Low (documented): the work per page is bounded by the 30 s transaction timeout rather than by a count of examined Persons; Persons are dropped only if the SQL route and the per-date gate disagree, which they are built not to do. Capping examined Persons would require a cursor naming a dropped Person, which L2 removed.

## 6. Residuals and gates (unchanged)

TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open. Each listed day costs the same queries as one day-view read; program timesheets of 10 Persons over 31 days and 100-row daily lists are performance-gate items; batching `loadPairs` is a later optimisation (no new thresholds set).
