# MacBook (Apple M3, 24 GB) local runbook: verification, machine conditions and initial-workforce gates

**Status:** prepared 2026-12-25 for the Owner's MacBook, the machine for initial-release performance acceptance. It replaces the separate Windows PC for this purpose. Everything here is local, synthetic and $0:

- no deployment, no paid service, no real employee data;
- results are **local results**, never CI.

**Steps, in order:**

- §1 checks Docker and the toolchain.
- §2 records machine conditions, keeps the existing scheduling session and measures disk latency separately (initial-release acceptance, Owner decision 2026-12-25).
- §3 starts the isolated synthetic test databases that the gates need.
- §4 runs the initial-workforce accuracy and performance gates on the release commit.

**Out of scope: tablets.** The tablets are not tested against the MacBook, and no browser security setting is changed.

- Both Samsung tablets undergo their required physical acceptance (T1–T12, KIOSK-TABLET-VERIFICATION.md) directly against the Railway HTTPS deployment.
- That happens only after the Owner's separate expenditure and deployment authorization.

**Running the commands.** Run each block in Terminal, one at a time, from the repository folder unless stated. Lines starting with `#` are comments. Never paste passwords, PINs or keys into a command line or chat.

**Apple Silicon.**

- Everything runs natively on ARM64:
  - `postgres:17-alpine` is a multi-architecture image with a native `linux/arm64` variant;
  - Node 24 has a native `darwin-arm64` build;
  - Prisma and SWC ship `darwin-arm64` binaries.
- No x86 emulation (Rosetta) is needed. §1 checks for it.

## 1. Docker resources and environment verification (about 20 minutes)

### 1.1 Native ARM64 terminal and Node 24

```bash
uname -m; sysctl -n sysctl.proc_translated
```

Expect `arm64` and `0`. A `1` means Terminal runs under Rosetta: quit it, untick **Open using Rosetta** in Terminal's Get Info, and reopen.

Install nvm, then Node 24.22.2 (pinned in `.nvmrc`). Skip if `node -v` already prints `v24.22.2`.

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
```

Close and reopen Terminal, then:

```bash
nvm install 24.22.2 && nvm alias default 24.22.2 && corepack enable
```

```bash
node -p "process.version + ' ' + process.arch"
```

Expect `v24.22.2 arm64`.

### 1.2 Repository

```bash
git clone https://github.com/rahilashraf/iok-hrms.git ~/iok-hrms
```

```bash
cd ~/iok-hrms && pnpm --version
```

Expect `10.34.9`. If Corepack asks to download pnpm, answer yes.

### 1.3 Docker Desktop resources (record, do not reduce)

Keep the existing allocation. It is recorded, not changed. The only requirement (REFERENCE-MACHINE.md §1) is a **minimum**:

- at least **4 CPUs** for Docker's VM;
- at least **6 GiB** of memory for Docker's VM (6,442,450,944 bytes; the script refuses less).

The Owner's MacBook reported 6 CPUs and about 11.67 GiB on 2026-12-25. That meets the minimum, so no change is needed. Leave Rosetta emulation as it is: nothing here uses it.

```bash
docker version --format 'client {{.Client.Os}}/{{.Client.Arch}}  server {{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}'
```

```bash
docker info --format 'CPUs={{.NCPU}} memoryBytes={{.MemTotal}} os={{.OperatingSystem}}'
```

```bash
echo "DOCKER_DEFAULT_PLATFORM=${DOCKER_DEFAULT_PLATFORM:-unset}"
```

Expect:

- server `linux/arm64`;
- `CPUs` of 4 or more, and `memoryBytes` of 6,442,450,944 or more;
- `DOCKER_DEFAULT_PLATFORM=unset`.

If it is set to `linux/amd64`, run `unset DOCKER_DEFAULT_PLATFORM` and remove it from `~/.zshrc`. The session script records the actual allocation in `environment.txt`.

### 1.4 Native PostgreSQL 17 image

```bash
docker pull postgres:17-alpine && docker image inspect postgres:17-alpine --format '{{.Os}}/{{.Architecture}}'
```

```bash
docker run --rm postgres:17-alpine sh -c 'uname -m; postgres --version; command -v pg_test_fsync'
```

Expect:

- `linux/arm64`;
- `aarch64`;
- `postgres (PostgreSQL) 17.x`;
- a path to `pg_test_fsync`.

### 1.5 Free ports

```bash
lsof -nP -iTCP:5432 -iTCP:5439 -sTCP:LISTEN
```

Expect no output. If something listens on 5432, stop it, or set `POSTGRES_PORT` in `.env` in §3 and use that port in every URL that follows.

### 1.6 Install and baseline check (on `main`)

```bash
cd ~/iok-hrms && git checkout main && git pull --ff-only && pnpm install --frozen-lockfile
```

```bash
pnpm verify
```

`pnpm verify` runs the format check, lint, typecheck, unit tests and build. It must end without errors. That confirms the ARM64 toolchain.

## 2. Machine conditions and disk calibration (initial-release acceptance)

**Initial-release acceptance (Owner decision 2026-12-25).** IOK-HRMS is a small internal application: about 10–12 employees on two tablets, tested with headroom at 15 employees and 3 kiosks. Initial-release performance acceptance therefore:

- records machine conditions and investigates meaningful anomalies. CPU calibration is recorded but is **not a gate**;
- measures disk sync latency (`pg_test_fsync`) with the corrected capture at the start and end of every §4.2 session (a standalone run, §2.4, is optional);
- runs the realistic gates (§4.2): **3 consecutive runs** each for IP-1 to IP-3 and **one 30-minute** IP-4 session, all with the existing thresholds enforced.

**Full-scale benchmark qualification** (`docs/perf/REFERENCE-MACHINE.md`: 10-of-10 sessions, 120-minute sustained runs, S31 scale) is **deferred and non-blocking**. It will be reconsidered if the organization grows. The script still supports the 10-run scheduling smoke (`GATE=qualification-smoke`), but the initial release does not need it.

**The script:** [`scripts/macbook-perf-session.sh`](../../scripts/macbook-perf-session.sh).

**What decides the result:** the test runs only. Every run must be recorded in order, exit 0 with its log written completely, and show exactly one `Test Files N passed (N)` and one `Tests M passed (M)` line (nothing skipped, todo or failed) and no `Errors` line. The last line is `RUNS PASSED` or `RUNS DID NOT PASS`, or `DISK CALIBRATION PASSED` / `DID NOT PASS` for the optional standalone run in §2.4. A run that fails is reported and investigated, never hidden.

**Recorded and reported for investigation, not a gate:** the last line also lists the **anomalies to review**:

- `cpuOutsideFivePercent`: a CPU sample more than 5% from the session median, for example from thermal slowdown;
- `fsyncTmpOver1ms`, `fsyncPgdataOver1ms`: fdatasync above 1 ms;
- `invalidCalibrationValues`: a calibration measurement that failed;
- `noSleepDuringSession`: the Mac slept;
- `onAcPowerAtEnd`: the charger was disconnected.

An anomaly does not change the result. Report it with the results. If it could explain a timing failure, it is investigated before the failure is accepted or dismissed.

**What the script does not do.** It installs nothing, creates or migrates no database and deletes nothing. It reads the existing `iok-perf-pg` container. The whole script is one function that bash reads completely before running, so replacing the file on disk cannot change a session that is already running.

**It refuses to start** (it prints `Refusing: <reason>` and measures nothing) when:

- `~/iok-hrms` has local changes, another session is running, or `~/iok-perf/session.lock` was left by an earlier session (remove that folder only when no session is running);
- the Mac is on battery or in Low Power Mode, Terminal runs under Rosetta, or Node is not 24;
- an environment variable is set that could change the workload or test runner (`SCHEDULE_*`, `S31_*`, `PARITY_*`, `PERF_*`, `IOK_*` except `IOK_PERF_SUSTAINED_MINUTES` unset or 30, `VITEST*`, `NODE_OPTIONS`). Open a new Terminal window and try again;
- `PERF_TIMING_MODE` is set to anything but `enforce` (diagnostic mode is CI-only);
- Docker has less than 4 CPUs or 6 GiB, `iok-perf-pg` is not published on `127.0.0.1:5439` only, PostgreSQL is not 17, or `fsync`, `synchronous_commit` or `full_page_writes` is off;
- a `pg_test_fsync` process or test file is already in the container, or the repository's test-database guard fails.

Pressing Ctrl-C stops the session, stops any `pg_test_fsync` in the container and writes `INTERRUPTED`. An interrupted session has no result.

**Where results go.** Every attempt gets its own directory, `~/iok-perf/results/<gate>-<UTC time>/`, outside the repository. Nothing is overwritten. Each holds:

- `environment.txt`: the script's SHA-256, commit, macOS, model, CPU, memory, Node, pnpm, Docker allocation, running containers, PostgreSQL version, `data_directory`, non-default PostgreSQL settings, and power and thermal state at the start and end;
- `power.txt`, `calibration.csv`, `exit-status.csv`, `guard.log` and the run logs;
- the complete `pg_test_fsync` output of each measurement;
- `verdict.json`, a copy of the script, and `REFUSED` or `INTERRUPTED` where applicable.

### 2.1 Prepare the Mac

1. Plug in the charger.
2. Set **System Settings → Battery → Low Power Mode** to **Never**.
3. Quit every other app, including browsers, Slack, Dropbox/iCloud sync windows and IDEs.
4. Keep Docker Desktop open, with unrelated containers stopped.
5. Put the Mac on a hard surface with the lid open. Do not use it during the run.

```bash
pmset -g batt | head -2; pmset -g | grep -E 'lowpowermode|powermode'; tmutil status | grep Running
```

Expect `AC Power`, `lowpowermode 0` and `Running = 0` (no Time Machine backup in progress).

### 2.2 Fresh setup only: disposable performance database

**Skip this if `iok-perf-pg` already exists and is migrated** (the Owner's MacBook, 2026-12-25). For a fresh machine only:

```bash
docker run -d --name iok-perf-pg -e POSTGRES_USER=iok -e POSTGRES_PASSWORD=perf_local_only -p 127.0.0.1:5439:5432 postgres:17-alpine
```

```bash
until docker exec iok-perf-pg pg_isready -U iok; do sleep 1; done; docker exec iok-perf-pg createdb -U iok iok_hrms_perf_test
```

```bash
cd ~/iok-hrms && export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test && pnpm prepare:codegen && pnpm db:deploy:test
```

`perf_local_only` is a throwaway local value from REFERENCE-MACHINE.md. It protects nothing real.

### 2.3 The existing 10-run scheduling session: recorded result (2026-12-25)

The Owner ran the CI scheduling smoke (`test/scheduling-performance.perf-spec.ts`) 10 times on the MacBook, using an earlier script version whose `pg_test_fsync` capture was defective. Results as reported by the Owner from `verdict.json`:

| Item                        | Result                                                              |
| --------------------------- | ------------------------------------------------------------------- |
| Benchmark runs              | **10 of 10 passed**; no nonzero exit status; all 10 logs passing    |
| CPU calibration samples     | 33 of 33 collected                                                  |
| CPU median / min / max      | 766 ms / 742 ms / 954 ms                                            |
| CPU samples outside ±5%     | **5 of 33** (`cpuOutsideFivePercent` failed)                        |
| fdatasync `/tmp`            | 65 µs and 61 µs (captured with the defective method; recorded only) |
| fdatasync PostgreSQL data   | 88 µs and 84 µs (captured with the defective method; recorded only) |
| Other `verdict.json` checks | passed                                                              |

**Status under the original policy: formal reference-machine qualification FAILED** (`cpuOutsideFivePercent`, 5 of 33). That is not changed or reinterpreted. The machine is not a qualified reference machine under `docs/perf/REFERENCE-MACHINE.md`.

**Status under the revised initial-release strategy (Owner decision 2026-12-25):** the session is kept as **preliminary performance evidence**: the realistic scheduling workload passed 10 of 10 with its thresholds enforced. It is not repeated. Its limitations:

- **CPU variation:** 5 of 33 samples more than 5% from the median, with a maximum of 954 ms (+25%). The likely cause is thermal or background load on a fanless MacBook Air, but this is not established. It is recorded as a machine-condition anomaly. All 10 runs passed despite it, so it did not hide a failure;
- **disk values:** taken with the defective capture and not relied on. The IP-1 to IP-4 sessions (§4.2) measure disk latency with the corrected capture at their start and end, so no separate disk session is needed;
- **scope:** it is not full-scale benchmark qualification, which is deferred and non-blocking.

**Evidence kept.** The results directory `~/iok-perf/results/qualification-smoke-<UTC time>/` stays on the Mac unchanged, with all run logs, `calibration.csv`, `exit-status.csv`, `verdict.json` and the script copy. It holds synthetic data only. Optionally mark it and print the script copy's SHA-256 (compare it with the table below):

```bash
D=$(ls -d ~/iok-perf/results/qualification-smoke-* | tail -1); echo "$D"; shasum -a 256 "$D/perf-session.sh"; printf 'Preliminary performance evidence (initial release, Owner decision 2026-12-25). 10/10 runs passed. Formal qualification under the original policy FAILED (cpuOutsideFivePercent 5/33). Disk values from a defective capture, not relied on. Marked %s.\n' "$(date -u +%FT%TZ)" > "$D/PRELIMINARY.txt"
```

| Earlier script commit | Script SHA-256 (results directory's `perf-session.sh`)             |
| --------------------- | ------------------------------------------------------------------ |
| `309a2b6`             | `68145d39751ed8e5f388814746b24cac27db8b07edcbde91cca0aaa61b00bc4d` |
| `413a815`             | `84971c2ca259b1571911b255350f5cbe82d94b20aa307afbd4ef28d307bbb973` |
| `bbe5778`             | `78cdf6a3f0c37f3ad4486ae07d91d3ff564790c2a6727c234b238fee202eaecb` |

### 2.4 Install the verified script (and optional standalone disk calibration)

This installs the verified script used in §4.2. It also runs a 2-minute standalone disk calibration; that is optional, because every §4.2 session measures disk latency with the corrected capture anyway. To install without calibrating, leave out `GATE=disk-calibration bash "$F"` at the end.

**Pinned script version:**

- commit `3bed6ceda50f7252864d87951df29634677cc45e`;
- SHA-256 `0ca9a9a408e2b349db32103a9fafb0d1e59468b0e9408db76f07af49f562f2bb`.

The block:

1. refuses if `~/iok-hrms` has local changes;
2. fetches this PR's branch **without** switching away from `main`;
3. checks that the pinned commit exists and is part of that branch;
4. writes the script from that commit to a temporary file and compares its SHA-256 with the pinned value;
5. only if both match, saves it as `~/iok-perf/perf-session-<commit>.sh`, a new file name;
6. runs the disk calibration. If any check fails, it prints `STOPPED` and runs nothing.

The verification fetches the branch `docs/macbook-local-runbook`. It stays available after this PR is merged (branches are not deleted on merge); do not delete it until the performance work is finished.

```bash
C=3bed6ceda50f7252864d87951df29634677cc45e; H=0ca9a9a408e2b349db32103a9fafb0d1e59468b0e9408db76f07af49f562f2bb; F="$HOME/iok-perf/perf-session-$C.sh"; cd ~/iok-hrms && if [ -z "$(git status --porcelain)" ] && git fetch origin docs/macbook-local-runbook && git cat-file -e "${C}^{commit}" && git merge-base --is-ancestor "${C}" FETCH_HEAD && mkdir -p ~/iok-perf && git show "${C}:scripts/macbook-perf-session.sh" > "$F.tmp" && [ "$(shasum -a 256 "$F.tmp" | cut -d' ' -f1)" = "$H" ] && mv "$F.tmp" "$F"; then echo "VERIFIED commit $C sha256 $H"; GATE=disk-calibration bash "$F"; else rm -f "$F.tmp"; echo "STOPPED: verification failed; nothing was run"; fi
```

It measures fdatasync twice in `/tmp` and twice in PostgreSQL's `data_directory`, keeping each measurement's complete output. The last line is `DISK CALIBRATION PASSED` (four valid values) with any values above 1 ms listed as anomalies.

**Report:**

- the `VERIFIED` line and the last line;
- `verdict.json` (the `fsyncUs` values);
- `script_sha256` from `environment.txt`, which must equal the pinned value.

### 2.5 Full-scale benchmark qualification (deferred, non-blocking)

The complete `docs/perf/REFERENCE-MACHINE.md` procedure is not needed for the initial release. The original ≥ 50 person-days/second full-scale scheduling target is likewise **deferred, not passed**; it is reported beside the measured rate and is not an initial-release gate (Owner decision 2026-12-25). It will be reconsidered if the organization grows. When it is run, it uses `GATE=qualification-smoke bash "$F"`, and the Owner decides at that time how its calibration results are judged.

## 3. Isolated synthetic test databases (only what the gates need)

No application server, web app or user account is started; the tests start what they need themselves.

- **Isolated.** Both databases listen on `127.0.0.1` only.
- **Synthetic.** They hold only data that the tests generate.
- **Guarded.** The repository's test-database guard refuses anything that is not a local `*_test` database.

| Database                                                                        | Used by                                            | Started in |
| ------------------------------------------------------------------------------- | -------------------------------------------------- | ---------- |
| `iok_hrms_test` on port 5432 (`docker compose`, local-only default credentials) | Accuracy gate (§4.1) and the integration suite     | §3.1       |
| `iok_hrms_perf_test` on port 5439 (`iok-perf-pg`, disposable)                   | Performance gates (§4.2) and disk calibration (§2) | §2.2       |

### 3.1 Test database for the accuracy gate

```bash
cd ~/iok-hrms && cp -n .env.example .env; docker compose up -d db && until docker compose exec -T db pg_isready -U iok; do sleep 1; done
```

```bash
docker compose exec -T db psql -U iok -d postgres -Atc "select datname from pg_database where datname like 'iok_hrms_%' order by 1"
```

Expect `iok_hrms_dev` and `iok_hrms_test`. Only `iok_hrms_test` is used here.

### 3.2 Stop and clean up

```bash
docker compose stop db
```

The following deletes the local Docker volume, which holds only synthetic test data:

```bash
docker compose down -v
```

## 4. Initial-workforce accuracy and performance gates

Acceptance runs use the **release commit** the Owner names (the `main` commit to be deployed), shown below as `<release-commit>`.

### 4.1 Accuracy: golden attendance scenarios (about 10 minutes; any time)

This uses the local test database from §3.1 (`iok_hrms_test`). The test guard refuses anything that is not a local `*_test` database.

```bash
cd ~/iok-hrms && git fetch origin main && git checkout --detach <release-commit> && pnpm install --frozen-lockfile && pnpm prepare:codegen && git status --short
```

```bash
export DATABASE_URL=postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test && pnpm --filter @iok/api db:migrate:deploy:test && (cd apps/api && pnpm exec vitest run --config vitest.integration.config.ts test/golden-attendance.int-spec.ts)
```

Then, alone on the Mac, run the whole integration suite once. It takes longer:

```bash
pnpm test:integration
```

### 4.1a Focused early diagnostic: IP-1 and IP-2 (about 45 minutes; nothing else running)

An early warning before the release-commit runs, on a pinned diagnostic commit (PR #85 with PR #89 merged in). Investigation in this environment (PR #89) rated **IP-1 capture lock hold p95 ≤ 15 ms as marginal on the MacBook** (estimate 10–21 ms: a fixed cost of 17 sequential statements inside the capture transaction, estimated before PR #89 reduced them to 14) and **IP-2 as a likely pass** (preview estimate 5–10 s against 10 s; commit 8–13 s against 30 s). The database round trip on the Mac decides where in these ranges it lands, so it is recorded first. These runs are **diagnostic**: they do not count towards acceptance, which needs the release commit (§4.2). Thresholds are unchanged.

The diagnostic commit `029eeb3c16e487dae26447a69fbbdbef53a509d5` (branch `diag/ip12-macbook`, no pull request, never merged) is PR #85's head `b53aa54` merged with PR #89's head `c5da558`, so it measures the code as it is intended to ship. Checked in the development environment: clean install and code generation, typecheck, and one completed IP-1 run (diagnostic; timings from a shared loaded container are not reference results).

Prerequisites: §2.1 (prepared Mac), §2.2 (`iok-perf-pg` on 127.0.0.1:5439), nothing else running (stop the manual UAT stack if it was used), and the verified script from §2.4. If the script is not installed yet, this installs it without running the disk calibration (prints `VERIFIED` or `STOPPED`):

```bash
C=3bed6ceda50f7252864d87951df29634677cc45e; H=0ca9a9a408e2b349db32103a9fafb0d1e59468b0e9408db76f07af49f562f2bb; F="$HOME/iok-perf/perf-session-$C.sh"; cd ~/iok-hrms && if [ -z "$(git status --porcelain)" ] && git fetch origin docs/macbook-local-runbook && git cat-file -e "${C}^{commit}" && git merge-base --is-ancestor "${C}" FETCH_HEAD && mkdir -p ~/iok-perf && git show "${C}:scripts/macbook-perf-session.sh" > "$F.tmp" && [ "$(shasum -a 256 "$F.tmp" | cut -d' ' -f1)" = "$H" ] && mv "$F.tmp" "$F"; then echo "VERIFIED commit $C sha256 $H"; else rm -f "$F.tmp"; echo "STOPPED: verification failed; nothing was run"; fi
```

In a new Terminal window, set `F` and check its SHA-256 equals `0ca9a9a408e2b349db32103a9fafb0d1e59468b0e9408db76f07af49f562f2bb`:

```bash
F="$HOME/iok-perf/perf-session-3bed6ceda50f7252864d87951df29634677cc45e.sh"; shasum -a 256 "$F"
```

Check out the pinned diagnostic commit, fail closed (prints `STOPPED` and changes nothing if the branch does not point exactly at the commit or the tree is dirty):

```bash
C=029eeb3c16e487dae26447a69fbbdbef53a509d5; cd ~/iok-hrms && if [ -z "$(git status --porcelain)" ] && git fetch origin diag/ip12-macbook && [ "$(git rev-parse FETCH_HEAD)" = "$C" ] && git checkout --detach "$C"; then echo "CHECKED OUT $C"; else echo "STOPPED: verification failed; nothing was run"; fi
```

```bash
pnpm install --frozen-lockfile && pnpm prepare:codegen && git status --short && DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test pnpm db:deploy:test
```

`git status --short` must print nothing. Record the database round trip (about 10 seconds; report both numbers):

```bash
cd ~/iok-hrms/apps/api && DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test node -e "const pg=require('pg');(async()=>{const c=new pg.Client({connectionString:process.env.DATABASE_URL});await c.connect();for(let i=0;i<300;i++)await c.query('SELECT \$1::int',[1]);const x=[];for(let i=0;i<3000;i++){const t=performance.now();await c.query('SELECT \$1::int',[1]);x.push(performance.now()-t)}x.sort((a,b)=>a-b);console.log('db round trip ms: p50',x[1500].toFixed(3),'p95',x[2850].toFixed(3));await c.end()})()"; cd ~/iok-hrms
```

A p50 of about 0.15 ms or less points to the lower ends of the estimates; 0.3–0.5 ms makes an IP-1 lock-hold miss likely. Then run IP-1 and IP-2, 3 runs each (the defaults):

```bash
GATE=ip1-kiosk-burst CONFIG=vitest.perf-initial.config.ts SPEC=test/initial-workforce/ip1-kiosk-burst.initial-perf-spec.ts bash "$F"
```

```bash
GATE=ip2-recalculation CONFIG=vitest.perf-initial.config.ts SPEC=test/initial-workforce/ip2-recalculation.initial-perf-spec.ts bash "$F"
```

```bash
grep -H -E '"passed"|"anomalies"' ~/iok-perf/results/ip[12]-*/verdict.json; cd ~/iok-hrms && git checkout main
```

**Report:** the round-trip line, the `grep` output, and each session's `verdict.json`, `environment.txt` and run logs (results directories). A miss is reported as a miss; the session is not repeated until it passes.

**zsh (the macOS default shell).** The install and extraction lines write `"${C}:scripts/macbook-perf-session.sh"` and `"${C}^{commit}"` with braces. Without them, zsh reads `$C:s…` as a history modifier on `$C`, so `git show` prints the commit and patch instead of the script blob. The SHA-256 check then fails and the line prints `STOPPED` without running anything (Owner report 2026-12-25: a 12,060-byte file was refused). With braces the line extracts blob `2180300975de72177eaaf086c84fbbfad13cc9a4` with the pinned SHA-256 in both zsh and bash; checked locally in zsh 5 and bash 5 against a scratch clone (2026-12-25). No guard was changed.

#### Recorded result (Owner, 2026-12-25): diagnostic only

**Diagnostic evidence, not initial-release acceptance.** It does not count towards §4.2, marks no gate as passed (nor the deferred full-scale qualification), and changes no threshold. Pinned diagnostic commit `029eeb3c16e487dae26447a69fbbdbef53a509d5`; script commit `3bed6ceda50f7252864d87951df29634677cc45e`, SHA-256 `0ca9a9a408e2b349db32103a9fafb0d1e59468b0e9408db76f07af49f562f2bb`; timing mode enforce; no uncommitted changes. Machine: Mac15,12, Apple M3 (4 performance + 4 efficiency cores), 24 GiB, macOS 26.5.2, Docker 6 CPUs and about 11.67 GiB, PostgreSQL 17.11 aarch64, Node 24.22.2.

| Item                              | Result                                                                                                                                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database round trip               | p50 0.319 ms, p95 0.384 ms                                                                                                                                                                                                                |
| IP-1 (session `20261225T205851Z`) | `passed: true`: 3/3 runs, 9/9 tests, 21/21 timing assertions. Person-lock hold p95 6.3, 7.5 and 6.3 ms (limit 15 ms). Anomaly `cpuOutsideFivePercent` (below)                                                                             |
| IP-2 (session `20261225T210730Z`) | `passed: true`: 3/3 runs, 3/3 tests, 18/18 timing assertions. Preview 4075.3, 4201.0 and 4101.5 ms (limit 10 s); commit to fully re-derived 6325.4, 6532.9 and 6570.4 ms (limit 30 s); 2811 Person-day checks, 0 mismatches. No anomalies |
| Conditions (both sessions)        | fdatasync 58–71 µs (limit 1 ms); no sleep; AC power at start and end; no thermal or performance warning recorded at start or end                                                                                                          |

The round trip (0.319 ms) was in the range that made an IP-1 lock-hold miss likely before PR #89; the measured hold (at most 7.5 ms) is well inside the limit with PR #89's changes.

**IP-1 CPU anomaly: reviewed, non-blocking for this diagnostic (independent review, 2026-12-25).**

- **Arithmetic confirmed.** Session median 763 ms (12 samples); ±5% band 724.85–801.15 ms. Two samples fall outside, both at the calibration point immediately before run 3: 1000 ms (+31.1%) and 846 ms (+10.9%). The first sample at that point (782 ms) and all others are inside, including the three after run 3 (761, 774, 763 ms) and all 12 IP-2 samples about 4–12 minutes later (738–780 ms).
- **No effect on results.** All 21 IP-1 timing assertions passed. Run 3's lock-hold p95 (6.3 ms, by the reported run order) was no higher than the other runs'. Run 2, with the fastest calibration samples, had the highest hold (7.5 ms), so lock-hold variation did not follow CPU calibration here. A slowdown could only have made run 3 slower, so it cannot have hidden or explained a failure.
- **Interpretation.** A transient slowdown that was already recovering (1000, then 846 ms), cause unconfirmed. The thermal check covers the start and end only, and other background load (for example Spotlight, backups, updates) was not captured, so a transient cause between them is not excluded.
- **Not a one-off on this machine.** The qualification session (§2.3) also had intermittent outliers (5 of 33, maximum 954 ms). This is recorded, not a gate.
- **Governance.** CPU calibration is recorded, not a gate, for initial-release acceptance (REFERENCE-MACHINE.md §0; INITIAL-WORKFORCE-ACCEPTANCE.md). An anomaly is investigated when it may explain a result; here no result was missed. Calibration is never used to choose, drop or rerun gate runs, so **no repeat run is required**. This review does not carry over: each release-commit session (§4.2) records and reviews its own conditions.

### 4.2 Performance: IP-1 to IP-4 (initial-release acceptance; nothing else running)

**Rules:**

- realistic workload: 15 employees and 3 kiosks;
- IP-1 to IP-3: **3 consecutive runs** each, all passing;
- IP-4: **one 30-minute** sustained session;
- existing thresholds are enforced;
- every run and every miss is recorded. A failed run is reported and investigated; the session is not simply repeated until it passes. Acceptance is the Owner's decision.

**Before you start:**

- stop the accuracy test database first (§3.2);
- prepare the Mac as in §2.1;
- use the verified script from §2.4 unchanged. In a new Terminal window, set `F` first and check its SHA-256 equals the pinned value: `F="$HOME/iok-perf/perf-session-3bed6ceda50f7252864d87951df29634677cc45e.sh"; shasum -a 256 "$F"`;
- the script refuses local changes in `~/iok-hrms`, so `git status --short` must print nothing after `pnpm prepare:codegen`.

```bash
cd ~/iok-hrms && git fetch origin main && git checkout --detach <release-commit> && pnpm install --frozen-lockfile && pnpm prepare:codegen && git status --short
```

The release commit may add migrations, so apply them to the disposable performance database:

```bash
DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test pnpm db:deploy:test && ls apps/api/test/initial-workforce/
```

Each spec gets its own session and results directory. A failing session does not stop the next one. The file names start with `ip1`, `ip2`, `ip3` and `ip4`.

```bash
for f in apps/api/test/initial-workforce/ip[123]-*.initial-perf-spec.ts; do GATE=$(basename "$f" .initial-perf-spec.ts) CONFIG=vitest.perf-initial.config.ts SPEC="test/initial-workforce/$(basename "$f")" bash "$F"; done
```

```bash
for f in apps/api/test/initial-workforce/ip4-*.initial-perf-spec.ts; do GATE=$(basename "$f" .initial-perf-spec.ts) CONFIG=vitest.perf-initial.config.ts SPEC="test/initial-workforce/$(basename "$f")" bash "$F"; done
```

**Scheduling smoke on the release commit (required; Owner decision 2026-12-25).** 3 consecutive runs of the CI scheduling smoke on the exact release commit, about 30 minutes. This replaces neither the original ≥ 50 person-days/second full-scale target nor full-scale qualification: those are **deferred, not passed** (§2.5).

In the same checkout of the release commit as above, run:

```bash
GATE=scheduling-smoke bash "$F"
```

```bash
grep -H -E '"passed"|"anomalies"' ~/iok-perf/results/*/verdict.json
```

**Report:** the `grep` output, each session's `verdict.json` and `environment.txt`, the results directories, and any anomalies.

The script accepts only `GATE=<file name without .initial-perf-spec.ts>` starting with `ip1-` to `ip4-`, `CONFIG=vitest.perf-initial.config.ts`, the matching `SPEC`, 3 runs for IP-1 to IP-3 and 1 run for IP-4 (the defaults), and `IOK_PERF_SUSTAINED_MINUTES` unset or 30. If the initial-workforce PR changes a configuration or file name, the script needs an update and a new pinned commit and SHA-256 here.

### 4.3 Cleanup after all performance work

```bash
docker rm -f iok-perf-pg
```

Keep `~/iok-perf/results/`. It holds synthetic results only and is the evidence for §2 and §4.2.

## 5. Suggested order

| When                                 | What                                                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Done**                             | §2.3 10-run scheduling session: preliminary evidence; formal qualification failed on CPU variation                                               |
| **Now (early warning)**              | §4.1a focused IP-1 and IP-2 diagnostic on the pinned diagnostic commit 029eeb3 (PR #85 + PR #89; diagnostic only)                                |
| **Once the release commit is named** | §2.4 install the verified script; §3.1 and §4.1 accuracy gate; then §4.2 IP-1 to IP-3 (3 runs each) and one 30-minute IP-4, nothing else running |

Tablets: Railway HTTPS acceptance only, after the Owner's separate expenditure and deployment authorization (see "Out of scope: tablets" above).
