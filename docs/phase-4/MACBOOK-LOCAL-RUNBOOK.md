# MacBook (Apple M3, 24 GB) local runbook: verification, qualification, local stack and tablets

**Status:** prepared 2026-12-25 for the Owner's MacBook, the nominated reference-machine candidate. It replaces the separate Windows PC for this purpose. Everything here is local, synthetic and $0:

- no deployment, no paid service, no real employee data;
- results are **local results**, never CI.

**Steps, in order:**

- §1 checks Docker and the toolchain.
- §2 qualifies the machine.
- §3 starts the local stack with synthetic data.
- §4 tests both tablets against the MacBook over Wi-Fi.
- §5 runs the initial-workforce tests once their branches exist.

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
lsof -nP -iTCP:5432 -iTCP:5439 -iTCP:3000 -iTCP:3001 -sTCP:LISTEN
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

Keep `iok-perf-pg` for §5. Leave bash with `exit` when finished.

## 3. Local HRMS stack with synthetic data

This uses the B2 branch (main plus the kiosk storage-persistence and screen wake-lock changes, Draft and unreviewed). The tablets then test that code.

**Data:**

- Use invented names, `@example.test` email addresses and attendance numbers from 9001 upwards. Never use a real person.
- PINs are test PINs used only here.

### 3.1 Database and configuration

```bash
cd ~/iok-hrms && git fetch origin feat/kiosk-tablet-reliability && git checkout feat/kiosk-tablet-reliability && pnpm install --frozen-lockfile
```

```bash
cp -n .env.example .env; docker compose up -d db && until docker compose exec -T db pg_isready -U iok; do sleep 1; done
```

```bash
cp -n apps/api/.env.example apps/api/.env; chmod 600 apps/api/.env; MACIP=$(ipconfig getifaddr en0); echo "MacBook Wi-Fi address: $MACIP"
```

Write the local keys and settings into `apps/api/.env`. The values are generated locally and are not printed:

- a fresh `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER`, kept if already set;
- the API listening on this Mac only;
- the two browser origins the API accepts: this Mac and the tablets.

```bash
MACIP="$MACIP" node -e '
const fs=require("fs"),c=require("crypto"),f="apps/api/.env";
let s=fs.readFileSync(f,"utf8");
const key=()=>c.randomBytes(32).toString("base64");
const set=(n,v)=>{const r=new RegExp("^"+n+"=.*$","m");s=r.test(s)?s.replace(r,n+"="+v):s.trimEnd()+"\n"+n+"="+v+"\n";};
if(!/^MFA_ENCRYPTION_KEY=.+$/m.test(s))set("MFA_ENCRYPTION_KEY",key());
if(!/^KIOSK_PIN_PEPPER=.+$/m.test(s))set("KIOSK_PIN_PEPPER",key());
set("HOST","127.0.0.1");
set("ALLOWED_ORIGINS","http://localhost:3000,http://"+process.env.MACIP+":3000");
fs.writeFileSync(f,s,{mode:0o600});
console.log("apps/api/.env updated (values not shown)");'
```

```bash
pnpm db:deploy && pnpm build
```

### 3.2 Start the API and the web app (two Terminal windows)

**Terminal A: API.** It listens on 127.0.0.1:3001 only, so it is not reachable from the network.

```bash
cd ~/iok-hrms && pnpm dev:api
```

**Terminal B: web app.** This is the production build. It listens on the Wi-Fi network so the tablets can reach it.

```bash
cd ~/iok-hrms/apps/web && API_INTERNAL_URL=http://127.0.0.1:3001 WEB_TRUSTED_PROXY_HOPS=0 NEXT_TELEMETRY_DISABLED=1 pnpm exec next start --port 3000 --hostname 0.0.0.0
```

If macOS asks whether `node` may accept incoming connections, choose **Allow**.

**Terminal C: checks.**

```bash
cd ~/iok-hrms && MACIP=$(ipconfig getifaddr en0); curl -s http://127.0.0.1:3001/api/v1/health/ready; echo; curl -s -o /dev/null -w 'web %{http_code}\n' "http://$MACIP:3000/login"
```

Expect `{"status":"ok"...}` and `web 200`.

### 3.3 Synthetic Owner

```bash
pnpm --filter @iok/api cli bootstrap-owner --email owner1@example.test --name "Synthetic Owner One" --operator "Local Operator"
```

Then:

1. Open the printed link **on the MacBook** (it starts with `http://localhost:3000`).
2. Choose a new local-only password.
3. Sign in and enroll your authenticator app. Name the entry so it is clearly the local test, and delete it after testing.
4. Store the recovery codes as test material only.

### 3.4 Synthetic data (this also rehearses the December 30 data entry)

As the synthetic Owner, in the web app on the MacBook:

1. **Programs.** Create two test Programs, for example `Foundation (TEST)` and `School (TEST)`.
2. **People.** Create 4 synthetic Persons with employee or attendance numbers 9001–9004. Give one of them assignments in both Programs.
3. **Account.** Invite one synthetic Employee (`employee1@example.test`) and link their account to their Person with the existing linking.
4. **Assignments and schedules.** Add assignments, then publish schedules for today and the next 7 days.
5. **Policy.** Save the attendance policy and binding **today**. A policy takes effect from tomorrow at the earliest (P4-D34), so starting today makes full timesheets testable tomorrow.
6. **Kiosks.** **Register a kiosk device** twice: `Tablet 1 (TEST)` and `Tablet 2 (TEST)`.
7. **PINs.** Choose **Issue a PIN** for each synthetic Person, and note the test PINs on paper.

Record anything that is confusing or slow. Those notes feed the December 30 data entry.

### 3.5 Stop, restart and clean up

- **Stop:** press Ctrl-C in Terminals A and B, then run `docker compose stop db`. Start again with §3.2.
- **Wipe all local synthetic data:** run `docker compose down -v`. This deletes only the local Docker volume.

## 4. Both Samsung tablets against the MacBook (no USB, no ADB, no local HTTPS)

**Why a Chrome flag is needed.**

- The kiosk signs every request with a device key using the browser's cryptography (WebCrypto). Browsers allow that only on a secure (HTTPS) page.
- Plain `http://<MacBook address>:3000` is not secure. Without the flag the kiosk shows "The kiosk needs a secure (HTTPS) page…".
- Chrome's flag "Insecure origins treated as secure" marks **only the MacBook's address** as secure on that tablet. That enables:
  - the cryptography;
  - storage persistence;
  - the screen wake lock.

**Limits of this local test.**

- It is an **early functional test**. It does not replace the HTTPS acceptance on the Railway deployment ([`KIOSK-TABLET-VERIFICATION.md`](KIOSK-TABLET-VERIFICATION.md) on the B2 branch). That acceptance remains binding.
- T12 (network flagging) needs IOK's public addresses and is done only on Railway.

### 4.1 Each tablet

1. Connect the tablet to the **same Wi-Fi as the MacBook**. Not a guest network: guest networks often block device-to-device traffic.
2. Update Chrome from the Play Store.
3. In Chrome, open `chrome://flags`, search **insecure origins treated as secure**, and set it to **Enabled**.
4. In its text box, enter exactly `http://<MacBook address>:3000`, using the address printed in §3.1 (for example `http://192.168.1.23:3000`).
5. Tap **Relaunch**.
6. Open `http://<MacBook address>:3000/kiosk`. The kiosk shows **Set up this attendance kiosk**, not the HTTPS warning.
7. Apply the tablet setup in KIOSK-TABLET-VERIFICATION.md ("Tablet setup"): auto time (America/Toronto), screen-lock PIN, battery saver off, longest screen timeout, and pin Chrome with "Ask for PIN before unpinning".

**If the MacBook's address changes** (a new network or a restarted router):

- rerun §3.1 from the `cp -n apps/api/.env.example` line to the end;
- restart Terminal B;
- update the flag on both tablets.

### 4.2 Checks (both tablets)

Run checks T1–T11 from KIOSK-TABLET-VERIFICATION.md:

1. **Enroll each tablet (T1)** with the enrollment code shown when you choose **Register a kiosk device** or **New enrollment code** in the web app on the MacBook.
2. **Clock in and out (T2)** as a synthetic Person with their test PIN. Confirm the events on the MacBook's attendance day view.
3. **Reboots (T3).**
4. **Screen stays on (T5).** Leave each tablet on its charger and untouched for 30 minutes.
5. **Pinning (T6).**
6. **Network failures:** Wi-Fi off (T7) and uncertain outcome (T8).
7. **Lost device: suspend, then revoke (T9).**
8. **Clock (T10).**
9. **PIN pad usability (T11).**
10. **Overnight sleep (T4).** Start it this evening. Keep the stack running overnight, with the MacBook plugged in and awake:

    ```bash
    caffeinate -dimsu
    ```

    Stop it with Ctrl-C in the morning.

Record each result as pass or fail, with notes and photos of any problem screens. Never photograph or write down a PIN next to a name.

### 4.3 Cleanup on each tablet (required before Railway enrollment)

1. In `chrome://flags`, choose **Reset all** and then **Relaunch**. This removes the insecure-origin exception.
2. In Chrome **Settings → Site settings → All sites**, open the MacBook address and delete its data. This removes the local test device key.
3. Unpin the screen.

In the local web app, revoke both test kiosk devices.

## 5. Initial-workforce performance and accuracy tests (when their branches are ready)

The tests are being written now. Their Draft PRs will be reported as soon as each is ready. Until then the branch names below are the **expected** names. Use the names given in the PR report if they differ.

### 5.1 Accuracy: golden attendance scenarios (about 10 minutes; any time)

This uses the local test database from §3 (`iok_hrms_test`, created by `docker compose`). The test guard refuses anything that is not a local `*_test` database.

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

### 5.2 Performance: IP-1 to IP-4 (a qualified session; nothing else running)

**Rules:**

- IP-1 to IP-3: 10 of 10 runs each;
- IP-4: 2 runs;
- every run and every miss is recorded. Acceptance is the Owner's decision.

**Before you start:**

- stop the local stack first (§3.5);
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

### 5.3 Cleanup after all performance work

```bash
docker rm -f iok-perf-pg
```

## 6. Suggested timing (earliest possible)

| When                                     | What                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Now**                                  | §1 (20 min); then §2 qualification (1–2 h, Mac untouched)                                                                        |
| **Today, after §2**                      | §3 local stack and synthetic data (1 h, including saving the policy today); §4 both tablets T1–T3 and T5–T11; start T4 overnight |
| **As soon as the test PRs are reported** | §5.1 golden scenarios; §5.2 IP-1 to IP-4 (each a qualified session, local stack stopped)                                         |
| **Railway (after expenditure approval)** | HTTPS acceptance of both tablets (binding), after the §4.3 cleanup                                                               |
