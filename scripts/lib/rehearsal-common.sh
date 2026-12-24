# shellcheck shell=bash
# Shared fail-closed safety helpers for the rehearsal scripts (PR-2; docs/BACKUP-RECOVERY.md):
#   scripts/backup-restore-rehearsal.sh, scripts/backup-restore-rehearsal-selftest.sh and
#   scripts/attendance-migration-timing-rehearsal.sh.
# Sourced, never executed. The caller sets `set -euo pipefail` and defines ROOT (the repository).
#
# What it guarantees:
# - URLs: one strict grammar for every script. postgresql://user[:password]@host[:port]/name
#   with host localhost, 127.0.0.1 or [::1], name ^[a-z][a-z0-9_]*_test$, and no query string,
#   fragment, extra '@' or extra path. Connection strings are then REBUILT from the parsed parts
#   (never derived by editing a URL), so a database name cannot be redirected by a parameter.
# - Passwords never appear in process arguments: tools receive a password-free URL and read
#   the password from a private 0600 PGPASSFILE; Node and Prisma receive the full URL in their
#   environment only.
# - libpq environment variables that can redirect or alter a connection are refused.
# - Databases: names embed this run's 16-byte random token; a database is registered as owned
#   only after this run's own CREATE DATABASE succeeded, it is marked with a comment naming the
#   token, and cleanup drops only names that are in the registry AND carry that marker.

shopt -s inherit_errexit

rs_refuse() { echo "Refusing: $*" >&2; exit 2; }
rs_fail() { echo "FAIL: $*" >&2; exit 1; }

# libpq reads these when the URL leaves something out, or applies them on top of it.
RS_UNSAFE_ENV=(PGHOST PGHOSTADDR PGPORT PGDATABASE PGSERVICE PGSERVICEFILE PGSYSCONFDIR
  PGOPTIONS PGTARGETSESSIONATTRS PGLOADBALANCEHOSTS)
rs_check_env() {
  local variable
  for variable in "${RS_UNSAFE_ENV[@]}"; do
    [[ -z "${!variable:-}" ]] || rs_refuse "$variable is set; it can redirect or alter the connection. Unset it."
  done
}

# apps/api/prisma.config.ts loads apps/api/.env into Prisma's environment (existing variables
# win). A refused variable there would reach Prisma, so it is refused as well.
rs_check_dotenv() { # <file>
  local variable
  [[ -f "$1" ]] || return 0
  for variable in "${RS_UNSAFE_ENV[@]}"; do
    ! grep -qE "^[[:space:]]*(export[[:space:]]+)?${variable}[[:space:]]*=" "$1" \
      || rs_refuse "$1 sets $variable, which Prisma would load; remove it."
  done
}

rs_require_tools() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null || rs_refuse "$tool is not on PATH."
  done
}

# 16 bytes from the kernel's cryptographic random source, as 32 hex digits.
rs_token() {
  local token
  token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [[ "$token" =~ ^[0-9a-f]{32}$ ]] || rs_fail "could not read 16 random bytes"
  echo "$token"
}

rs_decode() { # percent-decoding, as libpq does for the user-info part (value via environment)
  RS_VALUE="$1" node -e 'try { process.stdout.write(decodeURIComponent(process.env.RS_VALUE)) } catch { process.exit(1) }'
}

# rs_parse_url <prefix> <label> <url>: validates the URL and sets <prefix>_USER, _PASS (decoded),
# _PASS_RAW (as written), _HOST (libpq host), _URLHOST (as written), _PORT (may be empty), _DB.
rs_parse_url() {
  local prefix="$1" label="$2" url="$3" rest authority userinfo hostport path host port user pass
  [[ "$url" =~ ^postgres(ql)?:// ]] || rs_refuse "$label is not a postgresql:// URL."
  [[ "$url" != *[?#]* ]] || rs_refuse "$label has a query string or fragment; they are not accepted (they can change the target)."
  [[ "$url" != *[[:space:]]* ]] || rs_refuse "$label contains white space."
  rest="${url#*://}"
  authority="${rest%%/*}"
  [[ "$rest" == */* ]] || rs_refuse "$label names no database."
  path="${rest#*/}"
  [[ "$authority" == *@* ]] || rs_refuse "$label must name a user (user[:password]@host)."
  userinfo="${authority%@*}"
  hostport="${authority##*@}"
  [[ "$userinfo" != *@* ]] || rs_refuse "$label has more than one '@' (encode '@' in a password as %40)."
  if [[ "$hostport" =~ ^\[([^]]*)\](:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[3]}"
    [[ "$host" == "::1" ]] || rs_refuse "$label host [$host] is not local."
  elif [[ "$hostport" =~ ^([^:]*)(:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[3]}"
    case "$host" in localhost|127.0.0.1) ;; *) rs_refuse "$label host $host is not local.";; esac
  else
    rs_refuse "$label host $hostport is not local (or the port is not a number)."
  fi
  [[ -z "$port" ]] || { ((10#$port >= 1 && 10#$port <= 65535)) || rs_refuse "$label port $port is out of range."; }
  [[ "$path" =~ ^[a-z][a-z0-9_]*_test$ ]] || rs_refuse "$label database $path is not a *_test database."
  ((${#path} <= 63)) || rs_refuse "$label database name is longer than 63 characters."
  user="${userinfo%%:*}"
  [[ "$user" =~ ^[A-Za-z0-9._-]+$ ]] || rs_refuse "$label user name has characters this script does not accept."
  pass=""
  [[ "$userinfo" != *:* ]] || pass="${userinfo#*:}"
  printf -v "${prefix}_USER" '%s' "$user"
  printf -v "${prefix}_PASS_RAW" '%s' "$pass"
  if [[ "$pass" == *%* ]]; then
    local decoded
    decoded="$(rs_decode "$pass")" || rs_refuse "$label password has an invalid percent-encoding."
    [[ "$decoded" != *[[:cntrl:]]* ]] || rs_refuse "$label password decodes to a control character."
    printf -v "${prefix}_PASS" '%s' "$decoded"
  else
    printf -v "${prefix}_PASS" '%s' "$pass"
  fi
  printf -v "${prefix}_HOST" '%s' "$host"
  if [[ "$host" == "::1" ]]; then printf -v "${prefix}_URLHOST" '%s' "[::1]"; else printf -v "${prefix}_URLHOST" '%s' "$host"; fi
  printf -v "${prefix}_PORT" '%s' "$port"
  printf -v "${prefix}_DB" '%s' "$path"
  # The project-wide guard (apps/api/scripts/test-database-guard.ts): Railway hosts and
  # production-like environments refused. The URL travels in the environment, never in argv;
  # extra allowed hosts are ignored here.
  ( unset TEST_DATABASE_ALLOWED_HOSTS SHADOW_DATABASE_URL
    DATABASE_URL="$url" exec node "$ROOT/apps/api/scripts/test-database-guard.ts" >/dev/null 2>&1 ) \
    || rs_refuse "$label failed apps/api/scripts/test-database-guard.ts (run it for the reasons)."
}

# Same server and user? (host, port, user; a different password is allowed)
rs_same_server() { # <prefixA> <prefixB>
  local a="$1" b="$2" ah ap au bh bp bu
  ah="${a}_HOST"; ap="${a}_PORT"; au="${a}_USER"; bh="${b}_HOST"; bp="${b}_PORT"; bu="${b}_USER"
  [[ "${!ah}" == "${!bh}" && "${!ap}" == "${!bp}" && "${!au}" == "${!bu}" ]]
}

# rs_url <prefix> <db>: password-free URL for psql, pg_dump and pg_restore (with PGPASSFILE).
rs_url() {
  local u="${1}_USER" h="${1}_URLHOST" p="${1}_PORT"
  echo "postgresql://${!u}@${!h}${!p:+:${!p}}/$2"
}
# rs_secret_url <prefix> <db>: the full URL, for Node and Prisma through the environment only.
rs_secret_url() {
  local u="${1}_USER" w="${1}_PASS_RAW" h="${1}_URLHOST" p="${1}_PORT"
  echo "postgresql://${!u}${!w:+:${!w}}@${!h}${!p:+:${!p}}/$2"
}

# Private, 0600 password file (libpq .pgpass format). Exported as PGPASSFILE only if a URL
# carried a password; PGPASSWORD is then unset so it cannot override the file.
RS_PASSFILE=""
rs_passfile_init() { # <private-dir>
  RS_PASSFILE="$1/pgpass"
  (umask 077; : >"$RS_PASSFILE")
}
rs_pgpass_escape() { local v="${1//\\/\\\\}"; echo "${v//:/\\:}"; }
rs_passfile_add() { # <prefix> <db>
  local w="${1}_PASS" u="${1}_USER" h="${1}_HOST"
  [[ -n "${!w}" ]] || return 0
  [[ -n "$RS_PASSFILE" ]] || rs_fail "internal: password file not initialised"
  printf '%s:*:%s:%s:%s\n' "$(rs_pgpass_escape "${!h}")" "$(rs_pgpass_escape "$2")" \
    "$(rs_pgpass_escape "${!u}")" "$(rs_pgpass_escape "${!w}")" >>"$RS_PASSFILE"
  export PGPASSFILE="$RS_PASSFILE"
  unset PGPASSWORD
}

# A private temporary directory (0700) under REHEARSAL_TMPDIR, TMPDIR or /tmp.
rs_private_dir() {
  local base="${REHEARSAL_TMPDIR:-${TMPDIR:-/tmp}}" dir
  [[ -d "$base" ]] || rs_refuse "temporary directory $base does not exist."
  dir="$(mktemp -d "$base/iok-rehearsal.XXXXXXXXXX")"
  chmod 700 "$dir"
  echo "$dir"
}

# --- Database ownership -----------------------------------------------------------------
RS_TOKEN=""      # this run's token; every database this run creates has it in its name
RS_REGISTRY=""   # file (survives subshells): names this run created, one per line; the
                 # .oids file beside it holds "<kind> <name> <oid>" captured by the CREATE session
RS_ADMIN_URL=""  # password-free URL of the maintenance database on the same server
RS_IN_CRITICAL=0
RS_PENDING_SIGNAL=""
rs_owner_init() { # <private-dir> <admin-url>
  RS_TOKEN="${RS_TOKEN:-$(rs_token)}"
  [[ "$RS_TOKEN" =~ ^[0-9a-f]{32}$ ]] || rs_fail "internal: invalid run token"
  RS_REGISTRY="$1/owned-databases"
  (umask 077; : >"$RS_REGISTRY"; : >"$RS_REGISTRY.roles"; : >"$RS_REGISTRY.role-databases"; : >"$RS_REGISTRY.oids")
  RS_ADMIN_URL="$2"
}
rs_marker() { echo "iok-rehearsal-owner:$RS_TOKEN"; }
rs_db_count() { # <name>  -> 0 or 1
  psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" <<<"SELECT count(*) FROM pg_database WHERE datname = :'name';"
}
# rs_create_db <name> [<template>]: creates a NEW database or exits 1. Never returns for a name
# that already existed or a CREATE that failed, and registers the name only after success.
rs_create_db() {
  local name="$1" template="${2:-}" count
  [[ "$name" =~ ^iok_[a-z0-9_]+_test$ && ${#name} -le 63 ]] || rs_fail "internal: bad database name $name"
  [[ "$name" == *"$RS_TOKEN"* ]] || rs_fail "internal: $name does not carry this run's token"
  [[ -z "$template" || "$template" =~ ^[a-z][a-z0-9_]*_test$ ]] || rs_fail "internal: bad template $template"
  count="$(rs_db_count "$name")" || rs_fail "could not check whether $name exists"
  [[ "$count" == 0 ]] || rs_fail "$name already exists; this run does not use or drop a database it did not create"
  # A signal arriving now is held until the name is registered, so cleanup cannot miss it.
  local error oid
  RS_IN_CRITICAL=1
  # The marker and the OID are written and read in the same session, right after this run's
  # own CREATE and before any held signal is acted on: cleanup later requires the database to
  # still be that object (not one recreated under the same name) and to carry the marker.
  if oid="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 2>"$RS_REGISTRY.err" \
       <<<"CREATE DATABASE \"$name\"${template:+ TEMPLATE \"$template\"};
COMMENT ON DATABASE \"$name\" IS '$(rs_marker)';
SELECT oid FROM pg_database WHERE datname = '$name';")"; then
    echo "$name" >>"$RS_REGISTRY"
    echo "database $name $oid" >>"$RS_REGISTRY.oids"
    RS_IN_CRITICAL=0
  else
    RS_IN_CRITICAL=0
    error="$(tr '\n' ' ' <"$RS_REGISTRY.err")"
    # If the CREATE itself succeeded but the session failed afterwards (e.g. the COMMENT), the
    # database stays unregistered: this run never drops it (the safe direction), and the
    # failure is reported.
    rs_signal_pending
    rs_fail "could not create $name: $error"
  fi
  rs_signal_pending
  [[ "$oid" =~ ^[0-9]+$ ]] || rs_fail "internal: no OID for $name"
}
rs_owned() { # <name>: registered by this run, still the object it created (OID), and marked
  local marker
  [[ -n "$RS_REGISTRY" && -f "$RS_REGISTRY" ]] || return 1
  grep -qxF -- "$1" "$RS_REGISTRY" || return 1
  marker="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" \
    <<<"SELECT oid || ' ' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = :'name';")" || return 1
  grep -qxF -- "database $1 ${marker%% *}" "$RS_REGISTRY.oids" || return 1
  [[ "${marker#* }" == "$(rs_marker)" ]]
}
# Drops every database this run created; never a database merely matching a name pattern.
rs_drop_owned() {
  local name
  [[ -n "$RS_REGISTRY" && -f "$RS_REGISTRY" ]] || return 0
  while IFS= read -r name; do
    [[ -n "$name" ]] || continue
    [[ "$(rs_db_count "$name" 2>/dev/null)" == 1 ]] || continue
    if rs_owned "$name"; then
      psql "$RS_ADMIN_URL" -qX >/dev/null 2>&1 <<<"DROP DATABASE IF EXISTS \"$name\" WITH (FORCE);" \
        || rs_cleanup_failed "could not drop $name, which this run created; drop it by hand"
    else
      echo "WARNING: $name was not dropped: it does not carry this run's ownership marker" >&2
    fi
  done <"$RS_REGISTRY"
}

# Signals: INT, TERM and HUP end the run through the EXIT trap (cleanup), except while a
# database is being created, when the signal is held until the name is registered.
rs_on_signal() {
  if ((RS_IN_CRITICAL)); then RS_PENDING_SIGNAL="$1"; return; fi
  case "$1" in INT) exit 130 ;; HUP) exit 129 ;; *) exit 143 ;; esac
}
rs_signal_pending() {
  [[ -z "$RS_PENDING_SIGNAL" ]] || rs_on_signal "$RS_PENDING_SIGNAL"
}
rs_install_traps() { # <cleanup-function> (it should call rs_drop_owned, then rs_drop_owned_roles)
  # shellcheck disable=SC2064
  trap "trap '' INT TERM HUP; $1; rs_cleanup_status" EXIT
  trap 'rs_on_signal INT' INT
  trap 'rs_on_signal TERM' TERM
  trap 'rs_on_signal HUP' HUP
}

# Cleanup that could not remove something this run created fails the run (exit 1), whatever
# the run's result was: a leftover is never reported as a clean pass.
RS_CLEANUP_FAILED=0
rs_cleanup_failed() { echo "FAIL (cleanup): $*" >&2; RS_CLEANUP_FAILED=1; }
rs_cleanup_status() { # last in the EXIT trap; without an exit here, the run's own status stands
  if ((RS_CLEANUP_FAILED)); then exit 1; fi
}

# rs_connected <url> <expected-name>: the server answered for exactly that database.
rs_connected() {
  local actual
  actual="$(psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT current_database();")" || return 1
  [[ "$actual" == "$2" ]]
}

# Major versions: pg_dump must be at least the server's.
rs_require_dump_version() { # <url>
  local server dump
  server="$(psql "$1" -qAtX -v ON_ERROR_STOP=1 <<<"SHOW server_version_num;")" || rs_refuse "the server could not be reached."
  server=$((server / 10000))
  dump="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
  ((dump >= server)) || rs_refuse "pg_dump $dump is older than server $server; put a matching client on PATH."
  RS_SERVER_MAJOR="$server"; RS_DUMP_MAJOR="$dump"
}

# --- Single-use roles for Prisma (review finding L1) ---------------------------------------
# Prisma's CLI hands the datasource URL, password included, to its schema engine as a
# command-line argument (measured with Prisma 7.10.1). Prisma therefore never receives the
# caller's password: it gets a role this run creates, that can do only what the run needs, and
# that is dropped by cleanup. The role follows the database ownership rules (token in the name,
# registered only after its own CREATE ROLE succeeded, OID recorded, marked with a comment;
# dropped only if all three still hold).
#
# Its password is usable only while one Prisma (or pg_restore) command runs. The role is
# created NOLOGIN without a password; rs_role_open sets a fresh random password and LOGIN, and
# rs_role_close sets NOLOGIN and PASSWORD NULL again, ends any session the role still has, and
# fails the run if the role was connected to a database other than the ones it was opened for.
# A password read from a process list during one command is useless afterwards. The SQL never
# carries the password, only its SCRAM-SHA-256 verifier (so it cannot reach a server log), and
# it is sent on stdin.
RS_ROLE_PASS=""
RS_ROLE_OPEN_DBS=""
rs_role_count() { # <name> -> 0 or 1
  psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" <<<"SELECT count(*) FROM pg_roles WHERE rolname = :'name';"
}
rs_scram_verifier() { # password via RS_PW in the environment -> SCRAM-SHA-256 verifier
  node -e '
    const c = require("node:crypto");
    const salt = c.randomBytes(16), iterations = 4096;
    const salted = c.pbkdf2Sync(process.env.RS_PW, salt, iterations, 32, "sha256");
    const clientKey = c.createHmac("sha256", salted).update("Client Key").digest();
    const storedKey = c.createHash("sha256").update(clientKey).digest();
    const serverKey = c.createHmac("sha256", salted).update("Server Key").digest();
    process.stdout.write(`SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`);'
}
rs_create_role() { # <name>: exits 1 unless this run created the role (NOLOGIN, no password)
  local name="$1" count oid server
  [[ "$name" =~ ^iok_[a-z0-9_]+$ && ${#name} -le 63 && "$name" == *"$RS_TOKEN"* ]] || rs_fail "internal: bad role name $name"
  # Before PostgreSQL 15 every role may create objects in public, which could outlive the role.
  server="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 <<<"SHOW server_version_num;")" || rs_fail "could not read the server version"
  ((server >= 150000)) || rs_refuse "the server is older than PostgreSQL 15; single-use roles are not created on it."
  count="$(rs_role_count "$name")" || rs_fail "could not check whether role $name exists"
  [[ "$count" == 0 ]] || rs_fail "role $name already exists; this run does not use or drop a role it did not create"
  RS_IN_CRITICAL=1
  if oid="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 2>"$RS_REGISTRY.err" \
       <<<"CREATE ROLE \"$name\" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4 PASSWORD NULL;
COMMENT ON ROLE \"$name\" IS '$(rs_marker)';
SELECT oid FROM pg_roles WHERE rolname = '$name';")"; then
    echo "$name" >>"$RS_REGISTRY.roles"
    echo "role $name $oid" >>"$RS_REGISTRY.oids"
    RS_IN_CRITICAL=0
  else
    RS_IN_CRITICAL=0
    rs_signal_pending
    rs_fail "could not create role $name (the rehearsal user needs CREATEROLE): $(tr '\n' ' ' <"$RS_REGISTRY.err")"
  fi
  rs_signal_pending
  [[ "$oid" =~ ^[0-9]+$ ]] || rs_fail "internal: no OID for role $name"
}
rs_role_uses_db() { echo "$1 $2" >>"$RS_REGISTRY.role-databases"; } # <role> <db>: grants to revoke
rs_passfile_without() { # <role>: rewrite the password file without that role's lines
  [[ -n "$RS_PASSFILE" && -f "$RS_PASSFILE" ]] || return 0
  grep -v -F -- ":$1:" "$RS_PASSFILE" >"$RS_PASSFILE.next" || true
  cat "$RS_PASSFILE.next" >"$RS_PASSFILE"
  : >"$RS_PASSFILE.next"
}
# rs_role_open <prefix> <role> <db>...: a fresh password and LOGIN (15 minutes at most), and
# password-file lines for libpq tools on those databases. Sets RS_ROLE_PASS.
rs_role_open() {
  local prefix="$1" name="$2" verifier until db
  local h="${prefix}_HOST"
  shift 2
  rs_role_owned "$name" || rs_fail "internal: role $name is not this run's"
  [[ -n "$RS_PASSFILE" ]] || rs_fail "internal: password file not initialised"
  RS_ROLE_PASS="$(rs_token)"
  verifier="$(RS_PW="$RS_ROLE_PASS" rs_scram_verifier)" || rs_fail "could not compute a password verifier"
  [[ "$verifier" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]] || rs_fail "internal: bad password verifier"
  until="$(date -u -d '+15 minutes' '+%Y-%m-%d %H:%M:%S+00')"
  psql "$RS_ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null \
    <<<"ALTER ROLE \"$name\" LOGIN PASSWORD '$verifier' VALID UNTIL '$until';" || rs_fail "could not open role $name"
  rs_passfile_without "$name"
  for db in "$@"; do
    printf '%s:*:%s:%s:%s\n' "$(rs_pgpass_escape "${!h}")" "$(rs_pgpass_escape "$db")" "$name" "$RS_ROLE_PASS" >>"$RS_PASSFILE"
  done
  export PGPASSFILE="$RS_PASSFILE"
  RS_ROLE_OPEN_DBS="$*"
}
# rs_role_close <role>: NOLOGIN, no password, sessions ended; fails if the role was connected
# anywhere but the databases it was opened for.
rs_role_close() {
  local name="$1" elsewhere
  [[ "$(rs_role_count "$name" 2>/dev/null)" == 1 ]] || return 0
  rs_role_owned "$name" || { echo "WARNING: role $name is not this run's; not changed" >&2; return 0; }
  psql "$RS_ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null <<<"ALTER ROLE \"$name\" NOLOGIN PASSWORD NULL;" \
    || rs_fail "could not close role $name"
  RS_ROLE_PASS=""
  rs_passfile_without "$name"
  elsewhere="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$name" -v dbs="$RS_ROLE_OPEN_DBS" \
    <<<"SELECT coalesce(string_agg(DISTINCT datname, ' '), '') FROM pg_stat_activity WHERE usename = :'name' AND NOT (datname = ANY (string_to_array(:'dbs', ' ')));")" \
    || rs_fail "could not check the sessions of role $name"
  rs_role_end_sessions "$name" || rs_fail "could not end every session of role $name"
  RS_ROLE_OPEN_DBS=""
  [[ -z "$elsewhere" ]] || rs_fail "single-use role $name was connected to another database ($elsewhere) while it was open"
  elsewhere="$(rs_role_objects_elsewhere "$name")" || rs_fail "could not check the objects of role $name"
  [[ -z "$elsewhere" ]] || rs_fail "single-use role $name owns or holds objects in a database it was not given ($elsewhere)"
}
# rs_role_end_sessions <role>: terminates every session of the role and waits until none is
# left. Login checks (NOLOGIN, no password, VALID UNTIL) do not end established sessions, so
# this is what ends them; an error (e.g. no privilege to terminate) or a survivor fails.
rs_role_end_sessions() {
  local left
  psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" >/dev/null \
    <<<"SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE usename = :'name';" || return 1
  left="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" \
    <<<"SELECT count(*) FROM pg_stat_activity WHERE usename = :'name';")" || return 1
  [[ "$left" == 0 ]]
}
# rs_role_objects_elsewhere <role>: databases, other than those recorded for the role with
# rs_role_uses_db, in which it owns objects or holds privileges (pg_shdepend; large objects
# included), e.g. something left behind through PUBLIC CONNECT on another database.
rs_role_objects_elsewhere() {
  local given=""
  [[ -f "$RS_REGISTRY.role-databases" ]] && given="$(awk -v r="$1" '$1 == r { print $2 }' "$RS_REGISTRY.role-databases" | tr '\n' ' ')"
  psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" -v dbs="$given" \
    <<<"SELECT coalesce(string_agg(DISTINCT d.datname, ' '), '') FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
  WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = (SELECT oid FROM pg_roles WHERE rolname = :'name')
    AND NOT (d.datname = ANY (string_to_array(:'dbs', ' ')));"
}
rs_role_owned() { # registered by this run, still the role it created (OID), and marked
  local marker
  [[ -f "$RS_REGISTRY.roles" ]] && grep -qxF -- "$1" "$RS_REGISTRY.roles" || return 1
  marker="$(psql "$RS_ADMIN_URL" -qAtX -v ON_ERROR_STOP=1 -v name="$1" \
    <<<"SELECT oid || ' ' || coalesce(shobj_description(oid, 'pg_authid'), '') FROM pg_roles WHERE rolname = :'name';")" || return 1
  grep -qxF -- "role $1 ${marker%% *}" "$RS_REGISTRY.oids" || return 1
  [[ "${marker#* }" == "$(rs_marker)" ]]
}
rs_drop_role() { # <name>: close it, revoke its grants in the databases it used, then drop it
  local name="$1" role db
  [[ "$(rs_role_count "$name" 2>/dev/null)" == 1 ]] || return 0
  if ! rs_role_owned "$name"; then
    echo "WARNING: role $name was not dropped: it is not the role this run created and marked" >&2
    return 0
  fi
  psql "$RS_ADMIN_URL" -qX >/dev/null 2>&1 <<<"ALTER ROLE \"$name\" NOLOGIN PASSWORD NULL;" \
    || rs_cleanup_failed "could not disable role $name"
  rs_role_end_sessions "$name" 2>/dev/null || rs_cleanup_failed "could not end every session of role $name"
  if [[ -f "$RS_REGISTRY.role-databases" ]]; then
    while read -r role db; do
      [[ "$role" == "$name" && "$(rs_db_count "$db" 2>/dev/null)" == 1 ]] || continue
      psql "${RS_ADMIN_URL%/*}/$db" -qX -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<<"DROP OWNED BY \"$name\";" \
        || rs_cleanup_failed "could not drop the objects of role $name in $db"
    done <"$RS_REGISTRY.role-databases"
  fi
  psql "$RS_ADMIN_URL" -qX -v ON_ERROR_STOP=1 >/dev/null 2>&1 <<<"DROP ROLE IF EXISTS \"$name\";" \
    || rs_cleanup_failed "could not drop role $name, which this run created (objects elsewhere?); drop it by hand"
}
rs_drop_owned_roles() {
  local name
  [[ -n "$RS_REGISTRY" && -f "$RS_REGISTRY.roles" ]] || return 0
  while IFS= read -r name; do [[ -z "$name" ]] || rs_drop_role "$name"; done <"$RS_REGISTRY.roles"
}
# rs_role_url <prefix> <role> <db>: the URL Prisma gets (the open single-use password only).
rs_role_url() {
  local h="${1}_URLHOST" p="${1}_PORT"
  [[ -n "$RS_ROLE_PASS" ]] || rs_fail "internal: role $2 is not open"
  echo "postgresql://$2:$RS_ROLE_PASS@${!h}${!p:+:${!p}}/$3"
}

# rs_migrations_current <url> <migrations-dir>: what `prisma migrate status` reports as "up to
# date", checked directly: every migration folder applied once (finished, not rolled back) with
# Prisma's checksum (sha256 of migration.sql), no other applied migration, none unfinished.
rs_migrations_current() {
  local url="$1" dir="$2" expected applied unfinished entry
  expected="$(for entry in "$dir"/*/; do
      [[ -f "$entry/migration.sql" ]] || continue
      echo "$(basename "$entry") $(sha256sum "$entry/migration.sql" | cut -d' ' -f1)"
    done | LC_ALL=C sort)"
  applied="$(psql "$url" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT migration_name || ' ' || checksum FROM _prisma_migrations WHERE rolled_back_at IS NULL AND finished_at IS NOT NULL;" | LC_ALL=C sort)" || return 1
  unfinished="$(psql "$url" -qAtX -v ON_ERROR_STOP=1 <<<"SELECT count(*) FROM _prisma_migrations WHERE rolled_back_at IS NULL AND finished_at IS NULL;")" || return 1
  [[ -n "$expected" && "$applied" == "$expected" && "$unfinished" == 0 ]]
}
