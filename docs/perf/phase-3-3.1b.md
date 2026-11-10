# Phase 3, Batch 3.1B — Timetable Performance and Concurrency

Local smoke, not a benchmark: `apps/api/test/timetable-performance.int-spec.ts` and
`apps/api/test/schedules-timetable-concurrency.int-spec.ts`, disposable PostgreSQL **17.11**
(local container), API in-process over HTTP, synthetic data only. "Full run" figures are from
the final 15-check run on `4dedc10`.

## Timetable (SA80)

| Operation                                                  | Rows written                     | Time (dedicated run / full run) |
| ---------------------------------------------------------- | -------------------------------- | ------------------------------- |
| Save 93 days × 6 series (558 cells, one holder each)       | 558 slots, 558 duties, revisions | 705–761 ms / 775 ms             |
| Resubmit the same 558 cells                                | **none** (idempotent)            | 62–68 ms / 77 ms                |
| Reassign every Dhuhr (93 cells changed, 465 unchanged)     | 93 cancellations + 93 successors | 161–199 ms / 175 ms             |
| Read the 93-day grid (558 slots with holders)              | —                                | 27–32 ms / 26 ms                |
| Save the 1,000-cell maximum (one holder each)              | 1,000 slots, 1,000 duties        | 1.06–1.22 s / 1.08 s            |
| Worst case: 1,000 JOINT cells × 10 holders (≈ 0.7 MB body) | 1,000 slots, **10,000 duties**   | 3.4 s / 3.7 s                   |

Writes are set-based (one statement per kind: slots, slot revisions, cancellations, retimes,
new duties, duty revisions); the deferred I9 check runs per changed row at commit. The save's
transaction limit is 60 s (Prisma's 5 s default is too short for the worst case; a timeout is
`409`, never `500`).

## Concurrency (R10 rules for I8/I9)

| Test                                                                                          | Result                                                                                     |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 6 identical saves of 15 cells in parallel                                                     | All `200`; the slots and duties are created exactly once (others report `UNCHANGED`)       |
| 5 rounds of two competing reassignments of one slot                                           | Both `200` (serialized); one live holder; a valid chain A → B → C (each succeeds the last) |
| I8: concurrent raw SQL inserts of one slot key (200 runs in the 15-check run)                 | Exactly one commits each time (`23P01`, or `40P01`)                                        |
| I9 SINGLE: concurrent raw SQL second holders, fresh holders per run (100 runs)                | Exactly one commits each time (`slot_holder_limit` at commit, or `40P01`)                  |
| I9 JOINT: concurrent holders of different assignments                                         | Both commit                                                                                |
| Mutation (scratch database): I8 constraint dropped; I9 trigger disabled; I9 exclusion dropped | Each race commits twice and the invariant view reports `I8`, `I9S`, `I9` respectively      |

The Batch 3.1A suites (T1–T6, T8, T10, S31 smoke) were rerun unchanged in the same 15-check
run; their figures are in the verification report. Within that run the 3.1A daily 26-week
materialization was p50 / p95 157 / 172 ms (3.1A report: 170 / 191 ms) and the dense program
week 77 / 86 ms: no regression from the slot columns, triggers or replaced functions.

## Invariant view: query-plan investigation (owner request, 2026-11-10)

The full-scan time of `schedule_invariant_violations` at S31 volumes (≈ 995,000 duties) rose
from ≈ 6.0 s (runs before R-M3) to 15.6 s in the 15-check run on `f4306e2`. To find out
whether this was the machine or the query, the S31 seed was rerun with a temporary,
uncommitted probe that times the view three times, times each branch, and captures
`EXPLAIN (ANALYZE, BUFFERS)`. The probe was run on the pre-R-M3 commit `4dedc10` (in a
separate worktree and database) and on the current code, one after the other on the same
machine.

| Code                                           | View (3 runs)        | I1 branch alone | I9P branch | Plan                                                                           |
| ---------------------------------------------- | -------------------- | --------------- | ---------- | ------------------------------------------------------------------------------ |
| `4dedc10` (before R-M3; no I9P)                | 5.82 / 5.75 / 5.68 s | 4.61 s          | —          | `Append` → `Gather` → **Parallel** Seq Scan on `shift_occurrences` (3 workers) |
| `f4306e2` (I9P calling `organization_today()`) | 15.5 / 15.4 / 15.9 s | —               | —          | `Append` → Nested Loop over a **serial** Seq Scan (995,200 rows): no `Gather`  |
| Current (I9P computes the date inline)         | 6.40 / 6.47 / 6.43 s | 5.15 s          | 28–32 ms   | `Append` → `Gather` → Parallel Seq Scan again                                  |

**Finding: a real query-plan regression caused by I9P, not environmental variance.** The I9P
row called `organization_today()`, a Phase 2 function declared `STABLE` but not `PARALLEL SAFE`
(`proparallel = u`). One parallel-unsafe function anywhere in a query makes PostgreSQL plan the
whole query serially, so the expensive 3.1A I1 overlap branch (≈ 4.6 s in parallel) lost its
parallel workers.

**Fix (migration `20261119120000_slot_protection_corrections`):** the I9P row computes the
organization's date inline, with the same expression as `organization_today()`. `now()` and
`person_age_protected` are parallel safe, so the semantics are unchanged. The Phase 2 function
itself is not altered. With the fix the view is 6.4 s against 5.8 s before R-M3; the remaining
≈ 0.6 s is within run-to-run variance plus the I9P branch's 30 ms. The integrity triggers
still call `organization_today()`: they run row by row in PL/pgSQL, where parallelism does not
apply. The view is an audit query, not on any request path.
