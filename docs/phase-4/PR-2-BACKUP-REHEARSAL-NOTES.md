# PR-2: Backup and restore rehearsal coverage (notes and evidence)

**Scope:** MVP-ACCEPTANCE-AND-GATE-PLAN §7 PR-2 only. Baseline `main` `13a6277` (after PR #75). Script, test and documentation changes only:

- no migration;
- no schema change;
- no application behaviour change;
- no new dependency.

**Gates:** this PR closes, lowers or waives no gate. TF1–TF6, P4-R1–P4-R5, B13-5 and the four attendance performance gates **stay open**. This is not a pilot-readiness or production-readiness decision.

**Data:** synthetic only, on a disposable local PostgreSQL 17 container. No real employee data was read, downloaded or restored. Nothing connected to Railway or any production database.

## 1. What changed

| File                                                    | Change                                                                                                                                                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/backup-restore-rehearsal.sh`                   | Fail-closed target guard; attendance, kiosk and PIN fingerprint; schema catalogue fingerprint; unprinted all-table row digest; required guards; invariant view; 69 rolled-back probes; `--verify-only` mode |
| `scripts/backup-restore-rehearsal-selftest.sh`          | New. Guard, positive, negative, secret-leak and cleanup tests of the rehearsal                                                                                                                              |
| `scripts/attendance-migration-timing-rehearsal.sh`      | New. TF6-style synthetic timing of the 19 attendance migrations on a restored synthetic dump                                                                                                                |
| `scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql` | New. Synthetic S31-scale pre-attendance seed (adapted from `s31-acceptance.perf-spec.ts`)                                                                                                                   |
| `apps/api/test/support/scratch-database.ts`             | `IOK_KEEP_SCRATCH_DATABASES=1` keeps a spec's scratch database for the rehearsal. Off by default; CI never sets it                                                                                          |
| `package.json`                                          | `ops:backup-rehearsal-selftest` and `ops:attendance-migration-timing` aliases                                                                                                                               |
| `docs/BACKUP-RECOVERY.md`                               | The new coverage, data sets, self-test and timing rehearsal                                                                                                                                                 |

Kept unchanged:

- the original fingerprint;
- every Phase 1–3 probe and check;
- the drift and migrate-status checks.

The new checks run after them.

## 2. Design choices

- **Which tables.** All 33 attendance, kiosk and PIN tables from the current schema:
  - policies, revisions, bindings and assignment context history;
  - devices, device health, location networks, nonces, number reservations, identities, device locks, interaction tokens, authentication attempts and security events;
  - events, sessions, breaks and exceptions;
  - recompute requests, request keys, days, allocations and day assignments;
  - job runs and watermarks;
  - presence confirmations and correction requests;
  - link history;
  - approvals and approval revisions;
  - recalculations and recalculation days;
  - allocation decisions.
- **Secrets.** These columns are never printed:
  - PIN hashes;
  - enrollment and rotation code hashes;
  - device public keys;
  - nonce and token hashes;
  - number HMACs;
  - source addresses;
  - security-event details;
  - audit IP addresses, user agents and details.

  They are compared only inside an unprinted digest. Only the names of tables that differ are reported. Peppers are not in the database.

- **Comparisons cannot be satisfied by an empty restore.** Every comparison is source against restore. The absolute checks (required guards, the empty invariant view, behavioural probes) also run on the restore. A probe counts only when a guard function raised the refusal (`PG_EXCEPTION_CONTEXT` names a PL/pgSQL `RAISE`). Any other error is reported as ERROR, not as a refusal.
- **Probes never change data.** They all run in one transaction that ends in `ROLLBACK`, with subtransactions and a 10 s lock timeout. A statement that a guard fails to refuse is undone at once. The identities are rechecked afterwards.
- **Empty tables.** Some probes need a row to exist. A core table with no row fails the run unless `--allow-empty-attendance` is given, and the script then says the run is not evidence. The other probes report a NOTE. The self-test runs seven data sets so that every probe is refused on at least one.
- **Expired idempotency keys.** Deleting an expired `attendance_request_keys` row is allowed by design (P4-D24). That probe therefore targets an unexpired key.
- **Re-deparsing.** `pg_dump` and `pg_restore` can print a constraint's `IN` list with per-element casts. Catalogue definitions are normalised for casts and parentheses before comparison, and for nothing else.

## 3. Verification (local; not CI)

**Environment.**

- Linux 6.18 x86_64 cloud container, 4 vCPU, 16 GB RAM.
- PostgreSQL 17.12 server in a disposable Docker container (`postgres:17-alpine`, 127.0.0.1).
- PostgreSQL 17.12 client tools. The host's default client is 16, which cannot dump a 17 server. The script refuses an older client.
- Node 24.

Timings are single runs on a shared machine. They are **diagnostic**, not performance acceptance.

**Synthetic data sets.** Seven complete synthetic attendance data sets, kept with `IOK_KEEP_SCRATCH_DATABASES=1` from these integration specs:

- `mvp-acceptance` (the broadest);
- attendance correction acceptance;
- allocation decisions;
- approvals;
- recalculations;
- kiosk authentication;
- presence.

Those runs passed 185 of 187 tests. Two `attendance-recalculations` "stale preview" tests failed once with `409 RECALCULATION_NOT_ELIGIBLE`. They then passed 21 of 21 on clean `main`, and twice on this branch with the switch off and on. This is recorded as an intermittent test, unrelated to this change. It is not fixed here.

| Check                                                                                                | Result                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full rehearsal on the `mvp-acceptance` data set (strict)                                             | **Pass.** Dump 876 KB in 328 ms, restore 1,855 ms. All fingerprints, the catalogue and 95 table digests match. 106 guards present and enabled. Invariant view empty. 60 of 69 probes refused (the other 9 had no row). No drift |
| Self-test (`backup-restore-rehearsal-selftest.sh`, 7 data sets)                                      | **55 passed, 0 failed** (details below)                                                                                                                                                                                         |
| TF6-style synthetic migration timing                                                                 | **Pass** (§4)                                                                                                                                                                                                                   |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`                                                   | Pass                                                                                                                                                                                                                            |
| `pnpm test` (unit)                                                                                   | Pass: contracts 195, web 295, api 665                                                                                                                                                                                           |
| Integration regression (`kiosk-authentication`, `mvp-acceptance`, `attendance-presence`), switch off | Pass: 79 tests. Scratch databases dropped as before                                                                                                                                                                             |
| `bash -n` on the three scripts                                                                       | Pass                                                                                                                                                                                                                            |
| ShellCheck 0.12.0 (free, local) at warning level                                                     | Clean. Info-level only: the deliberate `cond && ok \|\| bad` pattern, one `ls \| wc`, one quoted SQL `$` and one `printf` format                                                                                                |
| gitleaks and `pnpm audit`                                                                            | See the PR description                                                                                                                                                                                                          |

**Self-test detail.**

- **Guard (15 cases, each exit 2, and no database created or dropped).** Refused:
  - remote, Railway internal and Railway proxy hosts;
  - a database that is not `*_test`, and a production-like name;
  - a `host=` URL parameter, and host smuggling in the user-info part;
  - `PGHOSTADDR` and `PGSERVICE`;
  - `NODE_ENV=production` and a Railway runtime variable;
  - in verify-only mode: the same database twice, a restore that is not `*_test`, and a restore on another host;
  - no URL.
- **Positive.**
  - The full strict rehearsal passes.
  - The restored database, the private dump directory and the dump are removed.
  - Six more data sets pass. Each refused 46–54 probes.
  - **All 69 probes were refused on at least one data set.**
  - Verify-only passes twice on an untouched copy, so the probes changed nothing.
- **Negative: a defective restore never passes.** Each defect fails with exit 1 and a specific message:
  - lost rows: an attendance event, a kiosk security event, an approval revision, an audit event;
  - changed or corrupted values: a timed session, a PIN hash, a device key and a number HMAC (the last three caught by the unprinted digest);
  - lost schema objects: a table, a guard trigger, a unique index, a foreign key, an exclusion constraint, the invariant view;
  - a disabled guard trigger;
  - an empty, schema-only restore.
- **The same defect in source and restore.** The absolute checks catch:
  - a missing append-only trigger, kiosk guard, PIN TRUNCATE guard or exclusion constraint;
  - a guard function emptied of its checks;
  - a PIN guard that allows a PIN to be removed;
  - a K2 invariant violation.
- **Secrets.** The source's 19 secret values (PIN hashes, device keys in hex and base64, code, nonce and token hashes, number HMACs) appear in none of the 47 run outputs. No Argon2 prefix appears.
- **Cleanup.** All 31 database copies made by the self-test were dropped.

Defects found and fixed while building this (in this PR's new code; never on `main`):

- The self-test's cleanup lost its list of copies in a subshell, so copies were left behind. It now drops exactly the databases named with the run's unique prefix and checks that none remain.
- A row-digest mismatch exited silently under `pipefail` instead of printing its FAIL line. It was still a failure, never a false pass. It now prints the line.

## 4. TF6-style synthetic migration timing (diagnostic)

`scripts/attendance-migration-timing-rehearsal.sh`, same environment.

1. **Source.** A new database was migrated through `20261124120000_notifications` (40 migrations, the last before attendance). It was seeded with synthetic S31-scale data in 136 s:
   - 400 persons and 800 assignments;
   - 995,200 shift occurrences and 995,200 revisions;
   - 1,500 templates and 2,000 overlap authorizations;
   - 401 accounts, 400 of them linked;
   - 200,000 audit events.

   The database was 1,012 MB.

2. **Backup.** The dump was 141 MB, taken in 14.1 s. It was restored into a second new database in 66.4 s.
3. **Attendance migrations on the restore.** `prisma migrate deploy` applied 19 migrations. Wall time was 2.6 s including the Prisma CLI. The server-side sum was 1,052 ms. The largest:

   | Migration                      | Time   |
   | ------------------------------ | ------ |
   | `kiosk_authentication`         | 258 ms |
   | `presence_confirmations`       | 175 ms |
   | `assignment_context_history`   | 147 ms |
   | `attendance_policy_foundation` | 91 ms  |
   | `attendance_capture`           | 82 ms  |

   The script prints every migration's time.

4. **Checks.** All passed:
   - row counts preserved;
   - every assignment has context history, and every linked account has link history (both backfilled by the migrations);
   - the attendance and schedule invariant views are empty;
   - no drift, and migrate status is up to date.
5. Both databases and the dump were removed.

**What this is, and what it is not:**

| Evidence                                                                         | Status                                                                                                                                                |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synthetic first-deployment rehearsal (E8 form of TF6)                            | **Recorded here as local diagnostic evidence.** Whether it satisfies TF6 for a first deployment is the Owner's ruling (§9 E8). TF6 **stays Open**     |
| TF6 on a restored **real** backup                                                | **Outstanding.** Required before every later migration on real data. It needs a real backup and the Owner's authorization to handle it. Not attempted |
| Restore drill on the deployed platform (provider backups, MFA and pepper escrow) | **Outstanding** (D-10, stage 2)                                                                                                                       |
| Formal performance acceptance (P4-R4, the four gates)                            | **Not affected.** These timings are diagnostic and were not taken on the reference host                                                               |
| B13-5 / TF3 (rehearsal as `iok_app`)                                             | **Outstanding** (PR-4). This PR's probes are the ones PR-4 will run as the application role                                                           |

## 5. Limitations

- **Local only.** The rehearsal is not run in CI. The CI runner's PostgreSQL client is version 16, and the scripts need a client at least as new as the server. CI still runs the existing lint, typecheck, test, migration, build, browser, performance-smoke and secret-scan checks on this PR.
- **Superuser.** The rehearsal runs as the local container superuser. As `iok_app` (B13-5) the TRUNCATE and catalogue behaviour may differ. That is PR-4.
- **Not covered.** Document files are not in the dump, which was already the case. Peppers and the MFA key live outside the database. Their escrow is an operator task (D-10).
- **Probe reach.** A probe needs a matching row. Strict mode guarantees the core tables. Nine non-core probes are proven only on the other six data sets, not on the `mvp-acceptance` set alone.
- **Timings.** A single run on a shared 4 vCPU container. They are not comparable with the P4-R4 reference host.
