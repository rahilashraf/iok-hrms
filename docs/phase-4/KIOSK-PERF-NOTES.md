# Kiosk Capture Performance Remediation (O1, O2; O3 design only)

**Status:** Draft PR, private development only. Separate from PR #49 (this branch starts at approved `main` `2d23134`). No schema, dependency, contract, privacy or threshold change.

**Authorization (Owner, 2026-12-01):**

- implement O1 and O2;
- O3 as a design only;
- O4, O5 and O6 not authorized.

Performance acceptance keeps every canonical workload and threshold, and the 10/10 per-run rule:

- presence consumer ≥ 50 Person-days/s;
- presence lock-hold p95 ≤ 15 ms;
- full derivation ≥ 50 Person-days/s;
- backlog recovery ≥ 50 Person-days/s.

R1 is for diagnostic comparison; R2 is for final acceptance.

## 1. Background

The investigation (PR #49 thread, 2026-11-30) found the same check-in transaction on `main` and PR #49.

A scheduled `PRESENCE_CONFIRM` sent 21 SQL statements plus COMMIT while it held the Person lock:

- the token check;
- the attendance-state read;
- seven published-schedule reads;
- a second read of the organization row;
- four policy-fact reads;
- the existing-confirmation check;
- six writes.

Work under the lock was about 5 ms in PostgreSQL and 3.5–4 ms in Node. The slow samples came from Node-side and wake-up variance across the round trips. The gate failed in 6 of 10 runs on both `main` and PR #49.

## 2. O1 — the organization row is read once

**Change:**

- The capture already read the organization's time zone before the Person lock. It now reads `id, timezone` in that same statement.
- A scheduled presence confirmation passes the row to `loadPolicyFacts`. The function gains an optional `organization` input, textually identical to the PR #49 Batch 4.5P C3 change, so the two branches merge cleanly.
- `loadPolicyFacts` therefore no longer reads `organizations` inside the lock window.

**Why it is equivalent:**

- The organization is a singleton. Its `id` and `timezone` change only through a reviewed migration: the Phase 2 identity triggers refuse any other UPDATE, INSERT or DELETE. So the pre-lock read and the in-lock read can never differ.
- `timezone` is NOT NULL. With no row, both paths fall back to `America/Toronto` and a null organization id, as before.
- Every other use of the time zone in the capture already came from the pre-lock read, so after O1 the policy facts and the capture use one value.

**Unchanged:** historical schedule interpretation, transaction boundaries, the lock order, and the policy-change protections. Policy bindings and revisions are still read under the Person lock, exactly as before.

**Not changed (outside O1's scope):** `kioskEligibility` for timed actions also loads policy facts under the lock and reads the organization row there. The same reuse would apply, but O1 was authorized for the observed presence path only.

**Tests:**

- While a capture is waiting for the Person lock (after its pre-lock read), a second connection tries to change the time zone, change the id, and delete the row. All three are refused by the triggers. The capture then records its confirmation, and the row is unchanged.
- An assignment in a program with no binding of its own resolves its PRESENCE policy only through the organization-level binding, so it depends on the reused id. The confirmation records that policy's revision.

## 3. O2 — one statement for the occurrence's published state

**Change:**

- `presenceResponsibility` (kiosk capture only) now calls the new `forOccurrence`. That one statement reads:
  - the named occurrence's published revision row, with liveness and the published start and end;
  - its published RELEASED requests, as JSON ordered by id;
  - its published CONFIRMED coverage, with each substitute assignment's position, as JSON ordered by start, then id.
- Before, the same data took seven statements: the attribution-date lookup, the whole date's `forPerson` duty and coverage reads, the three `publishedProjection` reads, and the EXPLORING read.
- `projectDuty`, `assembleSegments` and `sortSegments` are extracted unchanged from `publishedProjection` and `forPerson`. Both paths call them, so the derivation logic is shared code, not a copy.
- Policy facts are loaded for this occurrence's own assignments, instead of every assignment of the date.

**Why it is equivalent.** Each preserved property maps to the code as follows:

| Preserved                                     | How                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published versus draft                        | The join is on `r.revision = o.published_revision`, with `o.published_live`. Intervals come from `published_start_at` and `published_end_at`, requests from `published_release_state`, coverage from `published_status`, as in `publishedProjection` and `forPerson`. |
| Holder and substitute eligibility             | The holder's row is used only when `o.person_id` is the Person. Coverage is used only where `substitute_person_id` is the Person, with the inner join to the substitute's assignment (`forPerson`'s rule). Liveness is applied by the shared `projectDuty`.           |
| Organization-managed slots                    | `slot_id` and label come from the published revision. The fields are unchanged and pass through the shared assembly.                                                                                                                                                  |
| Released and confirmed coverage               | The shared `projectDuty`: holder minus published RELEASED, and each published CONFIRMED coverage. EXPLORING never releases.                                                                                                                                           |
| Overnight duties and local dates              | The attribution date is the published revision's `local_date`, as the original date lookup used. Intervals are absolute instants.                                                                                                                                     |
| Protected Persons                             | Not consulted on this path, before or after. Safeguarding is enforced when the schedule is published (S35). A minor holder is in the differential test.                                                                                                               |
| Historical assignment and program attribution | Same `loadPolicyFacts` and `contextAt`. A responsibility reads only its own assignment's context, bindings and the organization's, so loading fewer assignments changes no result.                                                                                    |
| Authorization, exclusion and overlap rules    | Unchanged. The kiosk path already ran with `overlaps: false`. `coverSought` is informational and no presence consumer reads it.                                                                                                                                       |
| Lock order, idempotency, audit, rejections    | Unchanged. Same reads at the same point under the same locks, and the same `OCCURRENCE_NOT_ELIGIBLE` and `ALREADY_CONFIRMED` refusals.                                                                                                                                |

One occurrence never affects another occurrence's responsibility: grouping and anchoring are per occurrence, and projection and assembly are per duty. So reading one occurrence is exact.

**Tests:**

- **Differential sweep.** `support/presence-differential.ts` keeps the original `presenceResponsibility` verbatim as the reference. In one REPEATABLE READ snapshot, it compares the new path with the reference for every occurrence and these candidates: the holder, every substitute of any coverage row, and one unrelated Person. It compares with and without the reused organization row. It also compares `forOccurrence` with the date's `forPerson`, segment by segment.
- **Where the sweep runs:** at the end of the presence suite, the presence-race suite, and the new suite.
- **Targeted states** (new suite), each compared field by field:
  - a holder released mid-duty (two segments);
  - two substitutes on one duty;
  - an overnight duty;
  - unpublished release and coverage;
  - an unpublished re-time and an unpublished label;
  - a published coverage cancelled in draft;
  - a draft-only duty;
  - a published EXPLORING request;
  - a published cancellation;
  - a TIMED duty;
  - a minor holder;
  - an organization-level policy;
  - another Person's duty.
- **Races, both commit orders, deterministic:**
  - a substitute confirming while their coverage is published;
  - a holder confirming while a mid-duty release is published.

  The recorded fingerprint equals the reference derivation of the state the capture saw. The existing races R3–R5 and R17 still pass.

**Statement count under the lock:**

|               | Statements + COMMIT |
| ------------- | ------------------- |
| main          | 21 + 1              |
| after O1      | 20 + 1              |
| after O1 + O2 | 14 + 1              |

## 4. O3 — design only: consolidating the writes under the lock (not implemented)

**The six writes, in order:**

1. `attendance_events` — conditional INSERT … SELECT that refuses an instant not after the Person's latest evidence, giving a 409 retry.
2. `presence_confirmations` INSERT.
3. `attendance_recompute_requests` upsert, once per affected date; the capture day and the occurrence's date are usually the same.
4. `kiosk_interaction_tokens` UPDATE … RETURNING; no row gives `INTERACTION_EXPIRED`.
5. `attendance_request_keys` INSERT; the stored response is used for replay.
6. `audit_events` INSERT, through `AuditService.record`: zod validation, redaction, and the request context's correlation id, IP and user agent.

**Proposed design:**

- **Statement A:** the event insert, unchanged.
- **Statement B:** one statement with data-modifying CTEs for writes 2–6. It returns the confirmation id, the token's remaining actions, and the audit id.
- The application checks the result (token row missing gives `INTERACTION_EXPIRED`, as now) and throws to roll back.
- An outside-window confirmation keeps its exception statements after B.
- Result: 6 → 2 round trips, about 1.5–2 ms at p50 (4 × ~0.45 ms).

**Why not one statement:**

- `presence_confirmation_guard` (BEFORE ROW) reads the confirmation's event from `attendance_events`.
- Sibling CTEs share one snapshot and cannot see each other's rows, so writing the event and the confirmation in one statement would always fail the guard.
- `attendance_exception_guard` likewise reads the referenced confirmation.

**Required analysis before any implementation:**

- **Trigger ordering:**
  - every guard on writes 2–6 is BEFORE ROW;
  - none reads a row written by a sibling CTE (the confirmation guard reads the event from statement A, and the schedule);
  - foreign-key checks run at the end of the statement and see all rows;
  - the recompute guard allows at most one generation step per row per statement, and B touches each row once.

  This must be re-verified against every trigger at implementation time.

- **Unique constraints:**
  - `presence_confirmations_live_key` and `_event_key`;
  - `attendance_recompute_requests_pending_key` (ON CONFLICT, unchanged);
  - `attendance_request_keys_pkey` (serialized by the idempotency advisory lock);
  - `attendance_events_idempotency_key`.

  A violation in B aborts the whole statement, as an individual statement does now.

- **Idempotency retries:** unchanged. The advisory lock and stored-key lookup come first; the key is inserted in the same transaction and only on success.
- **Error-to-409 mapping:**
  - raw-statement errors surface as Prisma raw-query errors;
  - today the audit insert is a model `create`, so its error class would change;
  - every existing mapping (`isLockNotAvailable`, unique-violation handling, the generic 500/503) must be checked against the new error shapes, with tests per constraint.
- **Failure rollback:** a single interactive transaction, as now. Any error in A or B rolls back everything: no evidence, request, token use, stored response or audit row.
- **Audit durability:**
  - `AuditService` needs a method that returns the validated, redacted row values, so B inserts exactly what `record` would;
  - the audit row stays in the same transaction (durable only with the evidence);
  - a test must compare B's audit row with `record`'s, column by column.
- **Concurrent requests:** no new locks.
  - The token row is already locked FOR UPDATE by `validateInteraction`, and the Person row before it.
  - The recompute upsert takes the same row lock as now, after the same Person lock, so the lock order is unchanged.
- **Person-lock ordering:** unchanged (device FOR SHARE → Person FOR NO KEY UPDATE → token FOR UPDATE → writes).

**Risks:**

- a medium-sized refactor of a security- and audit-critical path;
- a second audit write path that must not drift from `AuditService`;
- the error mapping;
- each trigger's visibility assumptions.

**Tests required:**

- byte-for-byte comparison of written rows against the current path;
- each error path (expired token, duplicate key, ordering refusal, guard violation);
- rollback after each write;
- the existing race suites;
- mutation tests for each conditional.

Presented for separate authorization only if O1 and O2 do not meet the gates (see §6).

## 5. Reference environments (not available to this session)

The concrete R2 benchmark plan, including the test-database guard constraint that rules out running the canonical specs on Railway itself, is in [KIOSK-PERF-R2-PLAN.md](KIOSK-PERF-R2-PLAN.md) (Owner authorization B, plan only).

None was provisioned; provisioning and deployment are not authorized. All measurements in §6 come from this session's shared four-vCPU cloud container, which is **neither R1 nor R2**. They are diagnostic only and prove neither.

**Resources required:**

- **R1 (diagnostic):** one dedicated host, 8 dedicated non-burstable vCPU, 16 GB RAM, local NVMe or provisioned SSD (≥ 3,000 IOPS). PostgreSQL 17.11 and the API test runner on the same host. Node 24.22.1, the repository lockfile.
- **R2 (acceptance):** two dedicated services in one region over private networking, matching the approved production configuration:
  - API and test runner: 4 dedicated vCPU, 8 GB RAM;
  - PostgreSQL 17.11: 4 dedicated vCPU, 16 GB RAM, provisioned SSD, production settings (`fsync`, `synchronous_commit` on);
  - the API-to-database round-trip time is recorded.

**Procedure (both):**

- Pin the SHAs.
- Alternate `main` and this branch, 10 runs per spec per commit:
  - the presence spec gives the consumer and lock-hold gates;
  - the derivation spec gives full derivation and backlog recovery.
- Nothing else runs on the hosts.
- Record CPU calibration, steal time, stall pressure and vmstat for diagnosis only.
- Keep every run. Acceptance is 10/10 per run on R2.

**R2 risk:** each 0.3 ms of network round-trip time adds roughly 4–5 ms to the lock hold at 14 statements (it was 6–7 ms at 21).

## 6. Measurements and outcome

Full data: KIOSK-PERF-LOCAL-VERIFICATION.md. Everything is from the shared container (neither R1 nor R2), so it is diagnostic only.

**Lock hold (10 runs per variant).**

| Series           | Variant | Lock-hold passes | Median p95 |
| ---------------- | ------- | ---------------- | ---------- |
| §1 (vs main)     | main    | 6/10             | 13.1 ms    |
| §1 (vs main)     | O1+O2   | 8/10             | 10.4 ms    |
| §1b (controlled) | O2 only | 7/10             |            |
| §1b (controlled) | O1+O2   | 9/10             |            |

**Presence consumer:** main 5/10; the remediation variants 2–4/10.

- It moves with container load in step with main.
- The consumer path is unchanged; the paired difference is within noise.

**Derivation:** main 5/10, O1+O2 5/10, with no regression.

**Conclusion:** O1 + O2 reduce the lock hold, but the 10/10 per-run requirement is not met in this container for any gate, on main or on this branch. The O3 design (§4) is presented for separate authorization, as instructed. R2 acceptance remains unmeasured.

## 7. O1 recommendation (Owner decision 2)

O1 is kept, as the Owner decided. The controlled comparison (§1b) favours it slightly; the earlier uncontrolled 10/10 for O2 only was not repeated.

## 8. Publication-race test (Owner decision 1)

The two failures of the 400-Person publication race were test nondeterminism, not an application regression. The spec assumed an ordering it did not enforce.

The fix is test-only (`969fdcb`): a deterministic barrier for publication-first, and a separate capture-first test asserting the 409 evidence warning. Both pass in all 21 runs.

## 9. Residuals

| #     | Severity          | Residual                                                                                                                                                                                                                            |
| ----- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KP-R1 | Blocker for merge | Performance gates not 10/10 in this container: lock hold, presence consumer, derivation and backlog, on main too. R1 and R2 are unavailable; provisioning is not authorized (§5). O3 is the remaining authorized-for-design option. |
| KP-R2 | Low               | R2 network risk: each 0.3 ms of round-trip time adds about 4–5 ms of lock hold at 14 statements.                                                                                                                                    |
| KP-L1 | Low               | `kioskEligibility` (timed actions) still reads the organization row under the lock. The same O1 reuse would apply; it is outside the authorized scope.                                                                              |
| KP-L2 | Low               | Mutant K10 (wrong time zone passed with the reused row) survives. Killing it needs an assignment context change near local midnight, which the API cannot create in the suite. The value is identical by the singleton invariant.   |
| KP-L3 | Info              | The `loadPolicyFacts` `organization` comment differs from PR #49's C3 wording, so merging both gives a trivial comment conflict.                                                                                                    |
| KP-L4 | Info              | The organization guard can be bypassed only by a migration-level session setting or by disabling triggers. No application path does either.                                                                                         |
