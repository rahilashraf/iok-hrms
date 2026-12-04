# R2 Production-Representative Benchmark Plan (kiosk capture performance)

**Status:** plan only. Nothing is provisioned or deployed (Owner authorization B, 2026-12-01). R2 is the final acceptance environment for the four canonical performance gates. R1 (a dedicated single host) is diagnostic only.

## 1. Constraint that decides the topology

The canonical performance specs cannot run on Railway itself. The repository's test-database guard (`apps/api/scripts/test-database-guard.ts`) runs before every migration and test, and it refuses:

- hosts ending in `.railway.internal`, `.railway.app` and `.rlwy.net`, even when allow-listed;
- any process with Railway runtime variables (`RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`);
- any database name that does not end in `_test`.

The guard is a production-safety control, and changing it is not authorized.

**R2 therefore reproduces the production topology on dedicated non-Railway hosts:**

- a separate application host and PostgreSQL host;
- one region, one private network;
- the round-trip time matched to the Railway private network, as measured in §4.

The alternative is an Owner-approved, separately reviewed guard exception for a dedicated non-production Railway project. It is **not recommended**: it weakens a safety control, and Railway CPU is shared, not dedicated.

## 2. Topology and region

| Element                  | Specification                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Region                   | The same metropolitan area as the production Railway region. Confirm Railway's production region first; for an East-coast region, use a provider's `us-east` region (for example AWS `us-east-1`). |
| App host ("API service") | Runs the repository, the API in the test process (the specs start the NestJS app in-process exactly as production does), and the test runner.                                                      |
| DB host                  | PostgreSQL only. No public address; reachable only from the app host on the private subnet.                                                                                                        |
| Network                  | One VPC or private network, both hosts in the **same availability zone**, security group allowing 5432 from the app host only, and SSH from the operator's address only.                           |
| Isolation                | A new, empty account or project used only for this benchmark. No production credentials, data, DNS or Railway variables.                                                                           |

## 3. Compute, memory and storage

Use non-burstable, current-generation instances. Never use T-series or credit-based instances.

| Host        | Size                           | Example (AWS) | Why                                                                                                                             |
| ----------- | ------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| App         | 4 vCPU, 8 GiB                  | `c7i.xlarge`  | Matches the API service sizing assumed in the investigation (Node is single-threaded per request; headroom for the test runner) |
| DB          | 4 vCPU, 16 GiB                 | `m7i.xlarge`  | Matches the recommended managed-PostgreSQL sizing                                                                               |
| DB storage  | 100 GiB, 3,000 IOPS, 125 MiB/s | gp3           | Commit latency (WAL fsync) is inside the lock-hold window                                                                       |
| App storage | 30 GiB                         | gp3           | Checkout, `node_modules`, logs                                                                                                  |

**Software:**

- Ubuntu 24.04 LTS on both hosts;
- Node 24.22.1 and pnpm 10.34.9 on the app host;
- PostgreSQL 17.11 on the DB host, the same major and minor as verification. Production should match; confirm Railway's PostgreSQL version and use it if it differs, recording the difference.

**Optional variant R2b:** the DB on a dedicated-host or dedicated-core instance class, to separate noisy-neighbour effects. Diagnostic only.

## 4. Network latency target

1. **Measure Railway first.** In a non-production Railway environment, a read-only probe from the API service runs 1,000 sequential `SELECT 1` statements against the private PostgreSQL and records p50, p95 and p99 round-trip time. This is an operator step with no test data.
   - Expected range: about 0.2–1.0 ms (an assumption to verify).
2. **Measure R2 natively** the same way before every run set (§7, step 4).
3. If the R2 native p50 is more than 0.1 ms **below** the Railway p50, add the difference on the app host's private interface with `tc qdisc add dev <if> root netem delay <d>ms`, then re-measure. If R2 is slower than Railway, record that and do not reduce it.
4. Report both the native-RTT and the matched-RTT results. Acceptance uses the **matched** results.

## 5. Database configuration

Use production-equivalent settings. Record `SHOW ALL` before and after each run set.

| Setting                                           | Value                                       |
| ------------------------------------------------- | ------------------------------------------- |
| `shared_buffers`                                  | 4GB (25% of RAM)                            |
| `effective_cache_size`                            | 12GB                                        |
| `work_mem`                                        | 16MB                                        |
| `maintenance_work_mem`                            | 512MB                                       |
| `max_connections`                                 | 100                                         |
| `fsync`, `synchronous_commit`, `full_page_writes` | on                                          |
| `wal_compression`                                 | on                                          |
| `checkpoint_timeout`                              | 15min                                       |
| `max_wal_size`                                    | 4GB                                         |
| `random_page_cost`                                | 1.1 (SSD)                                   |
| `jit`                                             | as production (verification: on); record it |
| autovacuum                                        | on (default)                                |
| `listen_addresses`                                | the private IP only                         |

**Roles:**

- a dedicated `iok_bench` role with `CREATEDB` (the specs create and drop scratch databases) and `scram-sha-256`;
- `pg_hba` allowing only the app host's private IP.

**Test database isolation:**

- the base database `iok_hrms_bench_test`;
- every spec creates its own `iok_<label>_<random>_test` scratch database and drops it when it finishes.

No other databases exist on this server.

## 6. Setup procedure (operator)

1. Create the isolated account or project, private network, security groups, both hosts and storage (§2–§3). Tag every resource `iok-r2-bench`.
2. **DB host:**
   - install PostgreSQL 17.11;
   - apply §5;
   - create role `iok_bench` with a password generated on the host and passed to the app host by secure copy, never committed;
   - `CREATE DATABASE iok_hrms_bench_test OWNER iok_bench`.
3. **App host:**
   - install Node 24.22.1 and pnpm 10.34.9;
   - `git clone` the repository and `git checkout <SHA>` (§8);
   - `pnpm install --frozen-lockfile`;
   - `pnpm prepare:codegen`.
4. **App host environment** (a file readable only by the operator):

   ```bash
   export DATABASE_URL='postgresql://iok_bench:<password>@<db-private-ip>:5432/iok_hrms_bench_test'
   export TEST_DATABASE_ALLOWED_HOSTS='<db-private-ip>'
   export CI=1
   ```

   - No `NODE_ENV=production` and no Railway variables (the guard refuses both).
   - The test-only keys (`MFA_ENCRYPTION_KEY`, `KIOSK_PIN_PEPPER`) use the test defaults from `test/helpers.ts`. No real secrets.

5. Deploy the schema: `pnpm --filter @iok/api exec node scripts/test-database-guard.ts && pnpm --filter @iok/api exec prisma migrate deploy`.
6. Copy the calibration script (`cpubench.js`, the same one used in this batch's runs) to the app host. Install `sysstat` (`vmstat`, `pidstat`) on both hosts.

## 7. Run procedure and canonical commands

Run from `apps/api` on the app host, with the environment in §6 step 4 loaded.

**Canonical commands (unchanged specs and thresholds):**

```bash
pnpm exec vitest run --config vitest.perf.config.ts test/attendance-presence-performance.perf-spec.ts
```

```bash
pnpm exec vitest run --config vitest.perf.config.ts test/attendance-derivation-performance.perf-spec.ts
```

**Gates and where they are asserted:**

| Gate               | Threshold                 | Spec and test                                                                                   |
| ------------------ | ------------------------- | ----------------------------------------------------------------------------------------------- |
| Presence consumer  | ≥ 50 Person-days/s        | presence spec: "the consumer (with reconciliation) and detection meet their throughput targets" |
| Presence lock hold | p95 ≤ 15 ms (30 captures) | presence spec: "the presence capture holds the Person lock for 15 ms or less at p95"            |
| Full derivation    | ≥ 50 Person-days/s        | derivation spec                                                                                 |
| Backlog recovery   | ≥ 50 Person-days/s        | derivation spec                                                                                 |

The specs' other assertions (identify, capture, replay, jobs, the publication races) must pass too. They are recorded, but they are not among the four gates.

**Commits:**

- **Baseline:** approved `main` at the time of the run (today `2d23134`).
- **Candidate:** the PR #50 head (today `62c003d`; the application code equals `1512fd7`).
- If the security PR is merged first, both are rebased onto the new main and the SHAs are recorded.

**Procedure (per environment state, native RTT and matched RTT):**

1. Confirm the hosts are idle: no other process above 1% CPU (`pidstat 5 3`).
2. Run `cpubench.js` 3 times on the app host and record the median. Record the DB host's CPU model, `nproc` and steal time.
3. Measure RTT (§4); apply or verify netem.
4. For round `i` in 1..10, alternate the order so neither commit always runs first. Odd rounds: baseline, then candidate. Even rounds: candidate, then baseline.
   - `git checkout <SHA>`, then `pnpm install --frozen-lockfile`, then `pnpm prepare:codegen`.
   - Start `vmstat 1` on both hosts and `pg_stat_statements` reset on the DB, if installed for diagnostics.
   - Run the presence spec, then the derivation spec. Save each full log as `<sha>-<spec>-<i>.log`.
   - Stop vmstat. Record cpubench, steal, `PSI` (`/proc/pressure/{cpu,io}`) and the RTT spot check.
5. Never discard, re-run or exclude a run. A crashed run is a failed run.

**Acceptance (the established rule): 10/10 per run for each gate.**

- The candidate passes R2 only if the lock-hold, presence-consumer, full-derivation and backlog gates each pass in all 10 candidate runs at matched RTT.
- Pooled statistics (medians, paired differences against baseline) are reported for diagnosis only.
- Calibration is diagnostic and never a reason to exclude a run.

**Baseline comparison:** the same 10 interleaved runs on main. Report per-gate pass counts, medians and paired per-round differences.

**Expected duration:**

| Activity                                                                    | Time                                    |
| --------------------------------------------------------------------------- | --------------------------------------- |
| Setup                                                                       | about 1.5 h                             |
| Calibration and RTT                                                         | about 0.5 h                             |
| 40 spec runs (2 specs × 2 commits × 10, about 2–3 min each), plus checkouts | about 2.5 h per RTT state; 5 h for both |
| Reporting                                                                   | about 1 h                               |
| **Total**                                                                   | **about 8 h of instance time**          |

## 8. Cleanup

1. Copy logs, vmstat, calibration, `SHOW ALL` and RTT files to the evidence store. They contain no secrets: database URLs are redacted in the logs.
2. On the DB host:
   - `DROP DATABASE` every database matching `iok_%_test` and `iok_hrms_bench_test`;
   - `DROP ROLE iok_bench`.
3. Terminate both instances and delete the volumes, network, security groups and the generated credentials.
4. Verify that no `iok-r2-bench`-tagged resources remain, and record the final bill.

## 9. Estimated cost

On-demand list prices are assumptions to verify at booking:

| Item                               | Rate              | 8 h         | 24 h (contingency) |
| ---------------------------------- | ----------------- | ----------- | ------------------ |
| App `c7i.xlarge`                   | ≈ $0.18/h         | ≈ $1.43     | ≈ $4.28            |
| DB `m7i.xlarge`                    | ≈ $0.20/h         | ≈ $1.61     | ≈ $4.84            |
| gp3 storage, 130 GiB at 3,000 IOPS | ≈ $0.08/GiB-month | < $0.20     | < $0.40            |
| Data transfer (same AZ)            | $0                | $0          | $0                 |
| **Total**                          |                   | **≈ $3.50** | **≈ $10**          |

**Other options:**

- R2b dedicated-host variant: roughly 3–5× the DB cost.
- A Railway-measured RTT probe in a non-production Railway environment: a few cents of usage for the probe service. Confirm the Railway plan's prices first.

## 10. Outputs and decision

For each commit and each RTT state, the report shows:

- the per-run table for all four gates;
- pass counts, medians and paired differences;
- the RTT distribution;
- calibration and steal time.

| Outcome                                                 | Next step                                                                                      |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Candidate passes 10/10 at matched RTT on all four gates | PR #50 can be proposed for merge authorization                                                 |
| Lock hold fails with little headroom                    | The preserved O3 design (KIOSK-PERF-NOTES §4) is the next proposal, for separate authorization |
| Consumer or derivation gates fail on main as well       | A separate investigation; these paths are not changed by PR #50                                |

## 11. Provisioning and execution checklist (for separate Owner authorization)

The plan was accepted for planning on 2026-12-01. **Nothing in this checklist has been done.** Each step names its gate. Steps marked **[Owner]** need an explicit Owner decision; **[operator]** steps are done by an authorized IOK operator.

### A. Before any spend

1. **[Owner]** Authorize R2 provisioning, naming:
   - the cloud provider, account or project, and region;
   - the spending cap (recommended hard cap: $50; expected spend about $5–15, §9);
   - the operator.
2. **[operator]** **Verify the actual prices** for the chosen instance types, storage and transfer on the provider's current price page and record them, with the date, in the evidence store.
   - The figures in §9 are unverified list-price assumptions. This session's network policy blocks the providers' pricing pages, so they could not be checked.
3. **[operator]** **Set spending controls before creating anything:**
   - a provider budget with alerts at 50%, 80% and 100% of the cap;
   - where supported, an automatic stop or terminate action at 100%;
   - resource tags `iok-r2-bench`.
   - On Railway (the probe in B only), set the project's usage limit to the authorized amount and confirm it in the project settings.
4. **[operator]** Use a **separate non-production** account or project: no production credentials, data, DNS, Railway variables or shared networks.
5. **[operator]** Confirm the repository's test-database guard is unchanged at the commit to be measured:

   ```bash
   git diff <main-sha> <candidate-sha> -- apps/api/scripts/test-database-guard.ts
   ```

   The output must be empty. The guard is never modified, bypassed or allow-listed for Railway hosts.

### B. Railway network probe (approved non-production probe only)

6. **[Owner]** Authorize a **non-production** Railway environment for a latency probe. The probe:
   - uses no test suites and no application data;
   - consists of a temporary PostgreSQL service and a temporary probe service in the production region, on private networking only.
7. **[operator]** Run 1,000 sequential `SELECT 1` from the probe service to the private PostgreSQL. Record p50, p95, p99 and max round-trip time, the region, and the PostgreSQL version.
8. **[operator]** Delete both probe services and the environment. Confirm that no usage continues.

### C. R2 provisioning (§2–§6)

9. **[operator]** Create the private network, the app host (4 vCPU, 8 GiB, non-burstable) and the DB host (4 vCPU, 16 GiB; 100 GiB SSD at 3,000 IOPS) in one availability zone, with security groups as in §2.
10. **[operator]** On the DB host:
    - install PostgreSQL at the version recorded in step 7, or 17.11 if they match;
    - apply §5 and record `SHOW ALL`;
    - create `iok_bench` (CREATEDB, generated password, never committed) and `iok_hrms_bench_test`;
    - restrict `pg_hba` to the app host's private IP.
11. **[operator]** On the app host:
    - install Node 24.22.1 and pnpm 10.34.9, plus `sysstat`;
    - load the environment from §6 step 4 (`DATABASE_URL` to `…/iok_hrms_bench_test` and `TEST_DATABASE_ALLOWED_HOSTS=<db private IP>`, with no Railway or production variables);
    - copy `cpubench.js`.
12. **[operator]** Verify the setup:
    - the test-database guard passes (`node scripts/test-database-guard.ts` from `apps/api`);
    - `prisma migrate deploy` succeeds;
    - only synthetic data exists. The specs create their own synthetic Persons.

### D. Calibration and latency matching

13. **[operator]** Confirm both hosts are idle (`pidstat`). Run `cpubench.js` 3 times and record the median. Record the CPU model, `nproc`, steal time and PSI on both hosts.
14. **[operator]** Measure the native R2 round-trip time exactly as in step 7. If it is faster than Railway's p50 by more than 0.1 ms, apply `tc netem` delay for the difference and re-measure (§4).

### E. Execution (§7)

15. **[operator]** Fix the SHAs and record them:
    - baseline: current approved `main`;
    - candidate: the PR #50 head.

    If the security PR has merged, use main with the security fix and the rebased PR #50.

16. **[operator]** Run 10 interleaved rounds per round-trip state (matched is required; native is optional): odd rounds baseline then candidate, even rounds candidate then baseline. Each run:
    - `git checkout <sha>`, then `pnpm install --frozen-lockfile`, then `pnpm prepare:codegen`;
    - run the presence spec, then the derivation spec (the commands in §7, unchanged);
    - capture vmstat on both hosts, cpubench, PSI and an RTT spot check;
    - keep every log.
17. **[operator]** **Never** discard, re-run or exclude a run. Never change a threshold, spec or guard. A crashed or aborted run counts as a failed run.

### F. Acceptance and reporting

18. **Acceptance, at matched round-trip time.** Every one of the 10 candidate runs must pass all four gates:
    - presence consumer ≥ 50 Person-days/s;
    - presence lock-hold p95 ≤ 15 ms;
    - full derivation ≥ 50 Person-days/s;
    - backlog recovery ≥ 50 Person-days/s.

    Pooled and paired statistics are diagnostic only.

19. **Report:**
    - the per-run tables for both commits;
    - pass counts, medians and paired differences;
    - the RTT distribution, calibration, `SHOW ALL`, the actual spend and the bill reference.
20. **Next step depends on the result:**
    - pass: PR #50 can be proposed for merge authorization;
    - lock-hold failure with little headroom: propose O3 (preserved design, KIOSK-PERF-NOTES §4) for authorization;
    - failure on main as well: open a separate investigation.

### G. Cleanup (§8)

21. **[operator]** Copy the evidence. Drop every `iok_%_test` database and the `iok_bench` role. Terminate the hosts and delete the volumes, network and credentials.
22. **[operator]** Confirm no `iok-r2-bench` resources remain. Record the final cost against the cap.
