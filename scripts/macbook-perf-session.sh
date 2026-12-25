#!/usr/bin/env bash
# Reference-machine performance session: REFERENCE-MACHINE.md §2–§3, for macOS.
# Default: the qualification session (CI scheduling smoke, 10 runs). §4.2 of the MacBook
# runbook (docs/phase-4/MACBOOK-LOCAL-RUNBOOK.md) sets GATE, CONFIG, SPEC and RUNS for the
# initial-workforce gates. Results: ~/iok-perf/results/<gate>-<UTC time>/ (never in the repository).
# Synthetic data only. Uses the existing iok-perf-pg container; creates, migrates and
# deletes nothing. Every attempt is kept in its own results directory outside the repository.
set -u -o pipefail
cd "$HOME/iok-hrms" || exit 1

GATE=${GATE:-qualification-smoke}
SPEC=${SPEC:-test/scheduling-performance.perf-spec.ts}
CONFIG=${CONFIG:-vitest.perf.config.ts}
RUNS=${RUNS:-10}
CONTAINER=iok-perf-pg
case "$RUNS" in '' | *[!0-9]* | 0) echo "Refusing: RUNS must be a positive integer"; exit 1 ;; esac
case "$GATE" in '' | *[!A-Za-z0-9._-]*) echo "Refusing: GATE may contain only letters, digits, '.', '_' and '-'"; exit 1 ;; esac
[ "$GATE" = qualification-smoke ] && [ "$RUNS" != 10 ] && { echo "Refusing: the qualification session is 10 runs"; exit 1; }
[ -f "apps/api/$SPEC" ] || { echo "Refusing: apps/api/$SPEC does not exist"; exit 1; }
# Timing thresholds must be enforced (PERF-TIMING-POLICY.md): diagnostic mode is CI-only.
case "${PERF_TIMING_MODE:-enforce}" in enforce) unset PERF_TIMING_MODE ;; *) echo "Refusing: PERF_TIMING_MODE must be unset or enforce"; exit 1 ;; esac
# IP-4 acceptance runs for the full 120 minutes; a shorter run is only a smoke.
[ -n "${IOK_PERF_SUSTAINED_MINUTES:-}" ] && [ "$IOK_PERF_SUSTAINED_MINUTES" != 120 ] && { echo "Refusing: IOK_PERF_SUSTAINED_MINUTES must be unset or 120"; exit 1; }
CPU_EXPECTED=$((3 * (RUNS + 1)))   # 3 samples before each run and after the last: 33 for 10 runs
FSYNC_EXPECTED=2                   # start and end, per filesystem

export DATABASE_URL=postgresql://iok:perf_local_only@127.0.0.1:5439/iok_hrms_perf_test
OUT="$HOME/iok-perf/results/$GATE-$(date -u +%Y%m%dT%H%M%SZ)"
[ -e "$OUT" ] && { echo "Refusing: $OUT already exists"; exit 1; }
mkdir -p "$OUT" || exit 1
cp "$0" "$OUT/perf-session.sh"
echo "Results: $OUT"
echo "Session: GATE=$GATE CONFIG=$CONFIG SPEC=$SPEC RUNS=$RUNS (CPU samples required: $CPU_EXPECTED)"

# Keep the Mac awake for as long as this script runs.
command -v caffeinate >/dev/null && { caffeinate -dimsu -w $$ & }

# Preconditions (read-only).
[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = true ] || { echo "Refusing: $CONTAINER is not running"; exit 1; }
pnpm --filter @iok/api db:guard:test > "$OUT/guard.log" 2>&1 || { echo "Refusing: the test-database guard failed (see guard.log)"; exit 1; }
PGDATA_DIR=$(docker exec -u postgres "$CONTAINER" psql -U iok -d postgres -Atc 'show data_directory') || { echo "Refusing: cannot read data_directory"; exit 1; }
[ -n "$PGDATA_DIR" ] || { echo "Refusing: data_directory is empty"; exit 1; }
DOCKER_CPUS=$(docker info --format '{{.NCPU}}')
DOCKER_MEM=$(docker info --format '{{.MemTotal}}')

# Environment record, including the actual Docker allocation.
{
  echo "utc_start: $(date -u +%FT%TZ)"
  echo "session: GATE=$GATE CONFIG=$CONFIG SPEC=$SPEC RUNS=$RUNS"
  echo "perf timing mode: enforce (PERF_TIMING_MODE unset)"
  echo "commit: $(git rev-parse HEAD)"
  echo "uncommitted_changes: $(git status --porcelain | wc -l | tr -d ' ')"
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
  docker exec "$CONTAINER" df -h "$PGDATA_DIR" /tmp
  pmset -g batt | head -2
  pmset -g | grep -E 'lowpowermode|powermode'
  pmset -g therm
  diskutil info / | grep -E 'Solid State|Protocol'
} > "$OUT/environment.txt" 2>&1
cat "$OUT/environment.txt"

# REFERENCE-MACHINE.md §1 minimum for Docker: at least 4 CPUs and 6 GiB.
if [ "$DOCKER_CPUS" -lt 4 ] || [ "$DOCKER_MEM" -lt 6442450944 ]; then
  echo "Refusing: Docker allocation below the minimum (4 CPUs, 6 GiB)"; exit 1
fi

# Helpers (REFERENCE-MACHINE.md §3 step 4; fdatasync also measured in PGDATA).
cpu_ms() {
  node -e "const c=require('node:crypto');let h=Buffer.alloc(32);const t=process.hrtime.bigint();for(let i=0;i<1e6;i++)h=c.createHash('sha256').update(h).digest();const a=Array.from({length:1e6},(_,i)=>(i*2654435761)%1000003);a.sort((x,y)=>x-y);console.log(Math.round(Number(process.hrtime.bigint()-t)/1e6))"
}
calibrate_cpu() { # $1 position. A failed benchmark is recorded as FAILED, never as a number.
  for s in 1 2 3; do
    v=$(cpu_ms) || v=FAILED
    case "$v" in '' | *[!0-9]*) v=FAILED ;; esac
    echo "$(date -u +%FT%TZ),$GATE,$1,cpu_ms,$s,$v" >> "$OUT/calibration.csv"
  done
}
# pg_test_fsync's complete output goes to its own file first, and its exit status is checked
# before the value is read. Nothing reads the live stream, so no reader can stop early,
# truncate the log, or leave pg_test_fsync running into the next measurement.
fsync_us_in() { # $1 directory inside the container, $2 label; prints the value or FAILED
  raw="$OUT/pg_test_fsync-$2.log"
  if docker exec -u postgres "$CONTAINER" pg_test_fsync -s 2 -f "$1/iok_pg_test_fsync.tmp" > "$raw" 2>> "$OUT/fsync-errors.log"; then
    v=$(awk '/^ +fdatasync/ {print $(NF-1); exit}' "$raw")
  else
    echo "$(date -u +%FT%TZ) pg_test_fsync failed in $1 ($2)" >> "$OUT/fsync-errors.log"
    v=FAILED
  fi
  if docker exec "$CONTAINER" test -e "$1/iok_pg_test_fsync.tmp"; then
    echo "$(date -u +%FT%TZ) test file left behind in $1 ($2)" >> "$OUT/fsync-errors.log"
    v=FAILED
  fi
  { echo "=== $2: $1"; cat "$raw"; } >> "$OUT/pg_test_fsync.log"
  case "$v" in '' | *[!0-9.]* | .*) v=FAILED ;; esac
  echo "$v"
}
calibrate_fsync() { # $1 position (start or end); one measurement at a time
  t=$(fsync_us_in /tmp "$1-tmp")
  d=$(fsync_us_in "$PGDATA_DIR" "$1-pgdata")
  echo "$(date -u +%FT%TZ),$GATE,$1,fsync_us,1,$t" >> "$OUT/calibration.csv"
  echo "$(date -u +%FT%TZ),$GATE,$1,fsync_us_pgdata,1,$d" >> "$OUT/calibration.csv"
}

# Session: RUNS consecutive runs, no early stop, every status recorded.
calibrate_fsync start
for i in $(seq 1 "$RUNS"); do
  calibrate_cpu "before-run-$i"
  (cd apps/api && pnpm exec vitest run --config "$CONFIG" "$SPEC") 2>&1 | tee "$OUT/$GATE-$i.log"
  status=("${PIPESTATUS[@]}")   # [0] the test run, [1] tee writing its log
  echo "$(date -u +%FT%TZ),$GATE,$i,${status[0]},${status[1]}" >> "$OUT/exit-status.csv"
done
calibrate_cpu "after-run-$RUNS"
calibrate_fsync end
echo "utc_end: $(date -u +%FT%TZ)" >> "$OUT/environment.txt"

# Final verdict: calibration AND test results.
node - "$OUT" "$GATE" "$RUNS" "$CPU_EXPECTED" "$FSYNC_EXPECTED" <<'JS'
const fs = require('fs'), path = require('path');
const [out, gate, runsS, cpuExpS, fsExpS] = process.argv.slice(2);
const runs = +runsS, cpuExp = +cpuExpS, fsExp = +fsExpS;
const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8').trim() : '');
const cal = read('calibration.csv').split('\n').filter(Boolean).map((l) => l.split(','));
const raw = (m) => cal.filter((r) => r[3] === m).map((r) => r[5]);
const values = (m) => raw(m).map((v) => (/^[0-9]+(\.[0-9]+)?$/.test(v) ? Number(v) : NaN));
const invalid = ['cpu_ms', 'fsync_us', 'fsync_us_pgdata'].flatMap(raw).filter((v) => !/^[0-9]+(\.[0-9]+)?$/.test(v)).length;
const cpu = values('cpu_ms'), fsTmp = values('fsync_us'), fsPg = values('fsync_us_pgdata');
const sorted = [...cpu].sort((a, b) => a - b), n = sorted.length;
const median = n ? (n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2) : NaN;
const cpuOutside = cpu.filter((v) => !(Number.isFinite(v) && Math.abs(v - median) <= 0.05 * median)).length;
const over1ms = (a) => a.filter((v) => !(Number.isFinite(v) && v <= 1000)).length;
const status = read('exit-status.csv').split('\n').filter(Boolean).map((l) => l.split(',')).filter((r) => r[1] === gate);
const order = status.map((r) => r[2]).join(',') === Array.from({ length: runs }, (_, i) => String(i + 1)).join(',');
const nonZero = status.filter((r) => r[3] !== '0' || r[4] !== '0').length;
let logsPassed = 0;
for (let i = 1; i <= runs; i++) {
  const text = read(`${gate}-${i}.log`).replace(/\x1b\[[0-9;]*m/g, '');
  const summary = text.split('\n').filter((l) => /^\s*(Test Files|Tests)\s/.test(l));
  if (summary.length >= 2 && summary.every((l) => /\d+ passed/.test(l) && !/failed/.test(l))) logsPassed++;
}
const checks = {
  invalidCalibrationValues: { value: invalid, required: 0, ok: invalid === 0 },
  cpuSamples: { value: n, required: cpuExp, ok: n === cpuExp },
  cpuOutsideFivePercent: { value: cpuOutside, required: 0, ok: n > 0 && cpuOutside === 0 },
  fsyncTmpSamples: { value: fsTmp.length, required: fsExp, ok: fsTmp.length === fsExp },
  fsyncTmpOver1ms: { value: over1ms(fsTmp), required: 0, ok: fsTmp.length > 0 && over1ms(fsTmp) === 0 },
  fsyncPgdataSamples: { value: fsPg.length, required: fsExp, ok: fsPg.length === fsExp },
  fsyncPgdataOver1ms: { value: over1ms(fsPg), required: 0, ok: fsPg.length > 0 && over1ms(fsPg) === 0 },
  runsRecordedInOrder: { value: status.length, required: runs, ok: status.length === runs && order },
  runsWithNonZeroExitOrLogWrite: { value: nonZero, required: 0, ok: nonZero === 0 },
  logsAllTestsPassed: { value: logsPassed, required: runs, ok: logsPassed === runs },
};
const qualifies = Object.values(checks).every((c) => c.ok);
const verdict = {
  gate, qualifies,
  cpu: { median, min: sorted[0], max: sorted[n - 1] },
  fsyncUs: { tmp: fsTmp, pgdata: fsPg },
  checks,
};
fs.writeFileSync(path.join(out, 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n');
console.log(JSON.stringify(verdict, null, 2));
console.log(qualifies ? 'SESSION QUALIFIES' : 'SESSION DOES NOT QUALIFY');
process.exit(qualifies ? 0 : 1);
JS
