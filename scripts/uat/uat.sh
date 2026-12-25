#!/usr/bin/env bash
# IOK-HRMS local manual UAT stack (docs/MANUAL-UAT-LOCAL.md). Synthetic data, this machine only.
#
#   bash scripts/uat/uat.sh start [--expect-commit <sha>]   start (first run: set up and seed)
#   bash scripts/uat/uat.sh stop                            stop web, API and database (data kept)
#   bash scripts/uat/uat.sh status                          what is running
#   bash scripts/uat/uat.sh credentials                     print the synthetic credentials
#   bash scripts/uat/uat.sh code <email>                    current MFA code of a seeded account
#   bash scripts/uat/uat.sh activity                        add sample attendance (policy in force)
#   bash scripts/uat/uat.sh reseed                          wipe the UAT database and seed again
#   bash scripts/uat/uat.sh reset                           delete everything UAT (container,
#                                                           volume and ~/iok-uat)
#
# It only ever touches: the Docker container iok-uat-pg and volume iok-uat-pgdata (both created by
# this script with the label org.iok.uat=1, which every destructive step checks), the processes
# it started (PID files, command line checked), and the folder ~/iok-uat. It refuses anything else
# (other containers or volumes, ~/iok-hrms, ~/iok-perf). It never deploys, provisions or spends.
#
# Runs under macOS's bash 3.2. The whole script is one function read before it runs, so `reset`
# can delete the folder it lives in.

main() {
  set -euo pipefail
  umask 077
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

  local UAT_LABEL='org.iok.uat'
  local PG_IMAGE='postgres:17-alpine'
  local PG_USER='iok_uat'
  local PG_DB='iok_hrms_uat_test'
  local UAT_HOME="${UAT_HOME:-$HOME/iok-uat}"
  local CONTAINER="${UAT_CONTAINER:-iok-uat-pg}"
  local VOLUME="${UAT_VOLUME:-iok-uat-pgdata}"
  local PG_PORT="${UAT_PG_PORT:-5441}"
  local API_PORT="${UAT_API_PORT:-3201}"
  local WEB_PORT="${UAT_WEB_PORT:-3200}"
  local cmd="${1:-help}"
  [ $# -gt 0 ] && shift

  say() { printf '%s\n' "$*"; }
  step() { printf '\n==> %s\n' "$*"; }
  die() {
    printf 'uat: %s\n' "$*" >&2
    exit 1
  }

  # ------------------------------------------------------------------ safety checks (fail closed)
  case "$UAT_HOME" in /*) ;; *) die "UAT_HOME must be an absolute path." ;; esac
  UAT_HOME="${UAT_HOME%/}"
  case "$(basename "$UAT_HOME")" in *uat*) ;; *) die "UAT_HOME must be a folder named *uat* (got $UAT_HOME)." ;; esac
  local forbidden
  for forbidden in "$HOME" "$HOME/iok-hrms" "$HOME/iok-perf" /; do
    case "$UAT_HOME/" in
      "${forbidden%/}/") die "refusing UAT_HOME=$UAT_HOME" ;;
    esac
  done
  for forbidden in "$HOME/iok-hrms" "$HOME/iok-perf"; do
    case "$UAT_HOME/" in "$forbidden"/*) die "refusing UAT_HOME inside $forbidden" ;; esac
  done
  local name
  for name in "$CONTAINER" "$VOLUME"; do
    if ! printf '%s' "$name" | grep -Eq '^iok-uat-[a-z0-9-]+$'; then
      die "container/volume names must start with iok-uat- (got '$name')."
    fi
  done
  local port
  for port in "$PG_PORT" "$API_PORT" "$WEB_PORT"; do
    printf '%s' "$port" | grep -Eq '^[0-9]{4,5}$' || die "invalid port '$port'."
  done
  [ "$PG_PORT" != 5432 ] && [ "$PG_PORT" != 5433 ] && [ "$PG_PORT" != 5439 ] && [ "$PG_PORT" != 5440 ] \
    || die "port $PG_PORT belongs to another IOK database; the UAT database uses its own port."

  local REPO="$UAT_HOME/iok-hrms"
  local ENV_FILE="$UAT_HOME/api.env"
  local MARKER="$UAT_HOME/.iok-uat-home"
  local RUN="$UAT_HOME/run" LOGS="$UAT_HOME/logs" STATE="$UAT_HOME/state"
  local CREDENTIALS="$UAT_HOME/credentials.txt"
  local API_ORIGIN="http://127.0.0.1:$API_PORT"
  local WEB_ORIGIN="http://localhost:$WEB_PORT"

  # This script must run from the UAT clone itself, never from ~/iok-hrms or ~/iok-perf.
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
  if [ "$cmd" != help ]; then
    [ -d "$REPO" ] || die "no UAT clone at $REPO (see docs/MANUAL-UAT-LOCAL.md step 1)."
    [ "$here" = "$(cd "$REPO" && pwd -P)" ] \
      || die "run this script from the UAT clone ($REPO/scripts/uat/uat.sh), not from $here."
  fi

  # ------------------------------------------------------------------ helpers
  port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

  label_of_container() { docker inspect -f "{{ index .Config.Labels \"$UAT_LABEL\" }}" "$CONTAINER" 2>/dev/null || true; }
  label_of_volume() { docker volume inspect -f "{{ index .Labels \"$UAT_LABEL\" }}" "$VOLUME" 2>/dev/null || true; }
  container_exists() { docker inspect "$CONTAINER" >/dev/null 2>&1; }
  volume_exists() { docker volume inspect "$VOLUME" >/dev/null 2>&1; }
  own_container() {
    container_exists || return 1
    [ "$(label_of_container)" = 1 ] || die "container $CONTAINER exists but was not created by this script (no $UAT_LABEL label); not touching it."
  }
  own_volume() {
    volume_exists || return 1
    [ "$(label_of_volume)" = 1 ] || die "volume $VOLUME exists but was not created by this script (no $UAT_LABEL label); not touching it."
  }

  # Before anything is changed: an existing container or volume of these names must be ours.
  check_ownership() {
    if container_exists; then own_container; fi
    if volume_exists; then own_volume; fi
    return 0
  }

  # The working directory of a process (Linux: /proc; macOS: lsof).
  proc_cwd() {
    if [ -e "/proc/$1/cwd" ]; then
      readlink "/proc/$1/cwd" 2>/dev/null || true
    else
      lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1
    fi
  }

  # A PID file names a live process only if it is still ours: its command line mentions the UAT
  # folder (the API), or it is Next.js's renamed server process running in the UAT clone (web).
  pid_alive() {
    local file="$RUN/$1.pid" pid command
    [ -f "$file" ] || return 1
    pid="$(cat "$file")"
    printf '%s' "$pid" | grep -Eq '^[0-9]+$' || return 1
    command="$(ps -p "$pid" -o command= 2>/dev/null)" || return 1
    case "$command" in
      *"$UAT_HOME"*) ;;
      next-server*) [ "$(proc_cwd "$pid")" = "$(cd "$REPO/apps/web" && pwd -P)" ] || return 1 ;;
      *) return 1 ;;
    esac
    printf '%s' "$pid"
  }

  stop_process() {
    local pid i
    if pid="$(pid_alive "$1")"; then
      kill "$pid" 2>/dev/null || true
      for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 1
      done
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
      say "stopped $1 (pid $pid)"
    else
      say "$1 is not running"
    fi
    rm -f "$RUN/$1.pid"
  }

  wait_http() {
    local url="$1" what="$2" i
    for i in $(seq 1 120); do
      if curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null; then return 0; fi
      sleep 1
    done
    die "$what did not become ready at $url (see $LOGS)."
  }

  # Every Node process gets a clean environment plus the UAT env file, so nothing exported in the
  # caller's shell (DATABASE_URL, NODE_ENV, PORT of another project) can redirect it. Note that
  # `node --env-file` never overrides variables that are already set.
  clean() { env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" "$@"; }

  random_b64() { node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"; }
  random_hex() { node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))"; }

  check_prereqs() {
    command -v docker >/dev/null || die "Docker is not installed."
    docker info >/dev/null 2>&1 || die "Docker is not running: start Docker Desktop, wait for it, then retry."
    command -v node >/dev/null || die "Node.js is not installed (Node 24 required)."
    case "$(node -v)" in v24.*) ;; *) die "Node 24 is required (found $(node -v)); run: nvm use 24" ;; esac
    if [ "$(uname -s)" = Darwin ]; then
      [ "$(node -p process.arch)" = arm64 ] || die "Node is not the native arm64 build (Rosetta?)."
    fi
    command -v pnpm >/dev/null || die "pnpm not found: run 'corepack enable' and retry."
    command -v curl >/dev/null || die "curl not found."
  }

  ensure_home() {
    mkdir -p "$UAT_HOME" "$RUN" "$LOGS" "$STATE" "$UAT_HOME/documents"
    chmod 700 "$UAT_HOME" "$RUN" "$LOGS" "$STATE" "$UAT_HOME/documents"
    [ -f "$MARKER" ] || printf 'IOK-HRMS local UAT folder (scripts/uat/uat.sh)\n' > "$MARKER"
  }

  ensure_env() {
    if [ -f "$ENV_FILE" ]; then return 0; fi
    step "Generating $ENV_FILE (random local secrets; never committed)"
    local pg_password
    pg_password="$(random_hex)"
    cat > "$ENV_FILE" <<EOF
# IOK-HRMS local UAT environment. Generated $(date -u +%Y-%m-%dT%H:%M:%SZ). Local only; never commit.
POSTGRES_PASSWORD=$pg_password
DATABASE_URL=postgresql://$PG_USER:$pg_password@127.0.0.1:$PG_PORT/$PG_DB
NODE_ENV=development
HOST=127.0.0.1
PORT=$API_PORT
LOG_LEVEL=log
TRUST_PROXY_HOPS=1
ALLOWED_ORIGINS=http://localhost:$WEB_PORT,http://127.0.0.1:$WEB_PORT
APP_PUBLIC_URL=$WEB_ORIGIN
INVITATION_DELIVERY=manual
MFA_ENCRYPTION_KEY=$(random_b64)
MFA_ISSUER="IOK HRMS UAT"
KIOSK_PIN_PEPPER=$(random_b64)
ATTENDANCE_JOBS_INTERVAL_MS=60000
DOCUMENT_STORAGE=local
DOCUMENT_LOCAL_DIR="$UAT_HOME/documents"
UAT_HOME="$UAT_HOME"
UAT_API_ORIGIN=$API_ORIGIN
UAT_WEB_ORIGIN=$WEB_ORIGIN
EOF
    chmod 600 "$ENV_FILE"
  }

  ensure_database() {
    local POSTGRES_PASSWORD
    POSTGRES_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$ENV_FILE")"
    [ -n "$POSTGRES_PASSWORD" ] || die "no POSTGRES_PASSWORD in $ENV_FILE."
    if own_container; then
      if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" != true ]; then
        step "Starting the existing UAT database container $CONTAINER"
        docker start "$CONTAINER" >/dev/null
      fi
    else
      if own_volume; then
        say "Reusing the existing UAT volume $VOLUME."
      else
        port_busy "$PG_PORT" && die "port $PG_PORT is already in use by something else."
        docker volume create --label "$UAT_LABEL=1" "$VOLUME" >/dev/null
      fi
      step "Creating the UAT database container $CONTAINER ($PG_IMAGE, 127.0.0.1:$PG_PORT only)"
      docker run -d --name "$CONTAINER" --label "$UAT_LABEL=1" \
        -e POSTGRES_USER="$PG_USER" -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" -e POSTGRES_DB="$PG_DB" \
        -v "$VOLUME:/var/lib/postgresql/data" -p "127.0.0.1:$PG_PORT:5432" "$PG_IMAGE" >/dev/null
    fi
    local i
    for i in $(seq 1 60); do
      if docker exec "$CONTAINER" pg_isready -q -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" 2>/dev/null; then
        return 0
      fi
      sleep 1
    done
    die "the UAT database did not become ready (docker logs $CONTAINER)."
  }

  build_if_needed() {
    local head
    head="$(git -C "$REPO" rev-parse HEAD)"
    if [ -f "$STATE/built-commit" ] && [ "$(cat "$STATE/built-commit")" = "$head" ] \
      && [ -f "$REPO/apps/api/dist/main.js" ] && [ -d "$REPO/apps/web/.next" ]; then
      say "Build is current for $head."
      return 0
    fi
    step "Installing and building commit $head (a few minutes the first time)"
    (cd "$REPO" && clean COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1 sh -c \
      'pnpm install --frozen-lockfile && pnpm prepare:codegen && pnpm --filter @iok/api build && pnpm --filter @iok/web build') \
      > "$LOGS/build.log" 2>&1 || die "install/build failed: see $LOGS/build.log"
    printf '%s\n' "$head" > "$STATE/built-commit"
  }

  migrate() {
    step "Applying database migrations (guarded: local *_uat_test database only)"
    (cd "$REPO/apps/api" && clean sh -c 'set -a; . "$1"; set +a; node scripts/test-database-guard.ts && pnpm exec prisma migrate deploy' sh "$ENV_FILE") \
      > "$LOGS/migrate.log" 2>&1 || die "migration failed: see $LOGS/migrate.log"
    tail -n 2 "$LOGS/migrate.log"
  }

  start_api() {
    if pid_alive api >/dev/null; then
      say "API already running."
      return 0
    fi
    port_busy "$API_PORT" && die "port $API_PORT is in use by another program."
    step "Starting the API on $API_ORIGIN (log: $LOGS/api.log)"
    cd "$REPO/apps/api"
    nohup env -i PATH="$PATH" HOME="$HOME" node --env-file="$ENV_FILE" --enable-source-maps \
      "$REPO/apps/api/dist/main.js" >> "$LOGS/api.log" 2>&1 &
    printf '%s\n' "$!" > "$RUN/api.pid"
    cd "$REPO"
    wait_http "$API_ORIGIN/api/v1/health/ready" "The API"
  }

  start_web() {
    if pid_alive web >/dev/null; then
      say "Web app already running."
      return 0
    fi
    port_busy "$WEB_PORT" && die "port $WEB_PORT is in use by another program."
    step "Starting the web app on $WEB_ORIGIN (log: $LOGS/web.log)"
    cd "$REPO/apps/web"
    nohup env -i PATH="$PATH" HOME="$HOME" API_INTERNAL_URL="$API_ORIGIN" WEB_TRUSTED_PROXY_HOPS=0 \
      NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production node "$REPO/apps/web/node_modules/next/dist/bin/next" \
      start --port "$WEB_PORT" --hostname 127.0.0.1 >> "$LOGS/web.log" 2>&1 &
    printf '%s\n' "$!" > "$RUN/web.pid"
    cd "$REPO"
    wait_http "http://127.0.0.1:$WEB_PORT/login" "The web app"
  }

  seed_if_needed() {
    if [ -f "$STATE/seed.json" ]; then
      say "Synthetic data already seeded (never reseeded automatically)."
      return 1
    fi
    step "Seeding synthetic data through the real API"
    (cd "$REPO/apps/web" && clean node --env-file="$ENV_FILE" e2e/uat/seed.ts seed) \
      || die "seeding failed (nothing secret was printed). Fix the cause, then run: bash scripts/uat/uat.sh reseed"
    return 0
  }

  summary() {
    say ""
    say "IOK-HRMS local UAT is running (synthetic data only):"
    say "  Web app:   $WEB_ORIGIN/login"
    say "  Kiosk:     $WEB_ORIGIN/kiosk"
    say "  API:       $API_ORIGIN/api/v1/health/ready (local only)"
    say "  Logs:      $LOGS"
    say "  Credentials (mode 600): $CREDENTIALS"
    say "  Show them again: bash $REPO/scripts/uat/uat.sh credentials"
    say "  Stop (data kept): bash $REPO/scripts/uat/uat.sh stop"
  }

  confirm() {
    if [ "${1:-}" = --yes ]; then return 0; fi
    printf '%s Type "%s" to continue: ' "$2" "$3"
    local answer
    read -r answer
    [ "$answer" = "$3" ] || die "cancelled."
  }

  # ------------------------------------------------------------------ commands
  case "$cmd" in
    start)
      local expect=''
      if [ "${1:-}" = --expect-commit ]; then expect="${2:-}"; fi
      check_prereqs
      if [ -n "$expect" ]; then
        [ "$(git -C "$REPO" rev-parse HEAD)" = "$expect" ] \
          || die "the UAT clone is not at the expected commit $expect."
      fi
      [ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] \
        || die "the UAT clone has local changes; it must be the pinned commit exactly."
      say "UAT clone at commit $(git -C "$REPO" rev-parse HEAD)"
      check_ownership
      ensure_home
      ensure_env
      ensure_database
      build_if_needed
      migrate
      start_api
      local seeded=0
      if seed_if_needed; then seeded=1; fi
      start_web
      summary
      if [ "$seeded" = 1 ]; then
        say ""
        cat "$CREDENTIALS"
      fi
      ;;
    stop)
      check_ownership
      stop_process web
      stop_process api
      if own_container; then
        docker stop "$CONTAINER" >/dev/null && say "stopped container $CONTAINER (volume $VOLUME kept)"
      else
        say "no UAT container"
      fi
      ;;
    status)
      local pid
      if pid="$(pid_alive web)"; then say "web:       running (pid $pid) $WEB_ORIGIN"; else say "web:       stopped"; fi
      if pid="$(pid_alive api)"; then say "api:       running (pid $pid) $API_ORIGIN"; else say "api:       stopped"; fi
      if own_container; then
        say "database:  $CONTAINER $(docker inspect -f '{{.State.Status}}' "$CONTAINER") (127.0.0.1:$PG_PORT, volume $VOLUME)"
      else
        say "database:  no container"
      fi
      if curl -fsS --max-time 2 "$API_ORIGIN/api/v1/health/ready" >/dev/null 2>&1; then say "api ready: yes"; else say "api ready: no"; fi
      [ -f "$STATE/seed.json" ] && say "seeded:    yes ($CREDENTIALS)" || say "seeded:    no"
      ;;
    credentials)
      [ -f "$CREDENTIALS" ] || die "no credentials yet: run 'start' first."
      cat "$CREDENTIALS"
      ;;
    code)
      [ -n "${1:-}" ] || die "usage: uat.sh code <email>"
      (cd "$REPO/apps/web" && clean node --env-file="$ENV_FILE" e2e/uat/seed.ts code "$1")
      ;;
    activity)
      pid_alive api >/dev/null || die "the API is not running: run 'start' first."
      (cd "$REPO/apps/web" && clean node --env-file="$ENV_FILE" e2e/uat/seed.ts activity)
      ;;
    reseed)
      check_prereqs
      confirm "${1:-}" "This deletes ALL UAT data (accounts, attendance) and seeds new synthetic data." reseed
      check_ownership
      stop_process web
      stop_process api
      ensure_database
      (cd "$REPO/apps/web" && clean node --env-file="$ENV_FILE" e2e/uat/seed.ts reset-database --confirm)
      rm -f "$STATE/seed.json" "$CREDENTIALS"
      migrate
      start_api
      seed_if_needed || true
      start_web
      summary
      say ""
      cat "$CREDENTIALS"
      ;;
    reset)
      confirm "${1:-}" "This deletes the UAT container $CONTAINER, volume $VOLUME and the folder $UAT_HOME." delete
      [ -f "$MARKER" ] || die "$UAT_HOME has no UAT marker file; not deleting it."
      check_ownership
      stop_process web
      stop_process api
      if own_container; then docker rm -f "$CONTAINER" >/dev/null && say "removed container $CONTAINER"; fi
      if own_volume; then docker volume rm "$VOLUME" >/dev/null && say "removed volume $VOLUME"; fi
      cd /
      rm -rf "$UAT_HOME"
      say "removed $UAT_HOME"
      ;;
    help | *)
      sed -n '2,13p' "${BASH_SOURCE[0]}"
      ;;
  esac
}

main "$@"
exit $?
