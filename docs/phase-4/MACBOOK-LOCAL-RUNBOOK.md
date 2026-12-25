# MacBook (Apple M3, 24 GB) local runbook: verification, qualification and initial-workforce gates

**Status:** prepared 2026-12-25 for the Owner's MacBook, the nominated reference-machine candidate. It replaces the separate Windows PC for this purpose. Everything here is local, synthetic and $0:

- no deployment, no paid service, no real employee data;
- results are **local results**, never CI.

**Steps, in order:**

- §1 checks Docker and the toolchain.
- §2 qualifies the machine.
- §3 starts the isolated synthetic test databases that the gates need.
- §4 runs the initial-workforce accuracy and performance gates once their branches exist.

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

If it is set to `linux/amd64`, run `unset DOCKER_DEFAULT_PLATFORM` and remove it from `~/.zshrc`. The qualification script records the actual allocation in `environment.txt`.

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

## 2. Reference-machine qualification (about 1.5 hours; nothing else running)

The binding procedure is [`docs/perf/REFERENCE-MACHINE.md`](../perf/REFERENCE-MACHINE.md) §2–§3. This section is that procedure for macOS, in one script: [`scripts/macbook-perf-session.sh`](../../scripts/macbook-perf-session.sh).

**What qualifies a session.** The script's final verdict requires **all** of these; any one missing makes the session **not qualifying**:

| Check                        | Required                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| CPU calibration samples      | exactly **33** (3 before each of the 10 runs and 3 after the last)                                   |
| CPU stability                | every sample within **±5%** of the session median                                                    |
| fdatasync in `/tmp`          | exactly **2** samples (start and end), each ≤ **1000 µs** (the existing measurement, for comparison) |
| fdatasync in PostgreSQL data | exactly **2** samples (start and end) on the actual `data_directory` filesystem, each ≤ **1000 µs**  |
| Smoke runs recorded          | exactly **10**, numbered 1–10 in order                                                               |
| Smoke run exit status        | **0** for all 10, and the run's log written completely (`tee` exit 0)                                |
| Smoke run logs               | all 10 logs show only passed test files and tests, none failed                                       |

The session runs the CI scheduling smoke (`test/scheduling-performance.perf-spec.ts`) 10 times between calibration points. It never stops early: every run and every status is recorded. Acceptance sessions (§4.2) use the same script and qualify themselves the same way.

**What the script does not do.** It installs nothing, creates or migrates no database and deletes nothing. It reads the existing `iok-perf-pg` container, refuses to start if the container is not running, if `PERF_TIMING_MODE` is set to anything but `enforce` (diagnostic mode is CI-only), if the repository's test-database guard fails, or if Docker has less than 4 CPUs or 6 GiB.

**Where results go.** Every attempt gets its own directory, `~/iok-perf/results/qualification-smoke-<UTC time>/`, outside the repository. Nothing is overwritten. Each directory holds:

- `environment.txt`: commit, macOS, model, CPU, memory, Node, pnpm, the actual Docker allocation, running containers, PostgreSQL version and architecture, `data_directory`, power and thermal state;
- `calibration.csv`, `exit-status.csv` (run, test exit status, log-write status), `guard.log` and the 10 run logs;
- the complete `pg_test_fsync` output of each of the 4 storage measurements (`pg_test_fsync-<start|end>-<tmp|pgdata>.log`, also combined in `pg_test_fsync.log`). Each measurement runs to completion before its value is read; a failed run, an unreadable value or a test file left behind is recorded as `FAILED` and the session does not qualify (`invalidCalibrationValues`);
- `verdict.json` with each check's value, requirement and result;
- a copy of the script that produced them.

**Thermal note.** `Mac15,12` is a fanless 13-inch MacBook Air. It may slow down under sustained load. The calibration detects this; nothing needs to be guessed.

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

### 2.3 Continuation block: run the qualification session

For the existing setup: `main` checked out in `~/iok-hrms`, dependencies installed, `iok-perf-pg` running on port 5439 and migrated. Paste this one block into Terminal (zsh is fine). It:

- fetches this PR's branch **without** switching away from `main`;
- copies the script to `~/iok-perf/perf-session.sh` and prints its SHA-256;
- runs the session with bash.

```bash
cd ~/iok-hrms && git status --short && git rev-parse --short HEAD && git fetch origin docs/macbook-local-runbook && mkdir -p ~/iok-perf && git show FETCH_HEAD:scripts/macbook-perf-session.sh > ~/iok-perf/perf-session.sh && shasum -a 256 ~/iok-perf/perf-session.sh && bash ~/iok-perf/perf-session.sh
```

Before the session starts, the block prints:

- `git status --short`: expect nothing;
- the commit: expect `0938627` or the current `main`.

The session then prints the results directory and the environment record. The last line is either **`SESSION QUALIFIES`** or **`SESSION DOES NOT QUALIFY`**, preceded by the full `verdict.json`.

**Results to report:**

- the final line and the `checks` block of `verdict.json`;
- the results directory name and `environment.txt`;
- the script's SHA-256 as printed;
- whether the Mac was touched or anything else ran.

**If it does not qualify:**

- `verdict.json` names the failing check. For example, `cpuOutsideFivePercent` with the maximum CPU time drifting upwards suggests thermal throttling;
- repeat the same block once (a new directory is created; the first attempt is kept);
- report both sessions. Neither is discarded.

Keep `iok-perf-pg` for §4.2.

## 3. Isolated synthetic test databases (only what the gates need)

No application server, web app or user account is started; the tests start what they need themselves.

- **Isolated.** Both databases listen on `127.0.0.1` only.
- **Synthetic.** They hold only data that the tests generate.
- **Guarded.** The repository's test-database guard refuses anything that is not a local `*_test` database.

| Database                                                                        | Used by                                         | Started in |
| ------------------------------------------------------------------------------- | ----------------------------------------------- | ---------- |
| `iok_hrms_test` on port 5432 (`docker compose`, local-only default credentials) | Accuracy gate (§4.1) and the integration suite  | §3.1       |
| `iok_hrms_perf_test` on port 5439 (`iok-perf-pg`, disposable)                   | Performance gates (§4.2) and qualification (§2) | §2.2       |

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

## 4. Initial-workforce accuracy and performance gates (when their branches are ready)

The tests are being written now. Their Draft PRs will be reported as soon as each is ready. Until then the branch names below are the **expected** names. Use the names given in the PR report if they differ.

### 4.1 Accuracy: golden attendance scenarios (about 10 minutes; any time)

This uses the local test database from §3.1 (`iok_hrms_test`). The test guard refuses anything that is not a local `*_test` database.

```bash
cd ~/iok-hrms && git fetch origin test/golden-attendance-scenarios && git checkout test/golden-attendance-scenarios && pnpm install --frozen-lockfile && pnpm prepare:codegen
```

```bash
export DATABASE_URL=postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test && pnpm --filter @iok/api db:migrate:deploy:test && (cd apps/api && pnpm exec vitest run --config vitest.integration.config.ts test/golden-attendance.int-spec.ts)
```

Then, alone on the Mac, run the whole integration suite once. It takes longer:

```bash
pnpm test:integration
```

### 4.2 Performance: IP-1 to IP-4 (a qualified session; nothing else running)

**Rules:**

- IP-1 to IP-3: 10 of 10 runs each;
- IP-4: 2 runs;
- every run and every miss is recorded. Acceptance is the Owner's decision.

**Before you start:**

- stop the accuracy test database first (§3.2);
- prepare the Mac as in §2.1;
- `~/iok-perf/perf-session.sh` from §2.3 is used unchanged.

```bash
cd ~/iok-hrms && git fetch origin test/initial-workforce-acceptance && git checkout test/initial-workforce-acceptance && pnpm install --frozen-lockfile && pnpm prepare:codegen
```

The branch may add migrations, so apply them to the disposable performance database:

```bash
DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test pnpm db:deploy:test && ls apps/api/test/initial-workforce/
```

Each spec gets its own session, with the same checks as §2 for its run count: 3 × (runs + 1) CPU samples, 2 + 2 fdatasync samples, every run recorded, exit 0 and a passing log. A failing session does not stop the next one. The script refuses diagnostic timing mode (`PERF_TIMING_MODE` must be unset) and a shortened IP-4 (`IOK_PERF_SUSTAINED_MINUTES` must be unset or 120), so each IP-4 run lasts about 2 hours plus seeding. The file names start with `ip1`, `ip2`, `ip3` and `ip4`.

```bash
for f in apps/api/test/initial-workforce/ip[123]-*.initial-perf-spec.ts; do GATE=$(basename "$f" .initial-perf-spec.ts) CONFIG=vitest.perf-initial.config.ts SPEC="test/initial-workforce/$(basename "$f")" RUNS=10 bash ~/iok-perf/perf-session.sh; done
```

```bash
for f in apps/api/test/initial-workforce/ip4-*.initial-perf-spec.ts; do GATE=$(basename "$f" .initial-perf-spec.ts) CONFIG=vitest.perf-initial.config.ts SPEC="test/initial-workforce/$(basename "$f")" RUNS=2 bash ~/iok-perf/perf-session.sh; done
```

```bash
grep -H '"qualifies"' ~/iok-perf/results/ip*/verdict.json
```

**Rules:** IP-1 to IP-3 need 10 of 10 runs each and IP-4 needs 2, each in a qualifying session. Every run and every miss is recorded. Acceptance is the Owner's decision.

**Report:** the `grep` output, each session's `verdict.json` and `environment.txt`, and the results directories.

The PR for the initial-workforce tests explains each spec's thresholds and its own runbook details. If the configuration name or file names differ from this section, the PR's runbook takes precedence.

### 4.3 Cleanup after all performance work

```bash
docker rm -f iok-perf-pg
```

Keep `~/iok-perf/results/`. It holds synthetic results only and is the evidence for §2 and §4.2.

## 5. Suggested timing (earliest possible)

| When                                     | What                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Now**                                  | §2.3 qualification (about 1.5 h, Mac untouched); §1 is already done                                     |
| **As soon as the test PRs are reported** | §3.1 and §4.1 accuracy gate; then §4.2 IP-1 to IP-4, each a qualified session with nothing else running |

Tablets: Railway HTTPS acceptance only, after the Owner's separate expenditure and deployment authorization (see "Out of scope: tablets" above).
