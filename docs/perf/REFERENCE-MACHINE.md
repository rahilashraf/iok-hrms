# Performance reference machine at $0: requirements and procedure

**Status:** documentation only, 2026-12-22. Written under the permanent $0 testing policy (`docs/TESTING-COST-POLICY.md`). Since 2026-12-25, §1–§3 are the deferred full-scale procedure; initial-release acceptance follows §0.

- **What this document does:** it explains how the existing reference-environment rule (PERF-TIMING-POLICY §4) can be met with a computer the Owner or IOK already has.
- **What it does not do:**
  - change any threshold, workload, measurement method or the 10-of-10 rule (the Owner's decision of 2026-12-25 limits that rule to full-scale qualification, §0);
  - pass or close any gate;
  - certify any machine. §2 lists what must be recorded. The one candidate assessed so far, the Owner's MacBook, did not qualify (§0).
- **Paid hosts:** the R2 paid-host plan is **not authorized** (Owner, 2026-12-22).

## 0. Scope after the Owner decision of 2026-12-25

DECISIONS.md, "Proportionate, risk-based acceptance":

- **§1–§3 are now the full-scale benchmark qualification procedure.** It is deferred and non-blocking for the initial release. It is not waived: P4-R4's full-scale part stays **Open**, and its rules below are unchanged.
- **Initial-release acceptance** (realistic workloads, 15 employees and 3 kiosks) does not require a qualified machine. Instead:
  - **machine conditions are recorded** with the results: the §2 table, the power state and any other load;
  - **three consecutive passing runs** per spec, in enforce mode, on the release candidate commit; one 30-minute sustained run. Every run is recorded, failed runs included;
  - **disk:** `pg_test_fsync` fdatasync latency is measured at the start and end of every session and recorded. A value above 1 ms is a meaningful anomaly: it is investigated and reported with the results;
  - **CPU:** the §3 step 4 benchmark values are recorded. A spread beyond ±5% is investigated and reported if it may explain a result, but it is **not** a pass/fail gate;
  - thresholds and functional assertions are unchanged, and no failure is hidden.
- **The Owner's MacBook, 2026-12-25** (detailed record: the MacBook runbook, PR #80). A 10-run CI scheduling smoke session, made with an earlier script whose `pg_test_fsync` capture was defective:
  - 10 of 10 runs passed, with no nonzero exit status and all 10 logs passing;
  - CPU: 33 of 33 samples, median 766 ms, minimum 742 ms, maximum 954 ms; 5 of 33 outside ±5%;
  - disk values (`/tmp` 65 and 61 µs, PGDATA 88 and 84 µs) came from the defective capture: recorded only, not relied on;
  - **formal qualification under §2 failed** (`cpuOutsideFivePercent`, the only failed check). The machine is not qualified for full-scale benchmark qualification;
  - by Owner direction, the session is kept as preliminary performance evidence and is not repeated. Corrected disk latency comes from the start and end of every IP-1 to IP-4 session.

## 1. What is necessary, and what is not

**Binding rule** (PERF-TIMING-POLICY §4):

- dedicated, not shared, CPU and storage, with the hardware recorded;
- the documented PostgreSQL and Node versions;
- no competing load;
- enforce mode;
- every run and every miss recorded.

**Necessary**, because without it the numbers do not measure the code:

| Requirement                                                                                                                                         | Why                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stable CPU speed for the whole session**, shown by calibration (§3 step 4)                                                                        | The gates are serial and single-thread-bound. A ±13% CPU drift in the development container was enough to flip derivation between pass and fail (BATCH-4.5B2-LOCAL-VERIFICATION §3.3) |
| **No competing load** while measuring: no other apps, builds, sync clients, indexing, antivirus scans, updates or browser tabs                      | Competing load is the main source of noise on a personal machine                                                                                                                      |
| **Local SSD or NVMe** for the PostgreSQL data, with `pg_test_fsync` fdatasync ≤ 1 ms                                                                | Every capture commits with `fsync` and `synchronous_commit` on, which must stay on                                                                                                    |
| **PostgreSQL 17.x and Node 24.x** (`.nvmrc`); the repository's database settings; database and tests on the same machine                            | Versions and settings change plans and latency; a remote database adds round trips                                                                                                    |
| **Enough resources:** at least 4 logical CPUs and 8 GB RAM for the run (at least 4 CPUs and 6 GB given to Docker's VM where Docker Desktop is used) | The burst specs run up to 10 concurrent requests, and PostgreSQL, Node and the scratch databases share the machine                                                                    |
| **Canonical specs unchanged, enforce mode, each gate 10 of 10 consecutive runs, every run reported**                                                | The approved acceptance method (P4-D26, §0n; MVP plan P-3)                                                                                                                            |
| **The environment recorded** with the results (§2)                                                                                                  | Results must be reproducible and reviewable                                                                                                                                           |

**Not necessary.** These are assumptions in earlier recommendations, not in the binding rule:

| Assumption                                                      | Why it is not required                                                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| A cloud VM or paid host                                         | §4 asks for dedicated and documented, not rented                                                                                                     |
| Server-class CPUs (Ice Lake, Zen 3 server, Graviton) at ≥ 3 GHz | A recent desktop or laptop CPU often has higher single-thread speed. What matters is measured stability (§3 step 4) and the measured results         |
| A machine dedicated permanently                                 | Dedicated **for the duration of the session**, with the §3 preparation, meets "no competing load"                                                    |
| Linux on bare metal                                             | Linux, macOS or Windows with Docker (WSL 2 on Windows) is acceptable, if calibration shows stability. The OS and the Docker or VM layer are recorded |
| A specific cloud region or production-like network              | The gates measure the application against a local database. Railway latency is a separate diagnostic (MVP plan stage 2), not this acceptance         |

## 2. Qualifying a machine (the Owner's computer or an IOK computer)

Either kind can qualify. Record this before the first session:

| Item                                                                     | How to find it                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| CPU model, cores and threads                                             | Windows: `Get-CimInstance Win32_Processor` (PowerShell) · macOS: `sysctl -n machdep.cpu.brand_string hw.ncpu` · Linux: `lscpu` |
| RAM                                                                      | Task Manager, About This Mac, or `free -g`                                                                                     |
| Storage type (SSD or NVMe) for Docker's data                             | System settings, or `lsblk -d -o name,rota`                                                                                    |
| OS and version; Docker version; Docker Desktop CPU and memory allocation | `docker version`; Docker Desktop → Settings → Resources                                                                        |
| Power: mains power, performance power plan, sleep disabled               | OS power settings. A laptop must stay plugged in                                                                               |

A machine qualifies only if all of these hold:

- at least 4 logical CPUs, 8 GB RAM and an SSD;
- the session can run with nothing else open;
- the §3 step 4 calibration shows the CPU benchmark within **±5% of its session median** across the session;
- fdatasync is ≤ 1 ms.

If it misses, the session is recorded as **not qualifying**, not as a gate result.

**Data.** The suite uses synthetic data generated in throwaway databases. No employee data is needed or permitted (TESTING-COST-POLICY §5 L3). On a shared IOK computer, use a separate OS user account. Nothing persists after §3 step 8.

## 3. Procedure (reproducible, $0)

All commands run from the repository root, at the commit under assessment.

1. **Prepare the machine.**
   - Plug it in and use the performance or high-performance power plan.
   - Disable sleep. Quit every other application, including browsers, IDEs and cloud sync clients.
   - Pause antivirus scheduled scans and OS updates for the session, if the IOK administrator permits.
   - Do not use the machine during the run.
2. **Toolchain and database.**
   - Install Node 24 (`.nvmrc`), pnpm (the version in `package.json`) and Docker.
   - Start a disposable PostgreSQL 17 container bound to localhost only:

   ```bash
   docker run -d --name iok-perf-pg -e POSTGRES_USER=iok -e POSTGRES_PASSWORD=perf_local_only \
     -p 127.0.0.1:5439:5432 postgres:17-alpine
   ```

   - The password is a local, throwaway value. Never reuse a real one.

3. **Build.**

   ```bash
   git checkout <commit>
   pnpm install --frozen-lockfile
   pnpm prepare:codegen
   export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test
   docker exec iok-perf-pg createdb -U iok iok_hrms_perf_test
   pnpm db:deploy:test
   ```

   - The database guard only accepts a local `*_test` database.
   - Every perf spec creates and drops its own scratch database.

4. **Calibration: measurement and recording.** Calibration qualifies or disqualifies the **whole session**. It is never used to choose, drop or rerun individual gate runs.
   - **What is measured:**
     - **CPU:** the fixed benchmark below. Three consecutive executions form one _calibration point_, and every execution is recorded individually.
     - **Storage:** `pg_test_fsync` fdatasync latency in µs, inside the database container.
   - **When:**
     - **CPU:** a calibration point immediately before every gate run, and one after the last run of each spec (11 points, 33 values per spec).
     - **Storage:** an fsync measurement before the first and after the last run of each spec.
   - **Where it is recorded:** every value is appended, unfiltered, to `perf-results/calibration.csv`. The columns are `utc_time,spec,position,metric,sample,value`, where `metric` is `cpu_ms` or `fsync_us`. Nothing is deleted or edited.
   - **Session median:** the median of **every** `cpu_ms` value recorded in the session, across all specs and points. Sort the values; with an odd count, take the middle one; with an even count, take the mean of the two middle ones.
   - **±5% condition:** the session qualifies only if **every** `cpu_ms` value satisfies `|value − median| ≤ 0.05 × median`, and every `fsync_us` value is ≤ 1000 µs. A single value outside these bounds makes the whole session **not qualifying**. Its gate results are then still recorded and reported, but cannot be used for acceptance. The session is repeated in full, never partially.
   - The CPU figure is only compared within a session. Its absolute value is not comparable between machines.

   Define the recording helpers once per shell session, from the repository root:

   ```bash
   set -o pipefail
   export OUT="$PWD/perf-results"
   mkdir -p "$OUT"
   cpu_ms() {
     node -e "const c=require('node:crypto');let h=Buffer.alloc(32);const t=process.hrtime.bigint();for(let i=0;i<1e6;i++)h=c.createHash('sha256').update(h).digest();const a=Array.from({length:1e6},(_,i)=>(i*2654435761)%1000003);a.sort((x,y)=>x-y);console.log(Math.round(Number(process.hrtime.bigint()-t)/1e6))"
   }
   calibrate_cpu() { # $1 spec name, $2 position (for example before-run-3)
     for s in 1 2 3; do
       echo "$(date -u +%FT%TZ),$1,$2,cpu_ms,$s,$(cpu_ms)" >> "$OUT/calibration.csv"
     done
   }
   calibrate_fsync() { # $1 spec name, $2 position (start or end)
     us=$(docker exec iok-perf-pg sh -c 'cd /tmp && pg_test_fsync -s 2' | awk '/^ +fdatasync/ {print $(NF-1); exit}')
     echo "$(date -u +%FT%TZ),$1,$2,fsync_us,1,${us:-MISSING}" >> "$OUT/calibration.csv"
   }
   ```

   After the session, evaluate the calibration. It prints the sample counts, median, minimum, maximum and the number of values out of bounds, and exits non-zero if the session does not qualify:

   ```bash
   node -e "
   const r=require('fs').readFileSync(process.env.OUT+'/calibration.csv','utf8').trim().split('\\n').map(l=>l.split(','));
   const cpu=r.filter(x=>x[3]==='cpu_ms').map(x=>+x[5]), fs=r.filter(x=>x[3]==='fsync_us').map(x=>+x[5]);
   const s=[...cpu].sort((a,b)=>a-b), n=s.length, med=n%2?s[(n-1)/2]:(s[n/2-1]+s[n/2])/2;
   const out=cpu.filter(v=>!(Math.abs(v-med)<=0.05*med)), slow=fs.filter(v=>!(v<=1000));
   console.log(JSON.stringify({cpuSamples:n,median:med,min:s[0],max:s[n-1],outsideFivePercent:out.length,fsyncSamples:fs.length,fsyncOver1ms:slow.length}));
   process.exit(out.length||slow.length||!n||!fs.length?1:0)"
   ```

5. **Gate runs (enforce mode is the default; bash, or WSL 2 on Windows).** In the same shell, run each spec **10 times consecutively**.
   - **How the exit status is captured:**
     - `set -o pipefail` (from step 4) makes a pipeline fail when any command in it fails.
     - `${PIPESTATUS[0]}` takes **Vitest's own exit status**, not `tee`'s, so a failed run can never be recorded as passed because its output was piped.
     - Every run's status is appended to `perf-results/exit-status.csv`.
   - **No early stop:** the loop deliberately does not use `set -e`, so all 10 runs execute and every failure is recorded.

   ```bash
   run_gate() { # $1 short name, $2 spec path relative to apps/api
     calibrate_fsync "$1" start
     for i in $(seq 1 10); do
       calibrate_cpu "$1" "before-run-$i"
       (cd apps/api && pnpm exec vitest run --config vitest.perf.config.ts "$2") 2>&1 | tee "$OUT/$1-$i.log"
       status=${PIPESTATUS[0]}
       echo "$(date -u +%FT%TZ),$1,$i,$status" >> "$OUT/exit-status.csv"
     done
     calibrate_cpu "$1" after-run-10
     calibrate_fsync "$1" end
   }
   gate_verdict() { # $1 short name: passes only with exactly 10 recorded runs, all with exit status 0
     awk -F, -v n="$1" '$2==n{c++; if($4!=0)f++} END{printf "%s: runs=%d failed=%d\n", n, c, f; exit !(c==10 && f==0)}' "$OUT/exit-status.csv"
   }

   run_gate presence    test/attendance-presence-performance.perf-spec.ts
   run_gate derivation  test/attendance-derivation-performance.perf-spec.ts
   run_gate capture     test/attendance-capture-performance.perf-spec.ts
   run_gate jobs        test/attendance-jobs-performance.perf-spec.ts
   run_gate day-read    test/attendance-day-read-performance.perf-spec.ts
   run_gate kiosk       test/kiosk-performance.perf-spec.ts
   for g in presence derivation capture jobs day-read kiosk; do gate_verdict "$g"; done
   ```

   A spec passes only if `gate_verdict` reports `runs=10 failed=0`, and each of its 10 logs shows every test passing. Any non-zero status, missing run or missing log is a failure.

   Repeat for each spec:

   | Spec                                                  | Covers                                                               |
   | ----------------------------------------------------- | -------------------------------------------------------------------- |
   | `test/attendance-presence-performance.perf-spec.ts`   | Presence consumer ≥ 50 Person-days/s; presence lock hold p95 ≤ 15 ms |
   | `test/attendance-derivation-performance.perf-spec.ts` | Full derivation ≥ 50/s; backlog recovery ≥ 50/s                      |
   | `test/attendance-capture-performance.perf-spec.ts`    | §3 capture targets                                                   |
   | `test/attendance-jobs-performance.perf-spec.ts`       | Jobs targets                                                         |
   | `test/attendance-day-read-performance.perf-spec.ts`   | Day read targets                                                     |
   | `test/kiosk-performance.perf-spec.ts`                 | Identify targets                                                     |

   Also run, for PERF-TIMING-POLICY §4.1, in the same shell (same capture rules):
   - the scheduling smoke, in enforce mode:

     ```bash
     pnpm test:perf:smoke 2>&1 | tee "$OUT/smoke.log"
     echo "$(date -u +%FT%TZ),smoke,1,${PIPESTATUS[0]}" >> "$OUT/exit-status.csv"
     ```

   - the Phase 3 S31 run, when it is required:

     ```bash
     pnpm --filter @iok/api test:perf:s31 2>&1 | tee "$OUT/s31.log"
     echo "$(date -u +%FT%TZ),s31,1,${PIPESTATUS[0]}" >> "$OUT/exit-status.csv"
     ```

6. **Comparison.** When a change is assessed, run `main` alternately with the change, in the same session (paired A-B-B-A).
7. **Record** (PERF-TIMING-POLICY §4):
   - the commit;
   - the §2 environment table;
   - `perf-results/calibration.csv` in full, and the step 4 evaluation output (median, min, max, values out of bounds);
   - `perf-results/exit-status.csv` in full, and every run's log, with every result and every miss, including failed runs and non-qualifying sessions.
   - A gate passes only if **all 10** runs pass. Rerunning until it passes is not acceptance.
   - The record goes in a dated verification document in a PR, reported as **local reference-machine verification**, never as CI.
8. **Clean up.**

   ```bash
   docker rm -f iok-perf-pg
   ```

   Then delete the logs if they are not being committed. They contain synthetic data only.

**What a result means:**

- **Pass.** A complete, all-pass record supports a proposal to accept P4-R4's full-scale part. Acceptance is the Owner's decision.
- **Fail.** The failing runs are evidence, and the gate stays open. Last measured in the development container, all four gates failed (MVP plan §5.3), so code remediation (PR-6, then PR-7 if needed) is expected before a pass is likely.

## 4. Not yet available

The **S31-scale attendance run** is not implemented yet. TEST-AND-ACCEPTANCE-PLAN §3 describes it as 26 weeks for 400 Persons, about 50k sessions and 30k confirmations. It belongs to Phase 4.9 and needs its own authorized task. Until it exists, P4-R4's full-scale part cannot close even if the four gates pass. It does not block the initial release (§0).
