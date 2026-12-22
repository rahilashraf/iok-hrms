# Performance reference machine at $0: requirements and procedure

**Status:** documentation only, 2026-12-22. Written under the permanent $0 testing policy (`docs/TESTING-COST-POLICY.md`).

- **What this document does:** it explains how the existing reference-environment rule (PERF-TIMING-POLICY §4) can be met with a computer the Owner or IOK already has.
- **What it does not do:**
  - change any threshold, workload, measurement method or the 10-of-10 rule;
  - pass or close any gate;
  - describe a machine that has been checked. No candidate machine has been assessed yet. §2 lists what must be recorded.
- **Paid hosts:** the R2 paid-host plan is **not authorized** (Owner, 2026-12-22).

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

4. **Calibration.** Record the results; they are never used to filter runs. Run these before and after each gate's 10 runs:

   ```bash
   docker exec iok-perf-pg sh -c 'cd /tmp && pg_test_fsync -s 2'
   node -e "const c=require('node:crypto');let h=Buffer.alloc(32);const t=process.hrtime.bigint();for(let i=0;i<1e6;i++)h=c.createHash('sha256').update(h).digest();const a=Array.from({length:1e6},(_,i)=>(i*2654435761)%1000003);a.sort((x,y)=>x-y);console.log(Math.round(Number(process.hrtime.bigint()-t)/1e6)+' ms')"
   ```

   - `pg_test_fsync` is run inside the container, so it measures Docker's storage.
   - The CPU figure is only compared within a session. Its absolute value is not comparable between machines.

5. **Gate runs (enforce mode is the default).** Run each spec **10 times consecutively**, keeping every log (bash; on Windows use WSL 2):

   ```bash
   cd apps/api
   for i in $(seq 1 10); do
     pnpm exec vitest run --config vitest.perf.config.ts test/attendance-presence-performance.perf-spec.ts 2>&1 | tee ../../perf-presence-$i.log
   done
   ```

   Repeat for each spec:

   | Spec                                                  | Covers                                                               |
   | ----------------------------------------------------- | -------------------------------------------------------------------- |
   | `test/attendance-presence-performance.perf-spec.ts`   | Presence consumer ≥ 50 Person-days/s; presence lock hold p95 ≤ 15 ms |
   | `test/attendance-derivation-performance.perf-spec.ts` | Full derivation ≥ 50/s; backlog recovery ≥ 50/s                      |
   | `test/attendance-capture-performance.perf-spec.ts`    | §3 capture targets                                                   |
   | `test/attendance-jobs-performance.perf-spec.ts`       | Jobs targets                                                         |
   | `test/attendance-day-read-performance.perf-spec.ts`   | Day read targets                                                     |
   | `test/kiosk-performance.perf-spec.ts`                 | Identify targets                                                     |

   Also run, for PERF-TIMING-POLICY §4.1:
   - `pnpm test:perf:smoke`, the scheduling smoke, in enforce mode;
   - `pnpm --filter @iok/api test:perf:s31`, when the Phase 3 S31 run is required.

6. **Comparison.** When a change is assessed, run `main` alternately with the change, in the same session (paired A-B-B-A).
7. **Record** (PERF-TIMING-POLICY §4):
   - the commit;
   - the §2 environment table;
   - the calibration values;
   - every run's result and every miss, including failed runs.
   - A gate passes only if **all 10** runs pass. Rerunning until it passes is not acceptance.
   - The record goes in a dated verification document in a PR, reported as **local reference-machine verification**, never as CI.
8. **Clean up.**

   ```bash
   docker rm -f iok-perf-pg
   ```

   Then delete the logs if they are not being committed. They contain synthetic data only.

**What a result means:**

- **Pass.** A complete, all-pass record supports a proposal to accept P4-R4. Acceptance is the Owner's decision.
- **Fail.** The failing runs are evidence, and the gate stays open. Last measured in the development container, all four gates failed (MVP plan §5.3), so code remediation (PR-6, then PR-7 if needed) is expected before a pass is likely.

## 4. Not yet available

The **S31-scale attendance run** is not implemented yet. TEST-AND-ACCEPTANCE-PLAN §3 describes it as 26 weeks for 400 Persons, about 50k sessions and 30k confirmations. It belongs to Phase 4.9 and needs its own authorized task. Until it exists, P4-R4 cannot close even if the four gates pass.
