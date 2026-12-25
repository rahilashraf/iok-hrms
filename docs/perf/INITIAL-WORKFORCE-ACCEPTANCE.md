# Initial-workforce performance acceptance: operator runbook (IP-1 to IP-5)

**Status:** test code and runbook only (B6p, 2026-12-25). No threshold has been met on a reference machine yet. The macOS steps below are **unverified** until the Owner runs them.

**What this covers:** the initial-workforce acceptance in `docs/phase-4/INITIAL-DEPLOYMENT-PLAN.md` §5.1, at the Owner-approved workload: **15 employees and 3 kiosks** across the 2 Programs, adults only, TIMED attendance only.

**What it does not change:** the full-scale requirements (§5.2), the existing perf specs and their thresholds, PERF-TIMING-POLICY.md and REFERENCE-MACHINE.md. They stay required before expansion.

**Machine:** the Owner's Apple M3 MacBook (macOS, Apple Silicon, arm64), qualified as in REFERENCE-MACHINE.md §2 and §3 with the macOS adaptations in §3 below. Cost: $0 (existing machine, free tools, synthetic data only).

## 1. The specs

| Gate | File (in `apps/api`)                                            | Workload                                                                                                                                                                                                                     |
| ---- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IP-1 | `test/initial-workforce/ip1-kiosk-burst.initial-perf-spec.ts`   | 3 shift-start and 3 shift-end bursts (15 Persons, 5 per kiosk); lock hold (30 captures); adversarial cases                                                                                                                   |
| IP-2 | `test/initial-workforce/ip2-recalculation.initial-perf-spec.ts` | Breaks become paid over 15 × 62 = 930 historical Person-days, as 2 committed recalculations (one per Program: 496 Person-days, and 434 plus the days that today's captures create), with kiosk captures running concurrently |
| IP-3 | `test/initial-workforce/ip3-backlog.initial-perf-spec.ts`       | A 465 Person-day backlog; one operating day (15 × 4 kiosk captures) and one scheduler tick; two API instances for the leader lock                                                                                            |
| IP-4 | `test/initial-workforce/ip4-sustained.initial-perf-spec.ts`     | `IOK_PERF_SUSTAINED_MINUTES` (default 120) at 3 × the expected peak, scheduler at 60 s, supervisor reads, one recalculation, one approval cycle                                                                              |
| —    | `test/support/initial-workforce.ts`                             | The shared synthetic world, thresholds, timing gate and the fresh-derivation oracle                                                                                                                                          |

**Seed (every spec):** a scratch database `iok_b6p_<gate>_<random>_test`, dropped afterwards. It holds the organization default policy, a TIMED policy per Program, 15 synthetic Persons (8 + 7) with attendance numbers and PINs, a published daily 09:00–17:00 schedule, 3 enrolled kiosks, 2 Program supervisors, and 62 days of history (3,720 manual events, derived by the real consumer). Seeding takes several minutes; it is not measured.

**Not in CI.** The files end in `.initial-perf-spec.ts`. That suffix is matched by neither `*.int-spec.ts` (integration) nor `*.perf-spec.ts` (perf config, CI smoke), so they run only through their own config, `apps/api/vitest.perf-initial.config.ts`:

- `pnpm --filter @iok/api test:perf:initial`: all four, enforce mode (IP-4 for 2 hours);
- `pnpm --filter @iok/api test:perf:initial:smoke`: all four, diagnostic mode, IP-4 for 3 minutes. A functional check only, never acceptance. A run shorter than 2 hours reports the connection and heap figures but does not evaluate them.

## 2. Thresholds

**Existing (not relaxed):** identify p50 ≤ 250 ms, p95 ≤ 600 ms; capture action p50 ≤ 150 ms, p95 ≤ 400 ms; capture Person-lock hold p95 ≤ 15 ms; burst ≤ 1.5 s; day read p95 ≤ 300 ms; one day derived within one job interval (15 min).

**Proposed, Owner decision PENDING** (named `PROPOSED_THRESHOLDS_OWNER_PENDING` in the support file):

| Value                                        | Proposed                                                                   | Source                    |
| -------------------------------------------- | -------------------------------------------------------------------------- | ------------------------- |
| Recalculation preview, p95                   | ≤ 10 s per recalculation of ≤ 500 Person-days                              | Plan §5.1 IP-2            |
| Recalculation commit, p95                    | ≤ 30 s, measured from the commit request to the last Person-day re-derived | Plan §5.1 IP-2 (see note) |
| Backlog of 465 Person-days                   | ≤ 60 s of processing                                                       | Plan §5.1 IP-3            |
| Sustained drift                              | last-window p95 ≤ 1.2 × first-window p95                                   | Plan §5.1 IP-4            |
| "Flat" connections                           | last-window maximum ≤ first-window maximum + 2                             | B6p proposal              |
| "Flat" API heap                              | last-window median ≤ 1.5 × first-window median                             | B6p proposal              |
| Expected initial peak (IP-4 load = 3 × peak) | 15 kiosk interactions in 5 minutes; 3 × = one per kiosk every 20 s         | B6p assumption            |

**Interpretations the reviewer should confirm (PENDING):**

- **IP-1 burst:** the 1.5 s wall clock includes each identification and nonce. A kiosk holds one interaction at a time, so identifications cannot be prepared ahead as in the 10-kiosk spec. This is the stricter reading.
- **IP-2 commit:** the 30 s applies to the commit plus the re-derivation of its Person-days. The commit request alone is also reported.
- **IP-2 concurrent captures:** they come from the Persons of the **other** Program. A capture by a Person the recalculation covers, made between its preview and its commit, makes the commit stale. That is by design: `409 RECALCULATION_PREVIEW_STALE`, nothing written (covered by `attendance-recalculations.int-spec.ts`).
- **IP-4 lock waits:** "0 lock waits above the lock-hold threshold" is checked by sampling ungranted locks every 250 ms (`pg_locks.waitstart`). It is a lower bound, not a complete record.

## 3. Machine preparation (macOS, Apple M3; unverified)

1. **Record the environment** (REFERENCE-MACHINE §2), in Terminal:

   ```bash
   sysctl -n machdep.cpu.brand_string hw.ncpu hw.perflevel0.logicalcpu hw.perflevel1.logicalcpu hw.memsize
   sw_vers; uname -m; docker version --format '{{.Server.Version}} {{.Server.Arch}}'
   system_profiler SPStorageDataType | grep -E 'Medium Type|Protocol'
   pmset -g | grep -E 'lowpowermode|sleep'
   ```

   Also record Docker Desktop → Settings → Resources (CPUs and memory).

2. **Power and load.**
   - Connect the power adapter. Turn Low Power Mode off (System Settings → Battery); `pmset -g` must show `lowpowermode 0`.
   - Quit every other app, including browsers, IDEs, cloud sync, Spotlight-heavy work and Time Machine (pause it).
   - Keep the lid open, or use clamshell mode with an external display.
   - Keep the Mac awake for the session with the built-in `caffeinate` (§4).

3. **Free toolchain ($0).**
   - Docker Desktop for Mac (free for personal and small-organization use; check the licence applies to IOK), or another free engine such as Colima.
   - Give the VM at least 4 CPUs and 6 GB memory.
   - Node 24 (`.nvmrc`, for example via `nvm install`) and pnpm 10 (`corepack enable`), installed natively.

4. **Database.** The official `postgres:17-alpine` image is multi-architecture and runs natively on arm64:

   ```bash
   docker run -d --name iok-perf-pg -e POSTGRES_USER=iok -e POSTGRES_PASSWORD=perf_local_only \
     -p 127.0.0.1:5439:5432 postgres:17-alpine
   docker exec iok-perf-pg uname -m   # expect aarch64
   ```

   The password is a local, throwaway value. Never reuse a real one.

5. **Build**, from the repository root, at the commit under assessment (REFERENCE-MACHINE §3 step 3, unchanged):

   ```bash
   git checkout <commit>
   pnpm install --frozen-lockfile
   pnpm prepare:codegen
   export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test
   docker exec iok-perf-pg createdb -U iok iok_hrms_perf_test
   pnpm db:deploy:test
   ```

### 3.1 What in the existing tooling assumes Linux, and how this runbook handles it

| Item                                                                                               | Linux assumption                                                         | Handling on macOS                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REFERENCE-MACHINE §2 hardware commands (`lscpu`, `free -g`, `lsblk`)                               | Linux utilities                                                          | §3 step 1 uses `sysctl`, `system_profiler` and `pmset` (REFERENCE-MACHINE already lists the macOS `sysctl` form)                                                                                                                                                                |
| The step 4 and 5 helpers (`${PIPESTATUS[0]}`, `set -o pipefail`, `seq`, `date -u +%FT%TZ`, `awk`)  | bash                                                                     | macOS's default shell is **zsh**, where `PIPESTATUS` does not exist (zsh has `pipestatus`). Run every session command in **bash**: start `/bin/bash` first. macOS bash 3.2 supports all of these; BSD `date` accepts `%F` and `%T`                                              |
| `pg_test_fsync` (storage calibration)                                                              | Runs inside the database container                                       | Unchanged. On Docker Desktop it measures the Linux VM's virtual disk, not the Mac's SSD directly; record it as such. The ≤ 1 ms rule applies as written                                                                                                                         |
| CPU frequency stability                                                                            | None of the tooling reads `/proc`, cpufreq or cgroups, or uses `taskset` | macOS cannot pin a process to a core, and Apple Silicon mixes performance and efficiency cores. The REFERENCE-MACHINE ±5% calibration rule is the control: a session where the scheduler moves the work to efficiency cores shows up as calibration spread and does not qualify |
| `scripts/attendance-migration-timing-rehearsal.sh` (`nproc`), backup self-test (`sed -i` GNU form) | GNU tools                                                                | Not part of this acceptance; not run here                                                                                                                                                                                                                                       |
| The new specs                                                                                      | None                                                                     | They use only Node (`process.memoryUsage`) and PostgreSQL (`pg_stat_activity`, `pg_locks`)                                                                                                                                                                                      |

## 4. Session commands (enforce mode)

Run in **bash** from the repository root, in a shell that keeps the Mac awake: start it with `caffeinate -dimsu /bin/bash`. Define REFERENCE-MACHINE §3 step 4's helpers (`OUT`, `cpu_ms`, `calibrate_cpu`, `calibrate_fsync`) and its `gate_verdict` function. Then add this runner for the initial-workforce config:

```bash
set -o pipefail
export OUT="$PWD/perf-results"; mkdir -p "$OUT"
# ... REFERENCE-MACHINE §3 step 4 helpers and gate_verdict here ...
run_initial() { # $1 short name, $2 spec file (relative to apps/api), $3 number of runs
  calibrate_fsync "$1" start
  for i in $(seq 1 "$3"); do
    calibrate_cpu "$1" "before-run-$i"
    (cd apps/api && pnpm exec vitest run --config vitest.perf-initial.config.ts "$2") 2>&1 | tee "$OUT/$1-$i.log"
    status=${PIPESTATUS[0]}
    echo "$(date -u +%FT%TZ),$1,$i,$status" >> "$OUT/exit-status.csv"
  done
  calibrate_cpu "$1" "after-run-$3"
  calibrate_fsync "$1" end
}
```

**Session A: IP-1 to IP-3, 10 consecutive runs each.** About 2–3 hours; most of it is seeding.

```bash
run_initial ip1 test/initial-workforce/ip1-kiosk-burst.initial-perf-spec.ts 10
run_initial ip2 test/initial-workforce/ip2-recalculation.initial-perf-spec.ts 10
run_initial ip3 test/initial-workforce/ip3-backlog.initial-perf-spec.ts 10
for g in ip1 ip2 ip3; do gate_verdict "$g"; done
```

**Session B: IP-4, 2 runs of 2 hours.** About 4.5 hours. It may be a separate session, qualified on its own calibration.

```bash
export IOK_PERF_SUSTAINED_MINUTES=120
run_initial ip4 test/initial-workforce/ip4-sustained.initial-perf-spec.ts 2
awk -F, '$2=="ip4"{c++; if($4!=0)f++} END{printf "ip4: runs=%d failed=%d\n", c, f; exit !(c==2 && f==0)}' "$OUT/exit-status.csv"
```

- Do not set `PERF_TIMING_MODE`: enforce is the default and the only valid mode for acceptance.
- Each log starts and ends with `perf timing mode: enforce`. It contains one `INITIAL-IPn {…}` line with every measurement, and the timing report: `ok` or `MISS` per threshold.
- An optional functional check before the session (not acceptance): `pnpm --filter @iok/api test:perf:initial:smoke`.

**Clean up** after the session: `docker rm -f iok-perf-pg`. The specs drop their scratch databases; an interrupted run may leave an `iok_b6p_*_test` database, which disappears with the container.

## 5. Pass, fail, and how results are recorded

**A gate passes only if all of these hold:**

- the session qualifies (REFERENCE-MACHINE §3 step 4: every CPU calibration value within ±5% of the session median, every fsync ≤ 1 ms);
- IP-1, IP-2 and IP-3: `runs=10 failed=0`, and each of their logs shows every test passing;
- IP-4: 2 of 2 runs pass at `IOK_PERF_SUSTAINED_MINUTES` ≥ 120;
- the PENDING thresholds in §2 are approved by the Owner as written, or the runs are re-evaluated against the approved values from the recorded logs.

**Everything else is a failure.** That includes any non-zero exit status, a missing run or log, a functional failure (an exactly-once, oracle, approval, job or invariant check), or a timing miss in enforce mode. Rerunning until a run passes is not acceptance.

**Record** (PERF-TIMING-POLICY §4):

- the commit;
- the §3 step 1 environment;
- `perf-results/calibration.csv` and its evaluation;
- `perf-results/exit-status.csv`;
- every log, failed runs included.

Report them in a dated verification document in a pull request, as **local reference-machine verification (Owner's MacBook)**, never as CI. Passing authorizes nothing beyond the initial limits (plan §3). Acceptance is the Owner's decision.

**Blocker (D-I6):** if the MacBook does not qualify, for example because calibration spread exceeds ±5% across sessions, that is a named blocker for the Owner. A shared or noisy machine does not substitute.
