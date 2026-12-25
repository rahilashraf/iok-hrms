# Performance timing policy: CI diagnostics and reference-environment acceptance

**Status:** CI maintenance, 2026-12-02. Owner-authorized scope: "Scheduling Performance CI Stabilization".

**Applies to:** the scheduling performance smoke, `apps/api/test/scheduling-performance.perf-spec.ts`, run as `pnpm test:perf:smoke` and as the CI step "Scheduling performance smoke (dedicated stage)".

**Does not apply to:** every other performance spec, including S31 acceptance, kiosk, presence and derivation. Those specs do not use the gate, so they behave exactly as before.

## 1. Why

On shared GitHub runners, the smoke's absolute timing thresholds measure the runner as much as the code. Two consecutive CI runs of the same code on PR #52 (2026-12-01) showed this:

- Integration tests took 20 min in one run and 26 min in the other.
- The materialization median was 329 ms in the slower run, against the 300 ms limit. It passes in local runs; the measurements are in the PR verification record.

A hard timing gate on shared runners therefore fails at random, which trains reviewers to ignore red CI. Turning the whole step off would hide real defects. This policy separates the two kinds of assertion instead.

## 2. Two kinds of assertion

**Functional, integrity and plan assertions: always enforced, in every mode.** These stay plain `expect` calls and fail the run:

- the seeded volumes, and the invariant view being empty (four places);
- every API status: `s.ok(…, 201/200)`. A `409`, `422` or `500` always fails;
- row and item counts, such as 200 board items, 600 coverages, the published item count equal to the pending count, and 1,500 dense-week duties;
- the published item breakdown: 600 `COVERAGE` and 600 `COVERAGE_REQUIREMENT`;
- the overlap index plan: no `Seq Scan on shift_occurrences`;
- the coverage fixture's preconditions and regression checks (§5).

**Absolute timing thresholds: 34, routed through `timing()`.** These are every p50, p95, single-measurement and `EXPLAIN ANALYZE` execution-time limit in the spec:

- The limits are passed in unchanged, including the canonical §16 materialization target: **p50 ≤ 300 ms** (p95 < 900 ms).
- The workload is unchanged.

Implementation: `apps/api/scripts/perf-timing-gate.ts`, with its unit spec `perf-timing-gate.spec.ts`.

## 3. Modes

| `PERF_TIMING_MODE`           | Where                                                                     | Timing threshold miss                        | Miss above 3 × limit                  | Functional assertion failure |
| ---------------------------- | ------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------- | ---------------------------- |
| unset or `enforce` (default) | local runs, the reference environment, every acceptance run               | **fails**, with the same assertion as before | **fails**                             | **fails**                    |
| `diagnostic`                 | only the CI step "Scheduling performance smoke", on shared GitHub runners | reported, does not fail                      | **fails** (gross-regression backstop) | **fails**                    |
| anything else                | —                                                                         | the run fails at start-up (fail closed)      | —                                     | —                            |

**Diagnostic misses are always visible:**

- A banner at the start and end of the log says "DIAGNOSTIC … Not valid for acceptance".
- A report lists every timing check, misses first, with the actual and limit values.
- Each miss produces a GitHub **warning annotation**, shown on the pull request's checks.
- A table of every timing that ran (34 when every test reaches its checks), with misses marked, is appended to the job's **step summary**.

**The 3 × backstop:**

- The smoke limits are already about 3 times the §16 targets. A measurement beyond 3 times its smoke limit is not runner noise: the largest documented smoke miss was about 1.5 times its limit (the program-month preview p95, 3,647 ms against 2,500 ms, in `docs/phase-3/BATCH-3.8-LOCAL-VERIFICATION.md`); the shared-runner miss on PR #52 was about 1.1 times (329 ms against 300 ms).
- Such a measurement therefore fails even in diagnostic mode, so a pathological plan or a gross regression cannot pass CI.
- The factor is a constant in code, not configuration. Changing it needs review.

## 4. Reference-environment acceptance

**Authoritative timing acceptance happens only in enforce mode, on a stable, documented reference environment.** The environment must have:

- dedicated, not shared, CPU and storage, with the hardware recorded;
- the documented PostgreSQL and Node versions;
- no competing load during the run.

**Each acceptance run records:**

- the commit;
- the environment description;
- the full timing report;
- every miss.

Rule for misses: a miss is reported, never discarded. Rerunning until the run passes is not acceptance.

**Status:**

- No such environment is provisioned yet. The candidate plan is the R2 reference-environment plan in Draft PR #50 (`docs/phase-4/KIOSK-PERF-R2-PLAN.md`), not provisioned and not on `main`.
- **Update, 2026-12-22:** the R2 paid plan is not authorized ($0 testing policy). The route is an existing computer, temporarily dedicated and qualified as in `docs/perf/REFERENCE-MACHINE.md`. The rules in this section are unchanged.
- Until it exists, timing acceptance for any change listed in §4.1 stays **open**. A green CI run, which is diagnostic, does not close it.
- **Update, 2026-12-25** (DECISIONS.md, "Proportionate, risk-based acceptance"): two levels.
  - **Initial-release acceptance:** enforce mode on the Owner's MacBook, with machine conditions recorded as in `docs/perf/REFERENCE-MACHINE.md` §0, and **three consecutive passing runs**. The rules in this section on recording every miss, and on rerunning, apply unchanged.
  - **Full-scale benchmark qualification:** the qualified reference environment and 10 of 10 runs, as before. Deferred and non-blocking for the initial release.
  - The MacBook did not qualify as a reference environment on 2026-12-25 (REFERENCE-MACHINE §0). Its 10 passing smoke runs are kept as preliminary evidence.

### 4.1 When reference-environment acceptance is mandatory

A reference run in enforce mode must pass before Owner acceptance of:

1. **Any change to scheduling performance paths.**
   - Code under `apps/api/src/scheduling/**`.
   - The publication, coverage, overlap, eligibility and expected-work services the smoke exercises.
   - Migrations that change scheduling tables, indexes, constraints or triggers.
   - Prisma or PostgreSQL version changes.
2. **Any change to the performance tests themselves.**
   - A change to a threshold or workload in the smoke or the S31 spec.
   - A change to the timing gate, its modes or its backstop factor.
3. **Every phase or batch performance acceptance gate.**
   - Examples are Phase 3 S31 and Phase 4.5.
   - This policy waives none of them. In particular, **Phase 4.5 acceptance is not waived**.
4. **A pull request that touches any path in item 1, when its CI run reports a diagnostic timing miss.** It is not accepted until a reference run passes for that commit.
5. **Production release.** A reference run of the commit being released.

**Initial release (2026-12-25).** For the initial operational release (up to 15 employees and 3 kiosks), a "reference run" in items 1, 4 and 5 means the initial-release method above: enforce mode, conditions recorded, three consecutive passing runs. Item 3's full-scale gates (the Phase 3 S31 run, P4-R4's full-scale part, AT68's S31-scale run) are deferred and non-blocking for that release. They stay required before the full-scale acceptance they belong to.

### 4.2 When it is not mandatory

**Changes that cannot affect the measured paths.** Examples are documentation, the web UI, and unrelated API modules.

- A diagnostic miss on such a pull request is recorded in its review as runner noise.
- It is not waived silently: the pull request must say it.
- A functional failure is never treated as noise.

## 5. Deterministic coverage fixture (BATCH-3.5-NOTES §10.2)

**Before.** "serves coverage at S31 volumes" gave its 20 supply substitutes the lowest-id position. Every assignment of a program has one position, and the covered program `p2` held position rank 0 only by chance. In about 1 run in 20 it did not: then every coverage carried `POSITION_DIFFERENT`, and the publication was correctly refused with `409 WARNINGS_UNACKNOWLEDGED`.

**Now.**

- The substitutes take the position of the duties they cover, read from those duties.
- **Precondition:** the covered duties share exactly one position, so a seed change fails by name.
- **Regressions:**
  - no coverage's substitute holds a position different from the covered duty's;
  - the coverage preview carries no warning other than `UNDELIVERABLE_RECIPIENTS`.
- The publication still asserts `201`. A `409` still fails and still prints its problem body.

**Unchanged:**

- Publication behaviour, and the scheduling application code (no change under `apps/api/src`).
- `POSITION_DIFFERENT` and its acknowledgement, covered by `apps/api/test/coverage.int-spec.ts`, "S13 tier 3". That test checks that an unacknowledged warning gets `409`, that acknowledging without a reason gets `400`, that the stale decision is not reused at publication, and that the snapshot is immutable.

## 6. Running

**Enforce, the default; local or reference:**

```bash
pnpm test:perf:smoke
```

**Diagnostic, as CI runs it:**

```bash
PERF_TIMING_MODE=diagnostic pnpm test:perf:smoke
```
