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

### 1.3 Docker Desktop resources

Open Docker Desktop → **Settings → Resources** and set:

- CPU limit **6**;
- memory **8 GB**;
- swap **1 GB**;
- disk at least **64 GB**.

Then **Apply & restart**. Leave Rosetta emulation as it is: nothing here uses it.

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
- `CPUs=6`;
- memory about 8 GB (about 8,000,000,000 bytes);
- `DOCKER_DEFAULT_PLATFORM=unset`.

If it is set to `linux/amd64`, run `unset DOCKER_DEFAULT_PLATFORM` and remove it from `~/.zshrc`.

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

## 2. Reference-machine qualification (about 1–2 hours; nothing else running)

The binding procedure is [`docs/perf/REFERENCE-MACHINE.md`](../perf/REFERENCE-MACHINE.md) §2–§3. This section is that procedure for macOS.

**What qualifies a session:**

- the CPU benchmark stays within ±5% of the session median;
- fdatasync is ≤ 1 ms;
- the machine is on mains power with no competing load.

The qualification session runs the CI scheduling smoke 10 times between calibration points. That shows whether this MacBook stays stable under representative load. Acceptance sessions (§5) qualify themselves the same way.

**Thermal note.**

- A fanless MacBook Air may slow down under sustained load. The calibration detects this; nothing needs to be guessed.
- `Mac15,12` or `Mac15,13` in the first command below is an Air. `Mac15,3` is a 14-inch Pro.

### 2.1 Prepare the Mac

1. Plug in the charger.
2. Set **System Settings → Battery → Low Power Mode** to **Never**.
3. Quit every other app, including browsers, Slack, Dropbox/iCloud sync windows and IDEs.
4. Keep Docker Desktop open.
5. Do not use the Mac during the run.

```bash
sysctl -n hw.model machdep.cpu.brand_string hw.ncpu hw.perflevel0.physicalcpu hw.perflevel1.physicalcpu hw.memsize
```

```bash
pmset -g batt | head -2; pmset -g | grep -E 'lowpowermode|powermode'; diskutil info / | grep -E 'Solid State|Protocol'; tmutil status | grep Running
```

Expect:

- `AC Power`;
- `lowpowermode 0`;
- `Solid State: Yes`;
- `Running = 0` (no Time Machine backup in progress).

### 2.2 Switch to bash and keep the Mac awake

The recording helpers use bash features. macOS's built-in bash 3.2 is enough.

```bash
cd ~/iok-hrms && bash
```

```bash
caffeinate -dimsu -w $$ &
```

### 2.3 Record the environment

```bash
mkdir -p perf-results && { date -u; git rev-parse HEAD; sw_vers; sysctl -n hw.model machdep.cpu.brand_string hw.ncpu hw.perflevel0.physicalcpu hw.perflevel1.physicalcpu hw.memsize; node -p "process.version+' '+process.arch"; pnpm --version; docker version --format 'docker {{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'; docker info --format 'docker CPUs={{.NCPU}} memoryBytes={{.MemTotal}}'; docker image inspect postgres:17-alpine --format 'postgres image {{.Os}}/{{.Architecture}}'; pmset -g batt | head -2; diskutil info / | grep -E 'Solid State|Protocol'; } > perf-results/environment.txt; cat perf-results/environment.txt
```

### 2.4 Disposable performance database (localhost only, synthetic)

```bash
docker run -d --name iok-perf-pg -e POSTGRES_USER=iok -e POSTGRES_PASSWORD=perf_local_only -p 127.0.0.1:5439:5432 postgres:17-alpine
```

```bash
until docker exec iok-perf-pg pg_isready -U iok; do sleep 1; done; docker exec iok-perf-pg createdb -U iok iok_hrms_perf_test
```

```bash
export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test && pnpm prepare:codegen && pnpm db:deploy:test
```

`perf_local_only` is a throwaway local value from REFERENCE-MACHINE.md. It protects nothing real.

### 2.5 Recording helpers

These are from REFERENCE-MACHINE.md §3 steps 4–5, unchanged. Paste them as one block.

```bash
set -o pipefail
export OUT="$PWD/perf-results"
mkdir -p "$OUT"
cpu_ms() {
  node -e "const c=require('node:crypto');let h=Buffer.alloc(32);const t=process.hrtime.bigint();for(let i=0;i<1e6;i++)h=c.createHash('sha256').update(h).digest();const a=Array.from({length:1e6},(_,i)=>(i*2654435761)%1000003);a.sort((x,y)=>x-y);console.log(Math.round(Number(process.hrtime.bigint()-t)/1e6))"
}
calibrate_cpu() {
  for s in 1 2 3; do
    echo "$(date -u +%FT%TZ),$1,$2,cpu_ms,$s,$(cpu_ms)" >> "$OUT/calibration.csv"
  done
}
calibrate_fsync() {
  us=$(docker exec iok-perf-pg sh -c 'cd /tmp && pg_test_fsync -s 2' | awk '/^ +fdatasync/ {print $(NF-1); exit}')
  echo "$(date -u +%FT%TZ),$1,$2,fsync_us,1,${us:-MISSING}" >> "$OUT/calibration.csv"
}
run_gate() {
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
gate_verdict() {
  awk -F, -v n="$1" '$2==n{c++; if($4!=0)f++} END{printf "%s: runs=%d failed=%d\n", n, c, f; exit !(c==10 && f==0)}' "$OUT/exit-status.csv"
}
evaluate_calibration() {
  node -e "
  const r=require('fs').readFileSync(process.env.OUT+'/calibration.csv','utf8').trim().split('\\n').map(l=>l.split(','));
  const cpu=r.filter(x=>x[3]==='cpu_ms').map(x=>+x[5]), fs=r.filter(x=>x[3]==='fsync_us').map(x=>+x[5]);
  const s=[...cpu].sort((a,b)=>a-b), n=s.length, med=n%2?s[(n-1)/2]:(s[n/2-1]+s[n/2])/2;
  const out=cpu.filter(v=>!(Math.abs(v-med)<=0.05*med)), slow=fs.filter(v=>!(v<=1000));
  console.log(JSON.stringify({cpuSamples:n,median:med,min:s[0],max:s[n-1],outsideFivePercent:out.length,fsyncSamples:fs.length,fsyncOver1ms:slow.length}));
  process.exit(out.length||slow.length||!n||!fs.length?1:0)"
}
```

### 2.6 Qualification session

```bash
run_gate qualification-smoke test/scheduling-performance.perf-spec.ts
```

```bash
gate_verdict qualification-smoke; evaluate_calibration && echo "SESSION QUALIFIES" || echo "SESSION DOES NOT QUALIFY"
```

**Record:** keep `perf-results/` (environment, `calibration.csv`, `exit-status.csv` and every log). It contains synthetic data only.

**Results to report:**

- the two printed lines;
- `perf-results/environment.txt`;
- whether the Mac was touched or anything else ran.

**If it does not qualify:**

- note why (for example, maximum CPU time drifting upwards means thermal throttling);
- repeat once with the lid open on a hard surface;
- report both sessions. Neither is discarded.

Keep `iok-perf-pg` for §4.2. Leave bash with `exit` when finished.

## 3. Isolated synthetic test databases (only what the gates need)

No application server, web app or user account is started; the tests start what they need themselves.

- **Isolated.** Both databases listen on `127.0.0.1` only.
- **Synthetic.** They hold only data that the tests generate.
- **Guarded.** The repository's test-database guard refuses anything that is not a local `*_test` database.

| Database                                                                        | Used by                                         | Started in |
| ------------------------------------------------------------------------------- | ----------------------------------------------- | ---------- |
| `iok_hrms_test` on port 5432 (`docker compose`, local-only default credentials) | Accuracy gate (§4.1) and the integration suite  | §3.1       |
| `iok_hrms_perf_test` on port 5439 (`iok-perf-pg`, disposable)                   | Performance gates (§4.2) and qualification (§2) | §2.4       |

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
- open bash with the §2.5 helpers pasted in.

```bash
cd ~/iok-hrms && git fetch origin test/initial-workforce-acceptance && git checkout test/initial-workforce-acceptance && pnpm install --frozen-lockfile && pnpm prepare:codegen
```

```bash
caffeinate -dimsu -w $$ & export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test && pnpm db:deploy:test && ls apps/api/test/initial-workforce/
```

Paste these two helpers. They follow the same capture rules as `run_gate`, with the initial-workforce configuration and a run count.

```bash
run_initial() {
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
initial_verdict() {
  awk -F, -v n="$1" -v want="$2" '$2==n{c++; if($4!=0)f++} END{printf "%s: runs=%d failed=%d\n", n, c, f; exit !(c==want && f==0)}' "$OUT/exit-status.csv"
}
```

Run each spec that the `ls` listed. Its file names start with `ip1`, `ip2`, `ip3` and `ip4`.

```bash
for f in apps/api/test/initial-workforce/ip[123]-*.initial-perf-spec.ts; do n=$(basename "$f" .initial-perf-spec.ts); run_initial "$n" "test/initial-workforce/$(basename "$f")" 10; done
```

```bash
for f in apps/api/test/initial-workforce/ip4-*.initial-perf-spec.ts; do n=$(basename "$f" .initial-perf-spec.ts); run_initial "$n" "test/initial-workforce/$(basename "$f")" 2; done
```

```bash
for f in apps/api/test/initial-workforce/ip[123]-*.initial-perf-spec.ts; do initial_verdict "$(basename "$f" .initial-perf-spec.ts)" 10; done; for f in apps/api/test/initial-workforce/ip4-*.initial-perf-spec.ts; do initial_verdict "$(basename "$f" .initial-perf-spec.ts)" 2; done; evaluate_calibration && echo "SESSION QUALIFIES" || echo "SESSION DOES NOT QUALIFY"
```

**Report:**

- the verdict lines;
- the calibration line;
- `perf-results/` (environment, CSVs and logs).

The PR for the initial-workforce tests explains each spec's thresholds and its own runbook details. If they differ from this section, the PR's runbook takes precedence.

### 4.3 Cleanup after all performance work

```bash
docker rm -f iok-perf-pg
```

## 5. Suggested timing (earliest possible)

| When                                     | What                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Now**                                  | §1 (20 min); then §2 qualification (1–2 h, Mac untouched)                                               |
| **As soon as the test PRs are reported** | §3.1 and §4.1 accuracy gate; then §4.2 IP-1 to IP-4, each a qualified session with nothing else running |

Tablets: Railway HTTPS acceptance only, after the Owner's separate expenditure and deployment authorization (see "Out of scope: tablets" above).
