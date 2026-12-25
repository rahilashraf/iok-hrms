#!/usr/bin/env bash
# Local performance session for macOS on Apple Silicon (docs/phase-4/MACBOOK-LOCAL-RUNBOOK.md).
# Initial-release acceptance (Owner decision 2026-12-25): GATE=ip1-/ip2-/ip3-<name> with RUNS=3 and
# GATE=ip4-<name> with RUNS=1 (one 30-minute sustained session). GATE=disk-calibration measures
# pg_test_fsync only. GATE=scheduling-smoke runs the CI scheduling smoke 3 times on the release
# commit. GATE=qualification-smoke (10 runs) is the deferred full-scale benchmark.
# Machine conditions (CPU and disk calibration, sleep, power) are recorded and reported as anomalies
# to investigate; they do not decide the result. The result is decided by the test runs only. Results: ~/iok-perf/results/<gate>-<UTC time>/, never in the
# repository. Synthetic data only. Uses the existing iok-perf-pg container; creates, migrates and
# deletes nothing. Every attempt keeps its own results directory.
#
# The whole script is one function, called on the last line: bash reads all of it before running
# any of it, so replacing the file on disk cannot change a session that is already running.

main() {
  set -u -o pipefail
  # Global, not local: the EXIT and signal traps also run after main has returned.
  OUT='' LOCK='' CONTAINER=iok-perf-pg PGDATA_DIR=''
  local SELF
  SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

  refuse() { # $* reason; also written to the results directory once it exists
    echo "Refusing: $*" >&2
    if [ -n "$OUT" ] && [ -d "$OUT" ]; then echo "$*" > "$OUT/REFUSED"; fi
    exit 1
  }

  # ---------------------------------------------------------------- arguments and environment
  [ "$(uname -s)" = Darwin ] || refuse "this script is for macOS"

  local GATE=${GATE:-}
  local SPEC=${SPEC:-test/scheduling-performance.perf-spec.ts}
  local CONFIG=${CONFIG:-vitest.perf.config.ts}
  local RUNS=${RUNS-}
  case "$RUNS" in 0* | *[!0-9]*) refuse "RUNS must be a positive integer without leading zeros" ;; esac
  case "$GATE" in *[!A-Za-z0-9._-]*) refuse "GATE may contain only letters, digits, '.', '_' and '-'" ;; esac

  # Each gate has exactly one spec, configuration and run count.
  case "$GATE" in
    disk-calibration)
      [ -z "$RUNS" ] || refuse "disk-calibration takes no RUNS"
      RUNS=0 ;;
    scheduling-smoke)
      [ "$SPEC" = test/scheduling-performance.perf-spec.ts ] && [ "$CONFIG" = vitest.perf.config.ts ] \
        || refuse "scheduling-smoke uses its default SPEC and CONFIG"
      RUNS=${RUNS:-3}
      [ "$RUNS" = 3 ] || refuse "scheduling-smoke is 3 consecutive runs (initial-release acceptance)" ;;
    qualification-smoke)
      [ "$SPEC" = test/scheduling-performance.perf-spec.ts ] && [ "$CONFIG" = vitest.perf.config.ts ] \
        || refuse "the qualification session uses its default SPEC and CONFIG"
      RUNS=${RUNS:-10}
      [ "$RUNS" = 10 ] || refuse "the qualification session is 10 runs" ;;
    ip[123]-*)
      [ "$CONFIG" = vitest.perf-initial.config.ts ] && [ "$SPEC" = "test/initial-workforce/$GATE.initial-perf-spec.ts" ] \
        || refuse "$GATE must run test/initial-workforce/$GATE.initial-perf-spec.ts with vitest.perf-initial.config.ts"
      RUNS=${RUNS:-3}
      [ "$RUNS" = 3 ] || refuse "IP-1 to IP-3 are 3 consecutive runs each (initial-release acceptance)" ;;
    ip4-*)
      [ "$CONFIG" = vitest.perf-initial.config.ts ] && [ "$SPEC" = "test/initial-workforce/$GATE.initial-perf-spec.ts" ] \
        || refuse "$GATE must run test/initial-workforce/$GATE.initial-perf-spec.ts with vitest.perf-initial.config.ts"
      RUNS=${RUNS:-1}
      [ "$RUNS" = 1 ] || refuse "IP-4 is one 30-minute session (RUNS=1)" ;;
    *) refuse "set GATE: disk-calibration, scheduling-smoke, an ip1- to ip4- spec name, or qualification-smoke" ;;
  esac

  # Timing thresholds must be enforced (PERF-TIMING-POLICY.md): diagnostic mode is CI-only.
  case "${PERF_TIMING_MODE-}" in '' | enforce) unset PERF_TIMING_MODE ;; *) refuse "PERF_TIMING_MODE must be unset or enforce" ;; esac
  # IP-4 initial-release acceptance is one 30-minute session (the spec's default).
  case "${IOK_PERF_SUSTAINED_MINUTES-}" in
    '') unset IOK_PERF_SUSTAINED_MINUTES ;;
    30) ;;
    *) refuse "IOK_PERF_SUSTAINED_MINUTES must be unset or 30" ;;
  esac
  # Nothing else may change the workload, the test runner or Node.
  local name
  for name in $(compgen -e); do
    case "$name" in
      IOK_PERF_SUSTAINED_MINUTES) ;;
      SCHEDULE_* | S31_* | PARITY_* | PERF_* | IOK_* | VITEST* | NODE_OPTIONS)
        refuse "environment variable $name is set; open a new Terminal window without it" ;;
    esac
  done

  cd "$HOME/iok-hrms" || refuse "cannot enter ~/iok-hrms"
  [ -f "apps/api/$SPEC" ] || refuse "apps/api/$SPEC does not exist"
  [ -z "$(git status --porcelain)" ] || refuse "$HOME/iok-hrms has uncommitted or untracked changes (git status --short)"

  # ---------------------------------------------------------------- machine (REFERENCE-MACHINE §1)
  [ "$(node -p 'process.versions.node.split(".")[0]')" = 24 ] || refuse "Node 24 is required"
  [ "$(node -p process.arch)" = arm64 ] || refuse "Node must run natively (arm64)"
  [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 0 ] || refuse "Terminal runs under Rosetta"
  local batt
  batt=$(pmset -g batt) || refuse "cannot read the power source"
  case "$batt" in "Now drawing from 'AC Power'"*) ;; *) refuse "connect the charger (AC Power)" ;; esac
  # Some Macs show only "powermode" (1 = Low Power); others "lowpowermode". Either set means refuse.
  pmset -g | awk '($1 == "lowpowermode" || $1 == "powermode") && $2 == 1 {found = 1} END {exit !found}' \
    && refuse "Low Power Mode must be off"

  local DOCKER_CPUS DOCKER_MEM
  DOCKER_CPUS=$(docker info --format '{{.NCPU}}' 2>/dev/null)
  DOCKER_MEM=$(docker info --format '{{.MemTotal}}' 2>/dev/null)
  case "$DOCKER_CPUS" in '' | *[!0-9]*) refuse "cannot read Docker's CPU allocation" ;; esac
  case "$DOCKER_MEM" in '' | *[!0-9]*) refuse "cannot read Docker's memory allocation" ;; esac
  # REFERENCE-MACHINE §1 minimum for Docker: at least 4 CPUs and 6 GiB.
  if [ "$DOCKER_CPUS" -lt 4 ] || [ "$DOCKER_MEM" -lt 6442450944 ]; then
    refuse "Docker allocation below the minimum (4 CPUs, 6 GiB)"
  fi

  [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = true ] || refuse "$CONTAINER is not running"
  [ "$(docker port "$CONTAINER" 5432/tcp 2>/dev/null)" = "127.0.0.1:5439" ] \
    || refuse "$CONTAINER must publish PostgreSQL on 127.0.0.1:5439 only"
  pgq() { docker exec -u postgres "$CONTAINER" psql -U iok -d postgres -Atc "$1"; }
  case "$(pgq 'show server_version_num')" in 17[0-9][0-9][0-9][0-9]) ;; *) refuse "PostgreSQL 17 is required" ;; esac
  [ "$(pgq 'show fsync')" = on ] && [ "$(pgq 'show synchronous_commit')" = on ] && [ "$(pgq 'show full_page_writes')" = on ] \
    || refuse "fsync, synchronous_commit and full_page_writes must be on"
  PGDATA_DIR=$(pgq 'show data_directory') || refuse "cannot read data_directory"
  [ -n "$PGDATA_DIR" ] || refuse "data_directory is empty"

  # ---------------------------------------------------------------- one session at a time
  mkdir -p "$HOME/iok-perf/results" || refuse "cannot create ~/iok-perf/results"
  LOCK="$HOME/iok-perf/session.lock"
  mkdir "$LOCK" 2>/dev/null || { LOCK=""; refuse "$HOME/iok-perf/session.lock exists: another session is running (if none is, remove that folder)"; }
  # shellcheck disable=SC2329 # run by the EXIT trap
  on_exit() { if [ -n "$LOCK" ]; then rm -f "$LOCK/ps.txt"; rmdir "$LOCK" 2>/dev/null; fi; }
  trap on_exit EXIT
  # Sessions started by earlier script versions do not take the lock: look for them too.
  ps -axo pid=,ppid=,command= > "$LOCK/ps.txt"
  # Match a shell running a perf-session*.sh file, not any command line that mentions the name.
  if awk -v me="$$" '$1 != me && $2 != me && $3 ~ /(^|\/)(ba|z)?sh$/ && $4 ~ /(^|\/)perf-session[^\/]*\.sh$/ {found = 1}
      END {exit !found}' "$LOCK/ps.txt"; then
    refuse "another performance session is still running"
  fi
  fsync_busy() { # exit 0 if a pg_test_fsync process or a test file exists in the container, 1 if not
    docker exec -u postgres "$CONTAINER" sh -c '
      for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = pg_test_fsync ] && exit 0; done
      if [ -e /tmp/iok_pg_test_fsync.tmp ] || [ -e "$1/iok_pg_test_fsync.tmp" ]; then exit 0; fi
      exit 1' sh "$PGDATA_DIR"
  }
  local rc
  fsync_busy; rc=$?
  [ "$rc" = 1 ] || refuse "pg_test_fsync is running, left a test file, or cannot be checked in $CONTAINER"

  OUT="$HOME/iok-perf/results/$GATE-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir "$OUT" 2>/dev/null || { OUT=''; refuse "the results directory already exists; start again"; }
  cp "$SELF" "$OUT/perf-session.sh" || refuse "cannot copy the script into the results"

  # shellcheck disable=SC2329 # run by the INT, TERM and HUP traps
  on_signal() {
    docker exec -u postgres "$CONTAINER" sh -c '
      for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = pg_test_fsync ] && kill "${p#/proc/}"; done
      sleep 1; rm -f /tmp/iok_pg_test_fsync.tmp "$1/iok_pg_test_fsync.tmp"' sh "$PGDATA_DIR"
    echo "interrupted at $(date -u +%FT%TZ); no verdict" > "$OUT/INTERRUPTED"
    echo "Interrupted: no verdict" >&2
    exit 130
  }
  trap on_signal INT TERM HUP

  export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test
  pnpm --filter @iok/api db:guard:test > "$OUT/guard.log" 2>&1 || refuse "the test-database guard failed (see guard.log)"

  echo "Results: $OUT"
  echo "Session: GATE=$GATE CONFIG=$CONFIG SPEC=$SPEC RUNS=$RUNS"
  # Keep the Mac awake for as long as this script runs (a sleep is also detected, below).
  caffeinate -dimsu -w $$ &

  local CPU_EXPECTED=$((RUNS > 0 ? 3 * (RUNS + 1) : 0))   # 3 before each run and after the last
  local FSYNC_EXPECTED=2                   # start and end, per filesystem

  # ---------------------------------------------------------------- environment record
  {
    echo "utc_start: $(date -u +%FT%TZ)"
    echo "session: GATE=$GATE CONFIG=$CONFIG SPEC=$SPEC RUNS=$RUNS"
    echo "perf timing mode: enforce (PERF_TIMING_MODE unset)"
    echo "script_sha256: $(shasum -a 256 "$OUT/perf-session.sh" | cut -d' ' -f1)"
    echo "commit: $(git rev-parse HEAD)"
    echo "uncommitted_changes: 0"
    sw_vers
    sysctl hw.model machdep.cpu.brand_string hw.ncpu hw.perflevel0.physicalcpu hw.perflevel1.physicalcpu hw.memsize
    echo "node: $(node -p 'process.version + " " + process.arch')"
    echo "pnpm: $(pnpm --version)"
    docker version --format 'docker server: {{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'
    echo "docker allocation: CPUs=$DOCKER_CPUS memoryBytes=$DOCKER_MEM"
    echo "running containers:"; docker ps --format '  {{.Names}} {{.Image}} {{.Ports}}'
    docker exec "$CONTAINER" postgres --version
    echo "container arch: $(docker exec "$CONTAINER" uname -m)"
    echo "pgdata: $PGDATA_DIR"
    echo "non-default PostgreSQL settings:"
    pgq "select '  ' || name || ' = ' || setting || ' (' || source || ')' from pg_settings where source not in ('default', 'override') order by name"
    docker exec "$CONTAINER" df -h "$PGDATA_DIR" /tmp
    echo "environment (selected):"
    env | grep -E '^(TZ|LANG|LC_[A-Z]+|CI|FORCE_COLOR|NO_COLOR|NODE_[A-Z_]+|IOK_PERF_SUSTAINED_MINUTES)=' | sed 's/^/  /'
    pmset -g batt | head -2
    pmset -g | grep -E 'lowpowermode|powermode'
    pmset -g therm
    diskutil info / | grep -E 'Solid State|Protocol'
  } > "$OUT/environment.txt" 2>&1
  cat "$OUT/environment.txt"
  {
    echo "start_waketime=$(sysctl -n kern.waketime 2>/dev/null)"
    echo "start_sleeptime=$(sysctl -n kern.sleeptime 2>/dev/null)"
  } > "$OUT/power.txt"

  # ---------------------------------------------------------------- calibration (REFERENCE-MACHINE §3)
  cpu_ms() {
    node -e "const c=require('node:crypto');let h=Buffer.alloc(32);const t=process.hrtime.bigint();for(let i=0;i<1e6;i++)h=c.createHash('sha256').update(h).digest();const a=Array.from({length:1e6},(_,i)=>(i*2654435761)%1000003);a.sort((x,y)=>x-y);console.log(Math.round(Number(process.hrtime.bigint()-t)/1e6))"
  }
  calibrate_cpu() { # $1 position. A failed benchmark is recorded as FAILED, never as a number.
    local s v
    for s in 1 2 3; do
      v=$(cpu_ms) || v=FAILED
      case "$v" in '' | *[!0-9]*) v=FAILED ;; esac
      echo "$(date -u +%FT%TZ),$GATE,$1,cpu_ms,$s,$v" >> "$OUT/calibration.csv"
    done
  }
  # pg_test_fsync's complete output goes to its own file first and its exit status is checked
  # before the value is read: nothing reads the live stream, so nothing can stop it early,
  # truncate the log or leave pg_test_fsync running into the next measurement.
  fsync_us_in() { # $1 directory inside the container, $2 label; prints the value or FAILED
    local raw="$OUT/pg_test_fsync-$2.log" v='' left
    fsync_busy; left=$?
    if [ "$left" != 1 ]; then
      echo "$(date -u +%FT%TZ) pg_test_fsync busy or uncheckable before $2" >> "$OUT/fsync-errors.log"
      echo FAILED; return
    fi
    if docker exec -u postgres "$CONTAINER" pg_test_fsync -s 2 -f "$1/iok_pg_test_fsync.tmp" > "$raw" 2>> "$OUT/fsync-errors.log"; then
      v=$(awk '/^ +fdatasync/ {print $(NF-1); exit}' "$raw")
    else
      echo "$(date -u +%FT%TZ) pg_test_fsync failed in $1 ($2)" >> "$OUT/fsync-errors.log"
      v=FAILED
    fi
    docker exec "$CONTAINER" test -e "$1/iok_pg_test_fsync.tmp"; left=$?
    case "$left" in
      1) ;;
      0) echo "$(date -u +%FT%TZ) test file left behind in $1 ($2)" >> "$OUT/fsync-errors.log"; v=FAILED ;;
      *) echo "$(date -u +%FT%TZ) cannot check for a leftover test file in $1 ($2)" >> "$OUT/fsync-errors.log"; v=FAILED ;;
    esac
    { echo "=== $2: $1"; cat "$raw"; } >> "$OUT/pg_test_fsync.log"
    case "$v" in '' | *[!0-9.]* | .* | *.*.*) v=FAILED ;; esac
    echo "$v"
  }
  calibrate_fsync() { # $1 position (start or end); one measurement at a time
    local t d
    t=$(fsync_us_in /tmp "$1-tmp")
    d=$(fsync_us_in "$PGDATA_DIR" "$1-pgdata")
    echo "$(date -u +%FT%TZ),$GATE,$1,fsync_us,1,$t" >> "$OUT/calibration.csv"
    echo "$(date -u +%FT%TZ),$GATE,$1,fsync_us_pgdata,1,$d" >> "$OUT/calibration.csv"
  }

  # ---------------------------------------------------------------- session: no early stop
  local i status
  calibrate_fsync start
  [ "$RUNS" -gt 0 ] && for i in $(seq 1 "$RUNS"); do
    calibrate_cpu "before-run-$i"
    (cd apps/api && pnpm exec vitest run --config "$CONFIG" "$SPEC") 2>&1 | tee "$OUT/$GATE-$i.log"
    status=("${PIPESTATUS[@]}")   # [0] the test run, [1] tee writing its log
    echo "$(date -u +%FT%TZ),$GATE,$i,${status[0]},${status[1]}" >> "$OUT/exit-status.csv"
  done
  [ "$RUNS" -gt 0 ] && calibrate_cpu "after-run-$RUNS"
  calibrate_fsync end
  {
    echo "end_waketime=$(sysctl -n kern.waketime 2>/dev/null)"
    echo "end_sleeptime=$(sysctl -n kern.sleeptime 2>/dev/null)"
    case "$(pmset -g batt)" in "Now drawing from 'AC Power'"*) echo "end_ac=1" ;; *) echo "end_ac=0" ;; esac
  } >> "$OUT/power.txt"
  {
    echo "utc_end: $(date -u +%FT%TZ)"
    echo "at end:"
    pmset -g batt | head -2
    pmset -g therm
    docker ps --format '  {{.Names}} {{.Image}} {{.Ports}}'
  } >> "$OUT/environment.txt" 2>&1

  # ---------------------------------------------------------------- verdict: calibration AND tests
  node - "$OUT" "$GATE" "$RUNS" "$CPU_EXPECTED" "$FSYNC_EXPECTED" <<'JS'
const fs = require('fs'), path = require('path');
const [out, gate, runsS, cpuExpS, fsExpS] = process.argv.slice(2);
const runs = Number(runsS), cpuExp = Number(cpuExpS), fsExp = Number(fsExpS);
const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8').trim() : '');
const valid = (v) => /^[0-9]+(\.[0-9]+)?$/.test(v) && Number(v) > 0;
const cal = read('calibration.csv').split('\n').filter(Boolean).map((l) => l.split(','));
const raw = (m) => cal.filter((r) => r[3] === m).map((r) => r[5]);
const values = (m) => raw(m).map((v) => (valid(v) ? Number(v) : NaN));
const invalid = ['cpu_ms', 'fsync_us', 'fsync_us_pgdata'].flatMap(raw).filter((v) => !valid(v)).length;
const cpu = values('cpu_ms'), fsTmp = values('fsync_us'), fsPg = values('fsync_us_pgdata');
const sorted = [...cpu].sort((a, b) => a - b), n = sorted.length;
const median = n ? (n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2) : NaN;
const cpuOutside = cpu.filter((v) => !(Number.isFinite(v) && Math.abs(v - median) <= 0.05 * median)).length;
const over1ms = (a) => a.filter((v) => !(Number.isFinite(v) && v <= 1000)).length;
const status = read('exit-status.csv').split('\n').filter(Boolean).map((l) => l.split(',')).filter((r) => r[1] === gate);
const order = status.map((r) => r[2]).join(',') === Array.from({ length: runs }, (_, i) => String(i + 1)).join(',');
const nonZero = status.filter((r) => r.length !== 5 || r[3] !== '0' || r[4] !== '0').length;
// A run passes only with exactly one "Test Files N passed (N)" and one "Tests M passed (M)" summary
// line (so no skipped, todo or failed test) and no "Errors" line.
const exact = (line, label) => {
  const m = new RegExp(`^\\s*${label}\\s+(\\d+) passed \\((\\d+)\\)\\s*$`).exec(line);
  return Boolean(m) && m[1] === m[2] && Number(m[1]) > 0;
};
const logPasses = (text) => {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const files = lines.filter((l) => /^\s*Test Files\s/.test(l));
  const tests = lines.filter((l) => /^\s*Tests\s/.test(l));
  return files.length === 1 && tests.length === 1 && exact(files[0], 'Test Files') && exact(tests[0], 'Tests') &&
    !lines.some((l) => /^\s*Errors?\s/.test(l));
};
let logsPassed = 0;
for (let i = 1; i <= runs; i++) if (logPasses(read(`${gate}-${i}.log`))) logsPassed++;
const power = {};
for (const l of read('power.txt').split('\n')) { const k = l.indexOf('='); if (k > 0) power[l.slice(0, k)] = l.slice(k + 1); }
const awake = Boolean(power.start_waketime) && power.start_waketime === power.end_waketime &&
  Boolean(power.start_sleeptime) && power.start_sleeptime === power.end_sleeptime;
const calibrationOnly = runs === 0;
// Required: decides the result. Test runs for a gate; valid disk values for disk-calibration.
const required = calibrationOnly
  ? {
      fsyncValuesValid: { value: invalid, required: 0, ok: invalid === 0 && fsTmp.length === fsExp && fsPg.length === fsExp },
    }
  : {
      runCountValid: { value: runs, required: '>= 1', ok: Number.isInteger(runs) && runs >= 1 && cpuExp === 3 * (runs + 1) && fsExp === 2 },
      runsRecordedInOrder: { value: status.length, required: runs, ok: status.length === runs && order },
      runsWithNonZeroExitOrLogWrite: { value: nonZero, required: 0, ok: nonZero === 0 },
      logsAllTestsPassed: { value: logsPassed, required: runs, ok: logsPassed === runs },
    };
// Machine conditions: recorded and reported for investigation; they do not decide the result.
const conditions = {
  invalidCalibrationValues: { value: invalid, expected: 0, ok: invalid === 0 },
  cpuSamples: { value: n, expected: cpuExp, ok: n === cpuExp },
  cpuOutsideFivePercent: { value: cpuOutside, expected: 0, ok: cpuOutside === 0 },
  fsyncTmpOver1ms: { value: over1ms(fsTmp), expected: 0, ok: fsTmp.length === fsExp && over1ms(fsTmp) === 0 },
  fsyncPgdataOver1ms: { value: over1ms(fsPg), expected: 0, ok: fsPg.length === fsExp && over1ms(fsPg) === 0 },
  noSleepDuringSession: { value: awake, expected: true, ok: awake },
  onAcPowerAtEnd: { value: power.end_ac === '1', expected: true, ok: power.end_ac === '1' },
};
const passed = Object.values(required).every((c) => c.ok);
const anomalies = Object.keys(conditions).filter((k) => !conditions[k].ok);
const verdict = {
  gate, passed, anomalies,
  cpu: { median, min: sorted[0], max: sorted[n - 1] },
  fsyncUs: { tmp: fsTmp, pgdata: fsPg },
  required, conditions,
};
fs.writeFileSync(path.join(out, 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n');
console.log(JSON.stringify(verdict, null, 2));
const what = calibrationOnly ? 'DISK CALIBRATION' : 'RUNS';
console.log(`${what} ${passed ? 'PASSED' : 'DID NOT PASS'}; anomalies to review: ${anomalies.length ? anomalies.join(', ') : 'none'}`);
process.exit(passed ? 0 : 1);
JS
}

main "$@"
exit $?
