# Initial-workforce performance acceptance (IP-1 to IP-5): specs, thresholds and spec-specific runbook notes

**Status:** test code and runbook only (B6p). Thresholds and load assumptions **approved by the Owner 2026-12-25**. **No gate has passed**; no reference session has been run yet.

**Two separate things (Owner direction 2026-12-25, proportionate, risk-based acceptance):**

- **Initial-release acceptance (blocking for the initial release):** IP-1, IP-2 and IP-3 each need **3 consecutive successful runs**; IP-4 needs **one 30-minute session**. Workload, every threshold and every functional assertion are unchanged, in enforce mode. Every run is recorded; a failure is reported and investigated, never retried until it disappears. Machine conditions are recorded per REFERENCE-MACHINE.md §0 (the recorded-conditions rule, added on `main` by `docs/proportionate-acceptance`) and meaningful anomalies investigated; neither CPU calibration nor fsync is a gate for initial-release acceptance.
- **Full-scale benchmark qualification (deferred, non-blocking):** the 10-of-10 reference-machine runs, the 120-minute IP-4 run (`IOK_PERF_SUSTAINED_MINUTES=120`) and the large-scale (S31-scale) specs stay in the repository as future scalability work, to be reconsidered with actual organizational growth. They are not run for the initial release and are not marked passed.

**What this covers:** the initial-workforce acceptance in `docs/phase-4/INITIAL-DEPLOYMENT-PLAN.md` §5.1 (on the `docs/initial-deployment-plan` branch), at the Owner-approved workload: **15 employees and 3 kiosks** across the 2 Programs, adults only. **TIMED attendance only:** these specs do not cover PRESENCE mode (out of the initial scope, plan §3); the existing full-scale presence specs are unchanged.

**Machine:** the Owner's Apple M3 MacBook, used under the recorded-conditions rule (REFERENCE-MACHINE.md §0): its conditions are recorded with every session and anomalies investigated. It **failed formal qualification** under the original REFERENCE-MACHINE policy on `cpuOutsideFivePercent` (5 of 33 CPU samples outside ±5%; median 766 ms, range 742–954 ms), with 10 of 10 scheduling-benchmark runs passing and fdatasync at 61–65 µs (`/tmp`) and 84–88 µs (PGDATA). That session is preliminary performance evidence, not a qualification, and it is not a blocker for initial-release acceptance.

**What it does not change:** the full-scale requirements (§5.2), the existing perf specs and their thresholds, PERF-TIMING-POLICY.md and REFERENCE-MACHINE.md. They are the deferred full-scale benchmark qualification, to be reconsidered before expansion.

**How to run the sessions:** the single session procedure is the MacBook runbook of PR #80, `docs/phase-4/MACBOOK-LOCAL-RUNBOOK.md` §2–§4.2, with its script `scripts/macbook-perf-session.sh` (§6 below). This document only explains what each spec measures and how to read its output.

## 1. The specs

| Gate | File (in `apps/api`)                                            | Workload                                                                                                                                                                                                                     |
| ---- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IP-1 | `test/initial-workforce/ip1-kiosk-burst.initial-perf-spec.ts`   | 3 shift-start and 3 shift-end bursts (15 Persons, 5 per kiosk); lock hold (30 captures); adversarial cases                                                                                                                   |
| IP-2 | `test/initial-workforce/ip2-recalculation.initial-perf-spec.ts` | Breaks become paid over 15 × 62 = 930 historical Person-days, as 2 committed recalculations (one per Program: 496 Person-days, and 434 plus the days that today's captures create), with kiosk captures running concurrently |
| IP-3 | `test/initial-workforce/ip3-backlog.initial-perf-spec.ts`       | A 465 Person-day backlog; one operating day (15 × 4 kiosk captures) and one scheduler tick; two fresh API instances racing for the leader lock                                                                               |
| IP-4 | `test/initial-workforce/ip4-sustained.initial-perf-spec.ts`     | `IOK_PERF_SUSTAINED_MINUTES` (default 30) at 3 × the expected peak, scheduler at 60 s, supervisor reads, one recalculation, one approval cycle                                                                               |
| —    | `test/support/initial-workforce.ts`                             | The shared synthetic world, thresholds, timing gate, batch-run helpers, the settlement-delay report and the fresh-derivation oracle                                                                                          |

**Seed (every spec):** a scratch database `iok_b6p_<gate>_<random>_test`, dropped afterwards. It holds the organization default policy, a TIMED policy per Program, 15 synthetic Persons (8 + 7) with attendance numbers and PINs, a published daily 09:00–17:00 schedule, 3 enrolled kiosks, 2 Program supervisors, and 62 days of history (3,720 manual events, derived by the real consumer in recorded job runs). Seeding takes several minutes; it is not measured.

**Not in CI.** The files end in `.initial-perf-spec.ts`. That suffix is matched by neither `*.int-spec.ts` (integration) nor `*.perf-spec.ts` (perf config, CI smoke), so they run only through their own config, `apps/api/vitest.perf-initial.config.ts`.

- `pnpm --filter @iok/api test:perf:initial`: all four, enforce mode (IP-4 for 30 minutes).
- `pnpm --filter @iok/api test:perf:initial:smoke`: all four, **diagnostic** mode, IP-4 for 3 minutes. A functional check only, never acceptance.
- **IP-4 run length.** Unset `IOK_PERF_SUSTAINED_MINUTES` means 30 minutes, the initial-release session. `120` runs the full-scale benchmark, labelled in the output as deferred and non-blocking. With `PERF_TIMING_MODE` unset or `enforce`, a value below 30 fails the spec at start-up, before seeding. Only diagnostic mode may run a shorter smoke, which reports the connection and heap figures but does not evaluate them. The final `INITIAL-IP4` line carries `durationMin`, `acceptanceLength` and `runKind`.

## 2. Thresholds

**Existing (not relaxed):** identify p50 ≤ 250 ms, p95 ≤ 600 ms; capture action p50 ≤ 150 ms, p95 ≤ 400 ms; capture Person-lock hold p95 ≤ 15 ms; burst ≤ 1.5 s; day read p95 ≤ 300 ms; one day derived within one job interval (15 min).

**New, approved by the Owner 2026-12-25** (`APPROVED_INITIAL_THRESHOLDS` in the support file; values unchanged from the proposal):

| Value                                        | Approved                                                                                                 | Source         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------- |
| Recalculation preview, p95                   | ≤ 10 s per recalculation of ≤ 500 Person-days                                                            | Plan §5.1 IP-2 |
| Recalculation commit, p95                    | ≤ 30 s, from the commit request to the last Person-day re-derived (batch runs back to back)              | Plan §5.1 IP-2 |
| Backlog of 465 Person-days                   | ≤ 60 s of processing (batch runs back to back)                                                           | Plan §5.1 IP-3 |
| Sustained drift                              | last-window p95 ≤ 1.2 × first-window p95                                                                 | Plan §5.1 IP-4 |
| "Flat" connections                           | last-window maximum ≤ first-window maximum + 2                                                           | B6p, approved  |
| "Flat" API heap                              | last-window median ≤ 1.5 × first-window median                                                           | B6p, approved  |
| Expected initial peak (IP-4 load = 3 × peak) | 15 kiosk interactions in 5 minutes; 3 × = one per kiosk every 20 s (3 kiosks × 15 interactions in 5 min) | B6p, approved  |

**Interpretations, approved by the Owner 2026-12-25:**

- **IP-1 burst:** both walls are recorded and **both** are gated at 1.5 s (§2.1).
- **IP-2 commit:** the 30 s applies to the commit plus the re-derivation of its Person-days (the stricter reading). The commit request alone is also reported.
- **IP-2 concurrent captures:** they come from the Persons of the **other** Program. A capture by a Person the recalculation covers, made between its preview and its commit, makes the commit stale. That is by design: `409 RECALCULATION_PREVIEW_STALE`, nothing written (covered by `attendance-recalculations.int-spec.ts`).
- **IP-4 supervisor reads** as assumed: each of the 2 supervisors reads the day list, a timesheet and one day detail every 30 s.
- **IP-4 lock waits:** sampled every 250 ms from `pg_locks` (`waitstart`): a lower bound, not a complete record (§4).
- **IP-4 duration** (Owner direction 2026-12-25): one 30-minute session for the initial release; the 120 minutes of plan §5.1 IP-4 become the deferred full-scale benchmark.

### 2.1 What each measurement is, and its sample size

- **IP-1 burst, two walls, both gated at 1.5 s, maximum of 6 bursts (no percentile):**
  - **captures only, the existing bound's meaning** (`attendance-capture-performance.perf-spec.ts`, the 10-kiosk burst test: identification, nonce and signature prepared before the timer; only the captures are timed). A kiosk holds one interaction at a time (`kiosk-identify.service.ts`: a new identification ends the previous one on the device), so a kiosk's 5 identifications cannot be prepared ahead. The captures-only wall is therefore the critical path of the captures: the largest per-kiosk sum of capture latencies in the burst;
  - **full interaction, including each identification and nonce**: the approved stricter reading of "the whole 15-capture burst".
- **IP-1 lock hold:** n = 30 (15 Persons × 2 days); the p95 is the 29th of 30 sorted values (`pct`: index ⌊30 × 0.95⌋ = 28), so one slow capture can decide it.
- **IP-2 preview and commit:** n = 2 (one recalculation per Program), so each **p95 is the maximum** of the two.
- **IP-4 "heap"** is `process.memoryUsage().heapUsed` of the **vitest worker**. The API runs in-process (`startApp`), so this is the API heap plus the test harness (kiosk clients, recorded samples), not a separate API process. `rss` is reported only.
- **IP-4 connections** are `pg_stat_activity` rows of the scratch database. The API's Prisma pool uses the node-postgres default cap (10; `PrismaService` sets no `max`), plus the job leader's own connection and the spec's two sampler connections. The "+ 2" check therefore mainly catches connections opened outside the pool (for example a leaked leader or raw client); growth inside the pool is capped at 10 by construction.
- **The 500 Person-day limit depends on Program A going first.** Program A's 8 Persons have exactly 8 × 62 = 496 historical Person-days. A recalculation's candidates also include today's day of every Person who has captured today (`policyRederivationCandidates`: days from `effectiveFrom − 2`, timed sessions and pending requests). So 496 fits under `ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS = 500` only while at most 4 of Program A's Persons have a day today. IP-2 therefore recalculates Program A first, while only Program B captures. In production, on a working day with every Person present, a Program of 8 can reach back about 59 days (8 × (59 + 3) = 496 ≤ 500, counting the 2 days before `effectiveFrom` and today). A single organization-level TIMED policy over all 15 Persons would reach about 500 / 15 ≈ 33 Person-day dates per recalculation.

## 3. Processing performance versus production settlement delay

The Owner asked (2026-12-25) for these to be documented separately. They are different quantities.

### 3.1 Processing performance: what IP-2 and IP-3 gate

IP-2 and IP-3 run the real consumer's batches **back to back**, each one exactly as a scheduler tick runs it (`AttendanceJobsService.runJob('PHYSICAL_RECOMPUTE', …)`, recorded in `attendance_job_runs`; `recomputeBatch` in the support file), at the **default batch size**, which the specs check. They gate the processing time:

- IP-2: commit request to the last requested Person-day re-derived, p95 ≤ 30 s;
- IP-3: the 465 Person-day backlog derived, ≤ 60 s.

Neither includes any wait for a scheduler tick.

**Information beside the gates (not an assertion):** IP-2 (per Program, commit to re-derived) and IP-3 (the backlog) also print their result in Person-days per second beside the existing full-scale figure of ≥ 50 Person-days/s (`attendance-derivation-performance.perf-spec.ts`; REFERENCE-MACHINE.md §3), with `"gated": false` and `atOrAboveExistingFigure`. The gates remain the approved time limits. In the two local diagnostic runs (non-reference, a shared and at times heavily loaded machine):

- IP-3 processed 465 Person-days in 10.6–11.2 s (41–44/s);
- IP-2's commit to re-derived ran at about 16–18/s in the first run (27.0 s at most) and 37–38/s in the second (12.9 s at most). These figures include the commit request and the concurrent kiosk load.

All of these are below the full-scale figure while inside the approved limits. They are shown so the Owner can compare.

### 3.2 Production settlement delay: reported, not gated

The settlement delay is the wall time, in production, until recalculated or backlogged Person-days are derived again and can be approved. It is driven by the scheduler, not by processing speed:

- **One batch per tick.** Each tick runs every job once, in order; the physical recompute consumer runs **one** batch (`attendance-jobs.service.ts` `runAll`, line 120). A batch is one claim of at most `ATTENDANCE_JOBS_BATCH_SIZE` requests (`physical-recompute.job.ts` `run`, line 52, and `claim`, `LIMIT ${limit}` at line 81).
- **Defaults.** `ATTENDANCE_JOBS_INTERVAL_MS` defaults to 900 000 (15 minutes) and `ATTENDANCE_JOBS_BATCH_SIZE` to 100 (`env.schema.ts` lines 220–221).
- **Ticks do not overlap.** The next tick is armed one interval after the previous tick **ends** (`schedule`, `void this.tick().finally(() => this.schedule())`, line 235).
- **Approvals wait meanwhile.** Until a Person-day's window is processed, an approval of any Person-day within ±2 days of an unprocessed request is refused with `ATTENDANCE_RECOMPUTE_PENDING` (`attendance_approval_recompute_pending`, migration `20261213120000_attendance_approvals` line 197, enforced by the approval guard at line 280; `attendance-approvals.service.ts` lines 307 and 357).

So a backlog that needs _k_ batch runs settles between (_k_ − 1) and _k_ intervals after its requests were written (the first tick comes 0 to 1 interval later), plus the processing time. One processed window also acknowledges its neighbours' requests (`processOne`: the requests of `date − 1 .. date + 1`), so _k_ is usually below ⌈Person-days / 100⌉. For the 465 Person-day backlog and for a 496 Person-day recalculation, about 3 to 4 batch runs are expected, that is **about 30 to 60 minutes** at the default interval. The local diagnostic runs of 2026-12-25 measured these batch counts (counts, not timings; non-reference runs):

- IP-3: 3 batch runs for 465 Person-days, in both runs (211 consumer items in the first);
- IP-2, first run: 3 batch runs each for Program A (496 Person-days) and Program B (441), so 30–45 minutes;
- IP-2, second run: 4 batch runs for Program A, so 45–60 minutes, and 3 for Program B. Requests from the concurrent kiosk load share the batches.

**Reported by the specs, explicitly not gated:** IP-2 (per Program) and IP-3 print `schedulerSettlement`: the batch runs that claimed work, the interval, and `earliestMin` = ((_k_ − 1) × 15 min + processing) and `latestMin` = (_k_ × 15 min + processing), with `"gated": false`. No threshold has been set for the settlement delay: an **Owner decision** (§7).

## 4. IP-4 lock waits: two reported series; the gate is unchanged

**The gate (unchanged):** the longest sampled ungranted lock of the whole run must be ≤ 15 ms (the capture Person-lock-hold threshold), from every ungranted lock of the scratch database, sampled every 250 ms. That is the plan's "0 lock waits above the lock-hold threshold", as a sampled lower bound.

**Reported separately (Owner decision 2026-12-25):** each sampled wait is recorded with its lock type and mode, its object (relation, tuple, transaction id, or advisory class and key), the waiting statement, the advisory classes the waiter already holds, and its blockers' statements and advisory classes. A wait seen by several samples counts once, at its longest observed duration. Two series are printed, each with count, maximum, p95, the number above 15 ms, a breakdown by blocker, the lock objects involved and the 10 longest waits:

- **(a) attendance-capture path:** the waiting backend is a kiosk identification or capture transaction. It waits for, or already holds, a kiosk advisory class (7411 capture idempotency, taken first by every capture, `attendance-capture.service.ts` line 213; 7402 identification; 7403 and 7405 kiosk security), or it is waiting on a kiosk table (the device row `FOR SHARE` that identification takes before 7402).
- **(b) scheduler, recalculation, approvals and other:** everything else (the consumer, detection jobs, the recalculation commit, approvals, reads).

### 4.1 Waits that occur by design and would trip the strict gate

These follow from the approved locking design, with no defect. Each can exceed 15 ms under the IP-4 workload:

1. **Policy fence, series (b).** The recalculation commit takes the policy fence class 7430 **exclusive** (`attendance-recalculation.service.ts` line 236, `takePolicyFence`, `schedule-evidence.ts` line 548) and holds it until its transaction commits: ~440 request upserts, the recalculation days and the audit (transaction timeout 60 s, `COMMIT_TX`). Each consumer transaction takes the fence **shared** first (`physical-recompute.job.ts` line 91). A scheduler tick during the commit waits for the rest of the commit (typically seconds). Conversely, the commit waits for the consumer transaction holding the shared fence (one window derivation). The fence is designed this way (comment at `schedule-evidence.ts` lines 487–495).
2. **Approval batch, series (a) and (b).** The approval cycle approves Program A's week (56 items over 8 Persons) in one transaction that locks **all 8 Persons `FOR NO KEY UPDATE`** up front and keeps them until commit (`attendance-approvals.service.ts` lines 224–226, the approved lock order). Program A keeps capturing during IP-4. A capture of any of those 8 Persons waits at its own Person lock (`attendance-capture.service.ts` line 289) for the rest of the batch: a **capture-path** wait. A consumer transaction for those Persons waits too (series b).
3. **Consumer re-derivation, series (a).** The consumer holds the Person lock (`physical-recompute.job.ts` line 92) through the whole window derivation and acknowledgement (`deriveAndStore`, lines 109–132). A capture of the same Person waits for it: a **capture-path** wait. This happens on ordinary ticks (today's windows), and above all after the recalculation, while the scheduler re-derives ~440 Program B windows and Program B is capturing again.
4. **Pending-request rows, series (b).** The commit's request upserts (`upsertRequests`, `ON CONFLICT … DO UPDATE`) wait on the row locks that a consumer holds `FOR UPDATE` on a Person's pending requests (`physical-recompute.job.ts` lines 95–100): a transaction-id wait. IP-4 now makes this unlikely by waiting for Program B's requests to drain before the preview (§5).

5. **Consumer behind a capture, series (b), blocked by a kiosk capture.** A capture holds its Person `FOR NO KEY UPDATE` (`attendance-capture.service.ts` line 289) until it commits, including its recompute request (`requestRecompute`, `recompute-requests.ts` line 28). A consumer transaction for the same Person waits for it at its own Person lock (`physical-recompute.job.ts` line 92). This wait is the capture's lock hold seen from the other side. **Observed** in the local 30-minute diagnostic run of 2026-12-25 (non-reference; a loaded shared machine): the only sampled wait of the run, 28.1 ms. It was a `transactionid` ShareLock. The waiter held the policy fence 7430 (the consumer); the blocker held 7411 and was executing `INSERT INTO attendance_recompute_requests …` (the capture). The same machine measured IP-1's capture lock hold p95 at 26 ms. In enforce mode, that run would fail the unchanged gate.

Not waits: the commit's `FOR KEY SHARE` on Persons (`schedule-evidence.ts` line 590) does not conflict with `FOR NO KEY UPDATE`; the job leader and the recalculation "busy" lock use try-locks and never wait.

So restricting the gate to series (a) would still not remove items 2 and 3. Their cost already appears in the capture action latency, which is gated (p95 ≤ 400 ms).

### 4.2 Proposals for the Owner (not implemented)

The gate stays as it is until the Owner decides. Options:

- **A (current):** every sampled wait ≤ 15 ms. Strictest. Items 1–3 can fail it without any defect.
- **B:** gate series (a) at 15 ms and report series (b). Items 1 and 5 no longer fail the run; items 2 and 3 still can.
- **C (recommended for review):**
  - gate at 15 ms every wait whose **blocker is a kiosk capture or identification**, whichever series the waiter is in. Such a wait is the capture's own lock hold seen by the waiter (item 5), which is what the 15 ms lock-hold threshold bounds (`attendance-capture-performance.perf-spec.ts`). Note that the threshold is a p95 there and a maximum here. The output's `byBlocker` field already separates these waits;
  - report the capture-path waits behind the scheduler or approvals. They stay bounded by the gated capture action p95 ≤ 400 ms;
  - give series (b) its own bound, for example no wait reaching a transaction timeout. The value is for the Owner.

## 5. IP-4: recalculation, drift and other notes

- **Recalculation without a stale preview.** After pausing Program B's kiosk use, the spec waits until Program B's in-flight interactions have finished and the scheduler has processed every pending recompute request of Program B. It then previews and commits. A request processed between the preview and the commit would change the candidates' fingerprint and make the commit stale. The stale-preview retry (up to 3 attempts) is kept as a fallback only. `recalculation stale-preview retries` and the wait time are reported.
- **Drift rule (unchanged):** last-window p95 ≤ 1.2 × first-window p95, for identify, capture and day read. Two fragilities, for the Owner (no behaviour change):
  - **Warm-up:** the first window starts after only one warm-up interaction per kiosk and one read per supervisor. Cold caches, JIT compilation and the first connections of the pool inflate the first window's p95. That makes the rule more lenient, not stricter, and hides real drift. A warm-up exclusion (for example measuring from minute 5) is an option;
  - **Small absolute values:** at p95 values of a few tens of milliseconds, 20% is a few milliseconds, within ordinary scheduling noise on a laptop. An absolute floor (for example limit = max(1.2 × first, first + _x_ ms)) is an option.
- **Windows in the 30-minute session: the first and last quarter (7.5 min).** The windows are min(15 min, duration / 4), formula unchanged: 7.5 minutes in the 30-minute session, not the plan's 15. The drift (1.2 ×), heap (1.5 ×) and connection (+ 2) rules are unchanged, and the 30-minute session is an acceptance-length run, so the connection and heap checks are evaluated, not skipped. The first window ends before the recalculation (at 40%, minute 12). The last window starts after the approval cycle (60%) and the scheduler's re-derivation. 15-minute windows would be the two halves of the run, each holding one of those events. **Owner decision** (§8): keep 7.5 minutes, or use 15.
- **Run count:** initial-release acceptance is 3 consecutive runs for IP-1 to IP-3 and one 30-minute IP-4 session (Owner direction 2026-12-25). This deliberately replaces plan §5.1 IP-5 (10 of 10; 2 IP-4 runs) and REFERENCE-MACHINE.md's 10-of-10 rule **for the initial release only**. Those stay as the deferred full-scale benchmark qualification.

## 6. Running the sessions (PR #80 runbook)

The single session procedure is `docs/phase-4/MACBOOK-LOCAL-RUNBOOK.md` §2–§4.2 (PR #80, branch `docs/macbook-local-runbook`), with its script `scripts/macbook-perf-session.sh`. The script is copied to `~/iok-perf/perf-session.sh` as in that runbook's §2.3. For the initial release, the runner is invoked as follows:

| Gate | `GATE`              | `SPEC`                                                          | `RUNS` |
| ---- | ------------------- | --------------------------------------------------------------- | ------ |
| IP-1 | `ip1-kiosk-burst`   | `test/initial-workforce/ip1-kiosk-burst.initial-perf-spec.ts`   | 3      |
| IP-2 | `ip2-recalculation` | `test/initial-workforce/ip2-recalculation.initial-perf-spec.ts` | 3      |
| IP-3 | `ip3-backlog`       | `test/initial-workforce/ip3-backlog.initial-perf-spec.ts`       | 3      |
| IP-4 | `ip4-sustained`     | `test/initial-workforce/ip4-sustained.initial-perf-spec.ts`     | 1      |

- `CONFIG` is `vitest.perf-initial.config.ts` for all four. `GATE` is the spec's file name without `.initial-perf-spec.ts`.
- Leave `IOK_PERF_SUSTAINED_MINUTES` unset, or set it to 30.
- Leave `PERF_TIMING_MODE` unset (enforce).
- Results go to `~/iok-perf/results/<gate>-<UTC time>/`, outside the repository: the machine conditions, every run log and the exit statuses.

The IP-4 spec also refuses a short enforce-mode run itself (§1).

**Spec-specific notes:**

- Each log contains one `INITIAL-IPn {…}` line with every measurement, then the timing report (`ok` or `MISS` per threshold). It starts and ends with `perf timing mode: enforce`.
- IP-2 and IP-3 fail if the scheduler settings are not the defaults (batch 100, interval 15 min). Do not set `ATTENDANCE_JOBS_BATCH_SIZE` or `ATTENDANCE_JOBS_INTERVAL_MS` in the session's environment.
- The specs create and drop their own `iok_b6p_*_test` scratch databases next to the runbook's `DATABASE_URL`. An interrupted run may leave one behind, which disappears with the disposable container.
- They use only Node (`process.memoryUsage`) and PostgreSQL (`pg_stat_activity`, `pg_locks`), with nothing Linux-specific.
- Seeding takes a few minutes per run (about 2.5 minutes in the local diagnostic runs of 2026-12-25). One IP-4 session therefore takes about 30 minutes plus seeding and settling: 33.8 minutes in total in the local diagnostic run of 2026-12-25.
- An optional functional check before a session (diagnostic mode, never acceptance): `pnpm --filter @iok/api test:perf:initial:smoke`.

## 7. Pass, fail and recording (initial-release acceptance)

**A gate passes initial-release acceptance only if all of these hold:**

- IP-1, IP-2 and IP-3: **3 consecutive runs**, each with exit status 0 and a log showing every test passing;
- IP-4: **one 30-minute session**, with exit status 0 and a passing log;
- enforce mode throughout, the thresholds of §2 unchanged;
- the machine conditions are recorded per REFERENCE-MACHINE.md §0 (power, other load, Docker allocation, storage), and any meaningful anomaly is investigated and reported. CPU calibration is recorded only. fdatasync is recorded, and investigated if above 1 ms. Neither is a gate for initial-release acceptance;
- a non-qualifying machine under the original REFERENCE-MACHINE policy is not a blocker for initial-release acceptance (see Machine, above).

**Everything else is a failure.** That includes any non-zero exit status, a missing run or log, a functional failure (an exactly-once, oracle, approval, job or invariant check), or a timing miss in enforce mode.

**A failed run in a series:** every run is recorded, failed or not. A failure is investigated and explained before acceptance; the Owner decides on the explained evidence. Rerunning until a run passes is not acceptance.

**Record:** the results directories, as in the PR #80 runbook §4.2, with every log including failed runs, in a dated verification document in a pull request. Label it **local verification on the Owner's MacBook**, never CI. Passing authorizes nothing beyond the initial limits (plan §3). Acceptance is the Owner's decision.

**Full-scale benchmark qualification (deferred, non-blocking):** the 10-of-10 runs under REFERENCE-MACHINE.md, with its ±5% CPU calibration and fsync rules, the 120-minute IP-4 run and the S31-scale specs. They are kept for future scalability work and are not run or marked passed for the initial release.

## 8. Owner decisions still open

1. **Settlement delay** (§3.2): no threshold exists for the time until recalculated or backlogged days are approvable (about 30–60 minutes at the defaults: 3–4 batch runs observed). Options: accept as reported only; set a bound; or change the scheduler interval or batch size (a production configuration change).
2. **IP-4 lock-wait gate scope** (§4.2): keep A, or choose B or C. Today's gate can fail on by-design waits.
3. **IP-4 drift** (§5): a warm-up exclusion and/or an absolute floor, or keep the rule as approved.
4. **IP-4 windows in the 30-minute session** (§5): keep 7.5 minutes (the unchanged formula), or use 15.
