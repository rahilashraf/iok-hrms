# Phase 3, Batch 3.1B — Timetable Performance and Concurrency

Local smoke, not a benchmark: `apps/api/test/timetable-performance.int-spec.ts` and
`apps/api/test/schedules-timetable-concurrency.int-spec.ts`, disposable PostgreSQL **17.11**
(local container), API in-process over HTTP, synthetic data only. "Full run" figures are from
the final 15-check run on `00e1150`.

## Timetable (SA80)

| Operation                                                  | Rows written                     | Time (dedicated run / full run) |
| ---------------------------------------------------------- | -------------------------------- | ------------------------------- |
| Save 93 days × 6 series (558 cells, one holder each)       | 558 slots, 558 duties, revisions | 705–761 ms / 755 ms             |
| Resubmit the same 558 cells                                | **none** (idempotent)            | 62–68 ms / 67 ms                |
| Reassign every Dhuhr (93 cells changed, 465 unchanged)     | 93 cancellations + 93 successors | 161–199 ms / 169 ms             |
| Read the 93-day grid (558 slots with holders)              | —                                | 27–32 ms / 26 ms                |
| Save the 1,000-cell maximum (one holder each)              | 1,000 slots, 1,000 duties        | 1.06–1.22 s / 1.08 s            |
| Worst case: 1,000 JOINT cells × 10 holders (≈ 0.7 MB body) | 1,000 slots, **10,000 duties**   | 3.4 s / 3.4 s                   |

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
materialization was p50 / p95 161 / 190 ms (3.1A report: 170 / 191 ms) and the dense program
week 81 / 106 ms: no regression from the slot columns, triggers or replaced functions.
