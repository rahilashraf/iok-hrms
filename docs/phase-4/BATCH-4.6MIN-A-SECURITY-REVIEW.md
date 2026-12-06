# Phase 4, Batch 4.6-min A — Security Review

**Method.** An independent, read-only review of commit `73ecfdd` against `main` `8b9c4a5`. The reviewer was given the code, the migration and the approved documents (OPEN-DECISIONS §0o, the design checkpoint, API-CONTRACTS §7–§8) but not the implementer's conclusions. Its findings were then verified and fixed or recorded. Mutation testing (§3) checks that the tests detect the security rules being removed.

## 1. Areas found sound

- **D1 SQL** (`review-scope.ts`). A NULL reliable program leaves an assignment out of the owned set, so a transfer day or unknown context fails closed. The overnight date series cannot be empty (`horizon_at` is NOT NULL), and an end exactly at midnight does not touch the next date.
- **One predicate set.** List, detail and every write use the same visibility and coverage SQL. Age protection (`minorOkSql`) is applied in SQL on every path, including counts-free paging.
- **Raw SQL.** `Prisma.raw` receives only internal alias literals. `$executeRawUnsafe` runs only the constant `SET TRANSACTION READ ONLY`.
- **Migration.** The replaced `attendance_exception_guard` differs from `20261202130000` only by the added D3 block. No later migration redefines it.
- **Concurrency.** Every write takes the shared access lock, then the Person row(s) (`FOR NO KEY UPDATE`; bulk sorted, before any item), then the row (`FOR UPDATE`). Authorization and version are re-checked after locking, and audits are written in the same transaction. No lock-order inversion between single and bulk paths. Submission idempotency is inside the transaction, scoped per actor.
- **Indistinguishable 404s.** Missing, other-Person, hidden-type, protected and uncovered ids return the same body, with no audit difference. Error bodies carry no programs or times.
- **Self check before visibility** reveals only the existence of the caller's own exceptions (contract order).

## 2. Findings and disposition

| ID  | Severity | Finding                                                                                                                                                                                  | Disposition                                                                                                                                                                                                     |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Medium   | The `programId` list filter matched Person-level items through any of the Person's assignments: a partial reader could probe other program ids to learn which programs the Person held. | **Fixed.** For unit-scoped readers the filter matches only assignments the reader covers on the date. Probe test in the AT77 parity case (`attendance-day-read.int-spec.ts`).                                   |
| M2  | Medium   | MINIMAL items returned `createdAt`/`updatedAt`; §0o D2 says "no times", and a session exception's creation instant is often a clock-out. Conflicts with the API-CONTRACTS wording.         | **Fixed with the stricter reading** (both `null` for MINIMAL); contract text aligned. **Owner decision requested** (NOTES §4.7).                                                                                 |
| L1  | Low      | Write visibility uses `attendance.read`; an ORGANIZATION writer with unit-scoped read gets `404`.                                                                                        | Fails closed; documented (NOTES §4.8).                                                                                                                                                                          |
| L2  | Low      | A cursor with an impossible date (`2026-02-31`) reached SQL and returned `500`.                                                                                                          | **Fixed:** the cursor date must be a real calendar date (`400`). Unit test.                                                                                                                                      |
| L3  | Low      | D3 compares the current account link only; an unlinked account could later review that Person's exceptions.                                                                              | Residual (needs a second actor; linking is serialized). NOTES §5.                                                                                                                                               |
| L4  | Low      | Database backstops: limit trigger counted without a lock; resolution columns of a RESOLVED row not guarded (pre-existing); withdraw actor not checked.                                   | **Limit trigger fixed** (locks the Person row first). The others are residuals; the API never does them. NOTES §5.                                                                                               |
| L5  | Low      | Bulk `access.denied` rows roll back if the bulk transaction fails.                                                                                                                       | Accepted: nothing changed, so nothing is recorded. NOTES §5.                                                                                                                                                     |
| L6  | Low      | The correction-request list has no required range or program.                                                                                                                            | Residual; bounded by status, limit and keyset paging. NOTES §5.                                                                                                                                                  |
| T1  | Info     | The "reopen racing a resolve" test passed whatever the interleaving.                                                                                                                     | **Replaced** by two concurrent reopens of one version: exactly one succeeds, one `409 CONFLICT`, one audit row.                                                                                                 |
| T2  | Info     | The overnight test builds sessions without allocations, so the MINIMAL session path is not combined with the two-date D1 check.                                                          | The session path is tested on real derived evidence (AT77); D1 across two dates is tested separately. Recorded.                                                                                                 |

## 3. Mutation testing

MUTATION_RESULTS

## 4. Secret scan

GITLEAKS_RESULT
