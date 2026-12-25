# IOK-HRMS — Backup and Disaster Recovery Runbook (Phases 1 and 2)

Status: Phase 1, Batch 10. Two kinds of step appear below:

- **Implemented:** works today and was rehearsed locally with synthetic data.
- **Needs approval [operator]:** a procedure that IOK must approve and staff before go-live.

Nothing here has been run against a production database.

## 1. What must be protected

| Asset                                                         | Where                              | Why it matters                                                                                                                                 |
| ------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL database                                           | Managed PostgreSQL service         | All accounts, roles, grants, sessions, invitations, encrypted TOTP secrets, hashed recovery codes, and the append-only audit log               |
| `MFA_ENCRYPTION_KEY` (and any `MFA_ENCRYPTION_PREVIOUS_KEYS`) | Railway variables + offline escrow | Decrypts every enrolled Google Authenticator secret. **Without it, a database backup cannot restore MFA**: every enrolled person must be reset |
| Database credentials                                          | Railway variables                  | Access to all data                                                                                                                             |
| Owners' recovery codes                                        | Printed, in each Owner's safe      | The only self-service way back in if an Owner loses their phone                                                                                |

| **Document files** (Phase 2) | The document store (Google Drive Shared Drive in production; never the database) | The database holds only document **metadata** (titles, versions, SHA-256, sizes, verification history). **A database backup does not contain the files**, and restoring it does not restore them |

Application code is in Git and can be rebuilt. It is not part of the backup.

**Phase 2 (Batch 2.13).** Document storage is disabled in production (P28, P30, P43). Before
it is enabled, IOK must approve an **independent backup of the Drive files** (retention,
versioning, who may restore), coordinated with the database backups. After any database
restore, run the documents reconciliation in dry-run mode against the store. It reports
committed versions whose object is missing or whose SHA-256 differs, and objects with no
committed version. Resolve each one before reopening uploads. Downloads already refuse content
whose SHA-256 or size does not match the recorded version.

## 2. Backups

### Automated (platform) [operator]

- Enable the managed PostgreSQL service's automated daily backups or point-in-time recovery,
  at the longest retention IOK approves.
- Confirm that backups are encrypted at rest by the provider and that only named IOK
  administrators can restore them.

### Manual logical backup (implemented; rehearsed)

Before each release with a migration, and on a schedule IOK approves, run from a trusted
workstation (through `railway connect Postgres --tunnel-only` or another private path):

```bash
pg_dump --format=custom --no-owner --no-privileges --file="iok-hrms-$(date +%Y%m%d-%H%M).dump" "<owner or administrator URL, from the environment>"
```

The API's runtime role cannot read `_prisma_migrations`, so `pg_dump` with the API's
`DATABASE_URL` is refused (rehearsed by `scripts/database-roles-rehearsal.sh`). The owner role
`iok_owner` can sign in only during a release window (SECURITY-OPERATIONS "Database roles",
R-TF3-3): take the **pre-release** backup as the owner inside the window, with that window's
password (rehearsed), and any **scheduled** backup as the administrator (`postgres`), whose
credential stays in the PostgreSQL service. Pass the URL through the environment or a password
file, never on a command line, and never echo it into a log or a shell history.

Encrypt it immediately. The dump contains personal data and hashes:

```bash
age --recipient "<IOK backup public key>" --output iok-hrms-<stamp>.dump.age iok-hrms-<stamp>.dump && shred -u iok-hrms-<stamp>.dump
```

`gpg --encrypt` with an IOK backup key is an acceptable alternative.

- **Storage [operator].** Use IOK-controlled storage with access limited to named
  administrators (for example a dedicated bucket with versioning and object lock). Never use
  the application's own infrastructure or personal devices.
- **Never** store the MFA key in the same place as the dumps (§4).

## 3. Restore

### Restore drill (implemented; rehearsed)

`scripts/backup-restore-rehearsal.sh` (`pnpm ops:backup-rehearsal`) works only on
**disposable local `*_test` databases**. The connection URL is passed in the environment,
because process arguments are visible to every user of the machine:

```bash
REHEARSAL_SOURCE_URL='postgresql://user:password@127.0.0.1:5432/iok_example_test' pnpm ops:backup-rehearsal
```

A URL without a password may be given as an argument instead; one with a password is refused
there. Exit status: **0** passed, and evidence for this data set; **1** failed; **2** refused
before any database was changed; **3** passed only as a diagnostic (see
`--allow-empty-attendance` and pin overrides below), **not** evidence; 130/143/129 on
INT/TERM/HUP.

The drill does the following:

1. **Fingerprint the source:**
   - migrations (count and last name);
   - row counts of users, sessions, invitations, grants, roles, audit events, TOTP credentials
     and recovery codes;
   - from Phase 2, Batch 2.1: the organization and legal employer (with checksums), and counts
     of programs, positions, work locations and program–location links;
   - from Phase 2, Batch 2.3: Persons (count, adults, checksum), protected details (checksum),
     contact points, emergency contacts, duplicate reviews, and record revisions (checksum);
   - from Phase 2, Batch 2.4: engagements and assignments (count, active, checksum);
   - from Phase 2, Batch 2.5: account links (count, checksum of `users.person_id` and
     versions) and grant revocation reasons and scope ids (checksum);
   - from Phase 2, Batches 2.7 and 2.8: supervision and oversight (count, active, checksum);
   - from Phase 2, Batch 2.10 (added in Batch 2.13): document categories, qualification types,
     eligibility requirements, storage objects, documents, versions, document verifications,
     qualifications, qualification revisions, qualification verifications and evidence (counts
     and checksums), and idempotency keys;
   - checksums of the permission catalogue, role-permission links and grants;
   - the constraint count and the trigger names.
2. **Dump and restore.** `pg_dump --format=custom` into a private (0700) temporary directory,
   then `pg_restore` into a new database that this run creates.
3. **Compare.** Fingerprint the restore and compare it with the source.
4. **Check the restored database:**
   - the audit log still rejects UPDATE and DELETE;
   - protected legal identity is still enforced (a direct legal-name change and an employer
     deletion are refused; Batch 2.1);
   - person history and duplicate reviews are still append-only, Persons cannot be truncated,
     and the age-protection function is present and protective (Batch 2.3);
   - (Batch 2.13) the eleven documents and qualifications tables refuse TRUNCATE; verification
     history refuses UPDATE; the version, verification, evidence and storage guards are present;
     and the metadata is consistent (each document's version count matches its versions; each
     version's storage object is committed with the same SHA-256 and size; each version belongs
     to its document's Person; each qualification has its current revision). The script states
     that **document files are not in the dump**;
   - engagements and assignments cannot be truncated, and their containment, lifecycle and
     position-deactivation triggers are present (Batch 2.4);
   - the account-link unique index and guard trigger and the `ACCOUNT_UNLINKED` revocation
     reason are present (Batch 2.5);
   - there is no schema drift (`prisma migrate diff`, run as a single-use catalogue-only role;
     see below);
   - every migration in `prisma/migrations` is applied, finished, not rolled back, and has the
     checksum of its `migration.sql`, and no unfinished migration exists (read from
     `_prisma_migrations` with `psql`; this replaces `prisma migrate status`, which needs the
     password in its process arguments).
5. **Clean up.** Drop only what this run created (below) and delete the private directory.
   The source is digested again and must be unchanged.

#### Phase 4 attendance, kiosk and PIN coverage (PR-2)

PR-2 extends the drill. Nothing above was removed or weakened. The PR #76 corrective
follow-up replaced several mechanisms; this section describes the current behaviour.

- **One fail-closed target validation for all three scripts** (drill, self-test, timing
  rehearsal; `scripts/lib/rehearsal-common.sh`), before any database is touched:
  - one strict grammar, `postgres[ql]://user[:password]@host[:port]/name`. Query strings,
    fragments, whitespace, a second `@` and unknown characters are refused, so no URL
    parameter (`host=`, `hostaddr=`, `dbname=`, `service=`, `options=` …) can redirect a
    connection. Connection strings are then rebuilt from the parsed parts;
  - the host must be `localhost`, `127.0.0.1` or `[::1]`. IPv6 `[::1]` is accepted by the
    grammar and the project guard; it was not exercised end to end in the PR #76 runs, which
    used IPv4;
  - the name must match `^[a-z][a-z0-9_]*_test$` (at most 63 characters);
  - the project guard `apps/api/scripts/test-database-guard.ts` must also accept it
    (production-like `NODE_ENV`, Railway variables and hosts are refused;
    `TEST_DATABASE_ALLOWED_HOSTS` is ignored here);
  - libpq environment overrides are refused: `PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`,
    `PGSERVICE`, `PGSERVICEFILE`, `PGSYSCONFDIR`, `PGOPTIONS`, `PGTARGETSESSIONATTRS`,
    `PGLOADBALANCEHOSTS`. They are also refused in `apps/api/.env`, which Prisma's config
    loads;
  - a password that percent-decodes to a control character (which would split the password
    file) is refused;
  - after connecting, `current_database()` must equal the expected name. For the restore
    target that is the name this run generated, not anything derived from input;
  - source and restore must be distinct databases on the same server before anything is
    restored;
  - `pg_dump` must be at least the server's major version. A PostgreSQL 17 server needs a 17
    client.
- **Credentials.** No password is passed in a process argument by these scripts. Passwords go
  into a 0600 `PGPASSFILE` in the private directory, and every client gets a passwordless URL.
  Prisma 7 passes its datasource URL, password included, in the schema engine's arguments, so
  Prisma is never given the operator's password. It runs as a **single-use role** instead:
  - name `iok_rs_<run token>_drift` (drift check) or `iok_tf6_<run token>_owner` (timing
    rehearsal), created `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
NOBYPASSRLS CONNECTION LIMIT 4` with **no password**, and only on PostgreSQL 15 or later
    (earlier versions let every role create objects in `public`);
  - for each Prisma command (and the timing rehearsal's `pg_restore`) the role is opened: a
    fresh random password, `LOGIN`, `VALID UNTIL` 15 minutes ahead. Right after the command it
    is closed again: `NOLOGIN`, `PASSWORD NULL`, its sessions ended. A password read from a
    process list during one command therefore stops working when the command ends;
  - closing fails the run if the role was connected to any database other than the one it was
    opened for (every role can connect to databases that grant `CONNECT` to `PUBLIC`);
  - the SQL that sets the password carries only its SCRAM-SHA-256 verifier, never the
    password, so it cannot reach a server log;
  - the drift role is granted only `REFERENCES` on the restored tables (enough for
    introspection; it cannot read rows or create objects). The timing role owns only that
    run's two scratch databases;
  - the role is registered, OID-recorded and marked like a database (below) and dropped at the
    end.
  - closing a role ends its sessions and waits for them (a password change, `NOLOGIN` or
    `VALID UNTIL` alone does not end an established session), and fails the run if a session
    survives, or if the role owns or holds anything in a database it was not given (for
    example a large object created through `PUBLIC` connect). Failing to drop a database or
    role this run created fails the run (exit 1);
  - the timing rehearsal never connects to its role-owned databases as the operator: after
    the handover, the seed, counts, dump, restore, `ANALYZE` and checks all run as the owner
    role, so anything planted there can only run with that role's own privileges;
  - **Limitation:** while a Prisma command runs, its single-use password is visible in that
    process's arguments to other local users. It stops working when the command ends, but
    until then another local user could log in as that role: as the drift role, with only
    `REFERENCES` and the `PUBLIC` defaults (it can connect to any database that grants
    `CONNECT` to `PUBLIC`); as the timing owner role, with full rights in that run's two
    scratch databases. Use from another database is detected, not prevented. Use the drill
    only on a disposable server whose local users are trusted; it is not designed for shared
    hosts or real data. The rehearsal login needs `CREATEDB` and `CREATEROLE` (in practice
    the local superuser); never grant them to `iok_app` for this drill.
- **Ownership: only what this run created is ever dropped.**
  - Each run draws a 16-byte (32-hex) token from `/dev/urandom`. The restore target is
    `iok_restore_<token>_test`.
  - `rs_create_db` refuses a name that already exists and fails the run immediately if
    `CREATE DATABASE` fails. Only then does it record the name, and the OID read in the same
    session, in registry files in the private directory (which subshells share), and set
    `COMMENT ON DATABASE` to `iok-rehearsal-owner:<token>`.
  - Cleanup drops a database only if it is in this run's registry, **still has the recorded
    OID** (so one dropped and recreated under the same name, even with a copied marker, is
    not dropped), **and** carries this run's marker. No name prefix or pattern is ever enough.
    Other databases, including concurrent runs' and unrelated ones, are left alone. Roles
    follow the same rules.
  - Cleanup runs on exit and on INT, TERM and HUP. A signal that arrives while a database or
    role is being created is held until it is registered; otherwise it is acted on after the
    current database command returns. **`SIGKILL` cannot be trapped**: a killed run can
    leave its restore database, its single-use role and its private directory
    (`iok-rehearsal.*` under `REHEARSAL_TMPDIR`, `TMPDIR` or `/tmp`). Their names carry the
    run token; check the marker comment and remove them by hand.
- **Attendance, kiosk and PIN fingerprint (printed).** For each of the attendance, kiosk and
  PIN tables: a row count and a checksum over every row without its secret columns. Secret
  columns are PIN hashes, enrollment and rotation code hashes, device public keys, nonce and
  token hashes, attendance-number HMACs, source addresses and security-event details. Also:
  PIN, kiosk, event-type and session-status summaries, and an audit-log checksum.
- **Unprinted row digest of every table.** Secret columns are included, so a corrupted PIN
  hash or device key fails. Only the names of tables that differ are printed. Table names
  must be plain lower-case identifiers (anything else fails, so a crafted name cannot inject
  SQL). The source is
  digested again after the dump, so a concurrent write is reported as such, not as a restore
  defect. After the probes, the restore's digest must equal its digest before them.
- **Schema catalogue comparison** (`scripts/lib/catalogue-canonical.mjs`). Sixteen categories
  are compared object by object: schemas, relations, types, columns, constraints (with
  validation state), foreign keys, indexes (with validity), triggers (with enabled state),
  views, rules, functions (full `pg_get_functiondef`), enums, row-level-security policies,
  extensions, sequences and event triggers. A difference prints the category and object key.
  Definitions are compared **exactly**, except for two re-deparsings that PostgreSQL 17 was
  measured to produce on restore. Both are applied to **constraints only**; every other
  category is compared exactly as printed:
  1. a `varchar` literal list printed `ANY ((ARRAY['a'::character varying, …])::text[])` by a
     migration is re-deparsed after a restore as `ANY (ARRAY[('a'::character varying)::text,
…])`. The first form is rewritten into the second, only for a list of plain literals and
     only where the list itself is outside every string literal and quoted identifier;
  2. a left-nested conjunction `(((a) AND (b)) AND (c))` is re-deparsed as
     `((a) AND (b) AND (c))`. A nested conjunction is flattened only when every operand of
     both levels is a complete parenthesised group, outside string literals and quoted
     identifiers.

  Nothing else is normalised: parentheses, whitespace, casts, literals, operator precedence,
  `AND`/`OR`, `NOT`, `ANY`/`ALL` and list contents all count. The canonicaliser has its own
  self-test (`node scripts/lib/catalogue-canonical.mjs --self-test`) with must-differ and
  must-equal cases, including a weakened `timed_sessions_interval_check` and list-shaped text
  inside a literal or a quoted identifier.

- **Pinned guards** (`scripts/lib/rehearsal-guard-pins.tsv`). The migrated schema's 269
  non-internal triggers, its 148 functions (every non-extension function in `public`: trigger
  functions and the helpers they call) and its 2 views are pinned: triggers by table, name,
  function, events and an MD5 of their definition; functions by name and argument types and an
  MD5 of `pg_get_functiondef`; views by an MD5 of their definition. After the restore the set
  must be **exactly** the pinned one: each pinned object present, enabled (`O`) and unchanged,
  and no unpinned trigger, function or view (an extra trigger that fires after a guard and
  rewrites the row fails, even when it is in both databases). Regenerate the file only after a
  reviewed migration changes one of them:
  `REHEARSAL_SOURCE_URL=<freshly migrated *_test> scripts/backup-restore-rehearsal.sh --print-guard-pins > scripts/lib/rehearsal-guard-pins.tsv`,
  and review the diff. `REHEARSAL_GUARD_PINS_FILE` overrides the file for the self-test only;
  a run with an override always exits 3 (not evidence).
- **Guard-bypass settings.** Guards honour `iok.*` switches, and `session_replication_role =
replica` disables ordinary triggers. The run fails if any `iok.*` or
  `session_replication_role` setting is preset (`ALTER DATABASE … SET` or `ALTER ROLE … SET`)
  for the restored database or for any role, or is in effect in the checking session.
- **Required objects.** The exclusion, check and foreign-key constraints that carry the
  invariants, the unique indexes, and both `attendance_invariant_violations` and
  `schedule_invariant_violations` views must be present and valid.
- **Invariant views.** Both views must be empty. A failure prints only the count and the
  invariant codes.
- **Behavioural probes: 105 in total.** 69 attendance, kiosk and PIN probes and 36 Phase 2
  and 3 probes (audit log, organization, legal employer, Persons, workforce, supervision,
  documents and schedules): TRUNCATE, DELETE, UPDATE of a row, and forbidden column changes
  such as removing a PIN or lowering its version. They run in one transaction that is always
  rolled back, each in its own subtransaction.
  - The run fails unless `session_replication_role` is `origin`, because `replica` silently
    disables ordinary triggers.
  - Inside each probe's subtransaction, user triggers on **every other table** are disabled,
    so a refusal cannot come from a child table (for example through a cascading TRUNCATE).
    The subtransaction rollback re-enables them.
  - A probe passes only when the refusal was raised by the function of an **enabled trigger
    on the probed table for the probed event**. A same-named no-op trigger, a trigger with
    `WHEN (false)`, or a refusal from another table's guard is reported as `MISATTRIBUTED`,
    `ACCEPTED` or `ERROR`, and fails. A refusal shows that the table's guard refused that
    change, not which rule inside the guard did; the rules themselves are covered by the
    function pins.
  - A core table with no row to probe fails the run. `--allow-empty-attendance` turns that
    failure into a note and the run exits 3: not evidence.
  - Expired idempotency keys may be deleted by design (P4-D24), so their DELETE probe uses an
    unexpired key.
  - **Which guards are exercised.** The 105 probes exercise behaviour on the tables and events
    they name, on data sets that have rows for them: across the seven synthetic data sets, 104
    are dynamically exercised; the `document_verifications` UPDATE probe is not (no data set
    has a verification), so that guard is verified structurally only. Most Phase 2/3 probes are TRUNCATE
    only; the PASS lines say which events were probed. Every other pinned trigger and function
    is verified **structurally only**: present, enabled and byte-for-byte unchanged.
- **Evidence line.** A full run ends with `EVIDENCE: COMPLETE for this data set` (exit 0:
  complete evidence for that data set), or `EVIDENCE: INCOMPLETE (diagnostic only)` with its
  reason (exit 3: partial evidence, not evidence on its own). A `--verify-only` run ends with
  `EVIDENCE: VERIFY-ONLY` (exit 0): no dump or restore took place, so it is not backup or
  restore evidence. Only a complete full run, on representative data, is acceptance-quality
  evidence; on synthetic data it does not pass TF6, B13-5, P4-R4 or any other gate.
- **`--verify-only`** (`REHEARSAL_SOURCE_URL` and `REHEARSAL_RESTORED_URL`). Runs every
  comparison and check on two existing local `*_test` databases on one server. Nothing is
  dumped, created or dropped except the drift check's single-use role. It is meant for
  disposable copies, because it does touch the restored database: the drift role's
  `REFERENCES` grants are added and then revoked (`DROP OWNED BY`), and the probes take
  `ACCESS EXCLUSIVE` locks on every table with triggers. Their row changes are rolled back;
  sequence advances would not be (no current guard advances a sequence, and sequences are not
  in the row digest).

**Synthetic data sets.** The attendance integration specs build complete synthetic attendance
data in scratch databases and normally drop them. `IOK_KEEP_SCRATCH_DATABASES=1` keeps them,
so a kept database can be passed to the drill.

- The safe default is **off**: scratch databases are dropped. CI never sets it.
- Use it only locally, on a disposable server. The kept databases are synthetic, but they
  accumulate (one per spec run) and are never dropped automatically. Drop them by hand
  afterwards.

**Self-test.** `scripts/backup-restore-rehearsal-selftest.sh` (`pnpm
ops:backup-rehearsal-selftest`) takes the data sets in `REHEARSAL_SOURCE_URLS`
(space-separated), or passwordless URLs as arguments, and proves that the drill cannot pass
falsely:

- **refusals:** every unsafe target (remote host, non-`_test` name, query string, fragment,
  extra `@`, environment override, a password argument, the same source and restore, and
  others) exits 2 and runs no database tool. The same applies to the self-test and the timing
  rehearsal;
- **positive runs:** a full rehearsal passes with complete evidence on the first data set and
  exits 0 or 3, consistently with its evidence line, on the others (exit 3 is partial
  evidence). Every one of the 69 attendance probes and 35 of the 36 Phase 2/3 probes is
  dynamically exercised (refused on at least one data set). The exception is the
  `document_verifications` UPDATE probe: none of the seven data sets has a document
  verification, so that guard is verified structurally only, and the self-test's coverage
  line and a NOTE say so;
- **ownership:** pre-existing name collisions, a forged registry entry, a marker without a
  registry entry, a database dropped and recreated under a registered name with the visible
  marker, failed creation, registration from a subshell, a signal held during creation, two
  concurrent rehearsals with unrelated database churn, and SIGTERM, SIGINT and a double
  SIGTERM during the run. An unrelated sentinel database is unchanged afterwards. Single-use
  roles: collisions and forgeries, no login until opened, an old password refused once closed,
  and use on another database while open failing the run;
- **false-pass regressions:** same-named no-op TRUNCATE triggers, a `WHEN (false)` trigger,
  an emptied guard function and a no-op parent guard masked by a child guard's cascade, each
  tested with the default pins and again with regenerated pins, so the probe engine alone must
  catch it; and, caught by the pins and settings checks, `session_replication_role = replica`,
  an extra trigger that rewrites a PIN after its guard, an extra function, an invariant view
  that can never report, and an `iok.*` bypass switch preset for the database or for a role;
- **catalogue regressions:** a constraint change of operator precedence, `AND`/`OR`, a cast,
  literal whitespace, a list or list-shaped text inside a literal, and a weakened interval
  check, each present on one side only, must fail; an identical constraint on both sides must
  not;
- **defects:** a missing, corrupted or inconsistent restore fails (lost or changed rows,
  corrupted secret columns, a lost table, trigger, index, foreign key, constraint or view, a
  disabled trigger, a changed function, an empty restore). Defects present on both sides are
  caught by the absolute checks: missing guards, a neutralised guard function, and a K2
  invariant violation;
- **exposure:** the operator password (decoded and as written) appears in no sampled process
  arguments and in no wrapped `psql`, `pg_dump`, `pg_restore` or `node` arguments (a source
  without a password fails this section rather than skipping it); no secret value from the
  source (including source addresses, audit IPs and security-event details) appears in any
  output; a crafted source table name is refused;
- **cleanup:** every database and role it created is dropped, no database or role carrying a
  rehearsal marker is left on the server (in any mode), the sources are unchanged, and no
  private directory is left.

It works on `CREATE DATABASE … TEMPLATE` copies and never changes the sources.

**TF6-style synthetic migration timing.** `scripts/attendance-migration-timing-rehearsal.sh`
(`pnpm ops:attendance-migration-timing`; `REHEARSAL_BASE_URL=<local *_test url>`, used only
for the server and credentials) does the following:

1. Creates `iok_tf6_src_<token>_test`, owned by a single-use role, migrated up to the last
   pre-attendance migration.
2. Seeds it with a **partial** synthetic S31 workload
   (`scripts/fixtures/tf6-synthetic-s31-pre-attendance.sql`): S31's Persons, programs,
   assignments, templates, duties and revisions, and overlap authorizations. It does **not**
   seed S31's coverage requests and assignments, published weeks or notifications. It adds
   401 accounts and 200,000 audit events, which S31 does not have.
3. Dumps it and restores the dump into `iok_tf6_rst_<token>_test`.
4. Times `prisma migrate deploy` of the 19 attendance migrations on the restore.
5. Checks the result: row counts, context and link history backfills, empty invariant views,
   no drift, every migration applied with its checksum.
6. Drops both databases and the role, by registry and marker.

This is **diagnostic** evidence only (MVP plan §9 E8). It is not a formal performance
acceptance, not the full S31 workload (a separate roadmap batch), and not TF6 on a restored
real backup, which remains required before every later migration on real data.

Results: [`phase-4/PR-2-BACKUP-REHEARSAL-NOTES.md`](phase-4/PR-2-BACKUP-REHEARSAL-NOTES.md).

Batch 10 rehearsal result (synthetic data in the e2e database after the performance test):

- **Data:** 6,026 accounts and 100,212 audit events.
- **Dump:** 5.4 MB, created in 456 ms; restored in 832 ms.
- **Checks:** fingerprints matched, append-only held, and drift and status were clean.

Details are in [`PHASE-1-ACCEPTANCE.md`](PHASE-1-ACCEPTANCE.md#9-backup-and-restore).

### Production restore [operator]

1. **Stop writes.** Scale `api` to zero (or stop it). `web` will show "service unavailable".
2. **Restore into a _new_ database.** Use the platform restore, or decrypt the dump and run
   `pg_restore --no-owner --no-privileges --exit-on-error --dbname=<new database url> <dump>`.
   Never restore over the only copy.
3. **Re-apply the database roles.** A restore with `--no-owner --no-privileges` leaves every
   object owned by the restoring user and grants the runtime role nothing. As the administrator,
   run `apps/api/prisma/roles/database-roles.sql` on the new database (SECURITY-OPERATIONS
   "Database roles"; it transfers ownership to `iok_owner`, grants `iok_app`, revokes `TEMPORARY`
   and `CONNECT` on the new database from `PUBLIC` (R-TF3-2, N8: a new database grants both to
   `PUBLIC` by default) and re-checks), then record D-14. Until ownership is back with `iok_owner`, the
   guard flags reserved for the migration owner are honoured for the restoring administrator only
   (they follow the table owner). A platform (volume) restore keeps the roles and grants; run the
   script anyway, it is idempotent. Neither `pg_dump` nor `pg_restore` needs temporary tables.
4. **Verify the restore.** Point a one-off shell at the new database and run the fingerprint
   queries from the rehearsal script. Then run `pnpm --filter @iok/api exec prisma migrate status`
   with the administrator URL of the new database as `DATABASE_URL` (the owner role is `NOLOGIN`
   outside a release window).
5. **Check the MFA key.** Confirm the key in Railway is the one that was in use when the backup
   was taken (§4).
6. **Switch over.** Point `api`'s `DATABASE_URL` (as `iok_app`) at the restored database (`migrate`'s `MIGRATION_DATABASE_URL` is set only in the next release window, with the new host), start `api`, check
   `/api/v1/health/ready`, sign in as an Owner, and open the audit log.
7. **Record the restore.** Note in IOK's incident log the backup timestamp, the data-loss window
   and who performed the restore. Changes after the backup point, including audit events, are
   gone. Say so to the affected people.

### Recovery objectives [IOK approval]

These are proposals, to be approved by IOK. They are not commitments.

| Objective                     | Proposal                                                     | Depends on                               |
| ----------------------------- | ------------------------------------------------------------ | ---------------------------------------- |
| RPO (maximum data loss)       | 24 h with daily backups; minutes with point-in-time recovery | The managed-database plan IOK chooses    |
| RTO (time to restore service) | 4 h during IOK working hours                                 | An operator on call who has rehearsed §3 |
| Restore drill frequency       | Quarterly, on a separate database                            | Operator time                            |

## 4. MFA encryption key

- **Create** with `openssl rand -base64 32`. Production refuses the published test keys.
- **Escrow [operator].** Keep two offline copies (for example sealed paper in two separate
  locked locations, or a hardware-backed password vault; with the single-administrator
  model (2026-12-25), one copy can be sealed with an IOK officer, see §6a). Keep them
  **separate from database backups**: someone holding both a dump and the key could decrypt
  every TOTP secret.
- **Rotation.** Set the new key as `MFA_ENCRYPTION_KEY` and move the old one to
  `MFA_ENCRYPTION_PREVIOUS_KEYS`. Secrets re-encrypt lazily when used ([`MFA.md`](MFA.md)).
  Keep the old key until every credential's `key_id` shows the new key. Accounts that are
  never used must re-enroll first; a bulk re-encryption script is deferred.
- **Lost key, no copy.** Encrypted secrets cannot be recovered.
  1. Generate a new key and restart.
  2. Every enrolled person fails MFA verification. An Owner can still reset other people's MFA
     (`POST /users/:id/mfa/reset`) only after signing in, which itself needs MFA.
  3. So if **all** Owners are locked out, there is no in-app path. See §6.

  Treat the escrow as critical.

## 5. Incident procedures

| Situation                                                 | Procedure                                                                                                                                                                                                                                                                                                                      | Status                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| **Lost database credentials**                             | Rotate the database password in the provider, update `DATABASE_URL` in Railway, redeploy `api`. Review the audit log and the provider's access logs for misuse.                                                                                                                                                                | Needs approval [operator]           |
| **Leaked database credentials**                           | As above, immediately. Revoke all sessions (`UPDATE sessions SET revoked_at = now(), revoked_reason = 'ADMIN_REVOKED' WHERE revoked_at IS NULL`, by an operator, then audit-noted). Consider rotating the MFA key if a dump may have leaked.                                                                                   | Needs approval [operator]           |
| **Database corruption**                                   | Stop `api`. Restore the newest good backup into a new database (§3), verify, switch over. Do not attempt in-place repair of audit rows; they are append-only by design.                                                                                                                                                        | Implemented (restore) + [operator]  |
| **A person loses Google Authenticator**                   | Sign in with a recovery code, then re-enroll. If they have no codes left, a **second administrator** with control of the account resets their MFA (`POST /users/:id/mfa/reset`, reason required). The same administrator cannot also reset their password within 24 h.                                                         | Implemented                         |
| **An Owner loses Google Authenticator**                   | With two or more Owners: as above; another Owner performs the reset (only an Owner controls an Owner). With a sole Owner (the approved model, 2026-12-25): see §6a (b).                                                                                                                                                        | Implemented (needs ≥ 2 Owners); §6a |
| **The sole Owner loses authenticator and recovery codes** | No in-app recovery; deliberately no bypass. Prevention is mandatory before go-live (§6a (a)); the database break-glass procedure is §6a (d) (required before go-live, O-SA1; documented and rehearsed locally on synthetic data (docs/phase-4/BREAK-GLASS-REHEARSAL.md); production confirmation at the first recovery drill). | Proposed; prevention is required    |
| **A deployment applied a bad migration**                  | Roll back code (§9 of [`DEPLOYMENT.md`](DEPLOYMENT.md)). Migrations are forward-only: fix forward with a reviewed migration, or restore the pre-release backup and accept losing changes made since.                                                                                                                           | Implemented (backup before release) |

## 6. Owner account recovery: limitations

- **No unrestricted bypass.** There is no command or endpoint that grants Owner access to
  someone without an authenticated, authorized Owner. The bootstrap command works **only
  while no active Owner exists**. It cannot be used to take over a running installation.
- **If every Owner is unusable**, recovery requires a deliberate, audited, operator-run database
  procedure. The earlier wording required two people present; the Owner's single-administrator
  decision (2026-12-25, `docs/DECISIONS.md`) replaces it with §6a.
- **Prevention is the control.**
  - Keep two or more Owners where staffing allows (with the approved sole Owner, §6a (a) is mandatory), each with Google Authenticator and printed recovery codes in a
    safe.
  - Escrow the MFA key (§4).
  - Rehearse §3 quarterly.

## 6a. Single-Owner recovery (Owner decision 2026-12-25)

IOK has one Owner and administrator (Rahil Ashraf). Facts this procedure rests on (code on `main`):

- Only an Owner controls an Owner, and never their own account: nobody can reset the sole Owner's password or MFA in the application (`identity/account-control.ts`, `own_account`). There is no self-service "forgot password".
- An Owner cannot turn MFA off (`mfa-policy.ts`; `POST /auth/mfa/disable` answers `409`).
- One active authenticator per account (`totp_credentials_one_active_idx`). **Replacing the authenticator and regenerating recovery codes both require a current code from the existing authenticator** (`mfa.service.ts` `startSessionEnrollment`, `regenerateRecoveryCodes`). A recovery code signs you in but cannot by itself re-establish MFA.
- Sign-in failures lock progressively and the lock always expires: 5 failures, then 60 s doubling to at most 1,800 s (`LOGIN_LOCKOUT_THRESHOLD`, `LOGIN_LOCKOUT_BASE_SECONDS`, `LOGIN_LOCKOUT_MAX_SECONDS`). MFA failures share this budget. There is no unlock command.
- The CLI has no break-glass, unlock, password-reset or MFA-reset command (`apps/api/src/cli/iok-cli.ts`); `bootstrap-owner` works only while no active Owner exists.
- Kiosk attendance does not depend on the Owner account: employees keep clocking in while the Owner is locked out.

### (a) Prevention: mandatory before go-live

1. The Owner password is unique and stored in a password manager.
2. MFA is enrolled. **At enrollment, the same authenticator secret is also added to a second device** (a second phone or a password manager with TOTP support), kept separately and secured. One credential, two copies: losing one phone then loses nothing. This is the control that matters most, because a recovery code cannot re-enroll MFA.
3. The 10 recovery codes are printed and stored in two separate secure physical places. One copy is in a sealed envelope held by an IOK officer (for example the board chair or treasurer), who gets no system access; the envelope is checked unopened at the quarterly sign-off.
4. The MFA encryption key is escrowed (§4), separately from database backups.
5. After any use of a recovery code, the Owner regenerates the codes (`POST /auth/mfa/recovery-codes`, needs a current authenticator code) and replaces both stored copies.

### (b) Lost phone, backup device or recovery codes available

- **Backup device available:** sign in with it. Then replace the authenticator (`POST /auth/mfa/enrollment` with the current password and a code from the backup device, then `POST /auth/mfa/enrollment/confirm`), adding the new secret to a new backup device again, and store the new recovery codes in both places.
- **Only recovery codes available:** sign in with a code (`POST /auth/mfa/challenge/recover`). Each code works once, so this gives at most 10 sign-ins; it **cannot** re-enroll MFA. Use (d) before the codes run out, or invite a second Owner who then resets the MFA (`POST /users/:id/mfa/reset`).

### (c) Locked out by failed sign-ins

Wait: the lock expires (at most 30 minutes). Do not retry rapidly; each further failure doubles the wait up to the maximum. Nobody can unlock it earlier, by design.

### (d) Forgotten password, or authenticator, backup device and codes all lost: database break-glass

**Status:** procedure v1, rehearsed on a synthetic local database on 2026-12-25 (O-SA1; record: `docs/phase-4/BREAK-GLASS-REHEARSAL.md`). Manual SQL only. Scripting and automation are deferred to January 15, 2027.

**What it is.** One SQL file, `ops/break-glass/owner-recovery.sql`. The administrator runs it with `psql` as the PostgreSQL superuser. It runs as one transaction and acts on exactly one account, which must be an active Owner that is not linked to a Person. It uses the application's own mechanisms. It revokes MFA factors through the same columns as `POST /users/:id/mfa/reset`. In `full` mode it also issues a password-reset link through the same table and token format as `POST /password-resets`. The Owner then finishes recovery in the application.

**What it never does.** It never creates an account, role, grant or invitation, and never changes one. It never writes a password or password hash, never deletes a row and never touches another account. It runs no DDL. Every guard that fails raises an error, and the whole transaction rolls back.

#### Modes

| Mode             | When                                                                                                                                                                                                                 | Effect on the Owner account                                                                                                                                                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full` (default) | Password forgotten, with or without lost MFA                                                                                                                                                                         | Revokes all authenticators (secrets erased), unused recovery codes and open MFA challenges. Ends all sessions (`PASSWORD_RESET`). Clears the lockout and bumps `version`. Blocks the old password (`RESET_REQUIRED`). Revokes any pending reset link and issues **one** new link (10–60 min, default 30). |
| `mfa_only`       | Password known; authenticator, backup device and all recovery codes lost; only if the password is not suspected to be compromised; the Owner signs in and enrols immediately after the commit. Otherwise use `full`. | Same MFA, session and lockout changes, with sessions ended as `MFA_RESET`. The password is unchanged and no link is issued. Refused unless the password is usable (`PASSWORD_SET`).                                                                                                                       |

Both modes write one audit row in the same transaction:

- `audit_events.action = 'identity.break_glass.owner_recovery'`
- `actor_type = CLI`, `source = CLI`, `actor_label = 'break-glass by <operator>'`
- `subject = user/<id>`, `reason = <reason>`
- `details`: mode, database user, the counts of revoked authenticators, recovery codes, challenges, sessions and superseded reset links, the reset id and expiry, and the number of active Owners.

`audit_events` is append-only, and a trigger sets `created_xid`. The Owner sees the row in the audit viewer (`GET /audit/events?action=identity.break_glass.owner_recovery`).

#### Guards (all inside the transaction; any failure raises the error and rolls back)

- The current user is a superuser.
- `target_email`, `target_user_id`, `reason` (20–1000 characters) and `operator` (2–100 characters) are present, `mode` is `full` or `mfa_only`, and `link_minutes` is 10–60.
- The email matches **exactly one** account, and that account has the given id.
- The account is `ACTIVE` and holds an unrevoked, currently valid, organization-wide `OWNER` grant on an active role.
- The account is not linked to a Person, the same rule as `bootstrap-owner`.
- Its credential state suits the mode.
- It takes the application's access-control advisory lock (exclusive) and then locks the account row (`FOR UPDATE`), the same order as the API uses. `lock_timeout` is 10 s and `statement_timeout` is 60 s.

#### Preconditions

1. In-app recovery is impossible: §6a (b) and (c) do not apply, or the recovery codes are almost used up. If a second Owner exists, that Owner uses `POST /users/:id/mfa/reset` or `POST /password-resets` instead.
2. A break-glass window is declared and written down: date, time, reason, operator.
3. The administrator has Railway access to the project and a local `psql` at least as new as the server (17; an older client cannot run `\l` for D-14). The administrator has `ops/break-glass/owner-recovery.sql` and `ops/break-glass/lookup.sql` from the reviewed repository revision, not a copy from chat or email.
4. Take a fresh backup first (§3). This is optional for the MFA-only case but recommended.
5. The API can keep running. Kiosk attendance does not depend on the Owner account.

#### Connecting as the superuser

`railway connect <postgres service>` opens the local `psql` against the Railway database. The deployment plan records this as documented: it goes over an SSH tunnel when the database has no public TCP proxy. **Assumptions to confirm at the first production drill:**

- The CLI connects as the database's default `postgres` user, and that user is a superuser. The script refuses otherwise.
- The session lands in the application database.

Check both with `SELECT current_user, current_database();` before running anything. No owner-login window (PR #83 `owner-login.sql`) is needed: the superuser bypasses the table privileges of the role separation, and the procedure changes no role.

#### Steps

```text
-- 1. Read-only: identify the Owner account (id, state, factors, sessions).
\i ops/break-glass/lookup.sql
-- 2. Set the variables (single-quote values with spaces).
\set target_email owner@<domain>
\set target_user_id <id from step 1>
\set reason 'Owner forgot password and lost authenticator, backup device and codes; ticket <ref>'
\set operator '<administrator name>'
\set mode full                       -- or mfa_only
\set link_minutes 30                 -- optional, 10-60
\set app_url https://<web app host>  -- optional, to print a complete link
-- 3. Run.
\i ops/break-glass/owner-recovery.sql
```

On success, the script prints `BREAK-GLASS COMMITTED`, the account id, the **audit row id**, the counts and, in `full` mode, the link `https://<web app host>/reset-password#token=…`. The link is printed **once**. It is a secret: open it at once, and do not paste it into chat, email or tickets. The script unsets its psql variable afterwards.

The token appears in no SQL statement text, so it is not in server statement logs, `pg_stat_activity` or psql history. Only its SHA-256 is stored. Do not run the script with output redirected to a file or log.

**If an error is printed:** nothing was changed. In an interactive session psql stays inside the failed transaction (prompt `=!#`), so type `ROLLBACK;` at once. That releases the locks the transaction holds. Then `\unset QUIET` (the script leaves it set). Fix the input and run the script again.

#### Owner follow-up (in the application)

1. **`full` mode:** open the link and choose a new password (`/reset-password`, which calls `POST /password-reset/verify` then `/complete`). The old password cannot be reused. The link works once and expires. If it expires, run the script again: the earlier link is revoked automatically.
2. Sign in. MFA is mandatory for an Owner, so sign-in returns an **enrollment** challenge. Enroll a new authenticator and **add the same secret to a second device** (§6a (a) 2).
3. Store the 10 recovery codes shown at enrollment in both safe places, or regenerate them (`POST /auth/mfa/recovery-codes`) and store those.
4. Check the audit viewer for the break-glass row and for any unexpected activity before it.
5. The per-account sign-in rate limit (10 attempts per 15 minutes, held in memory) is **not** reset by this procedure. If sign-in answers `429`, wait up to 15 minutes; restarting the API also clears it. The temporary lockout (`failed_login_count`, `locked_until`) is cleared.

#### Written break-glass record

Keep this with the release records, and show it to the IOK officer at the next quarterly sign-off:

- date and window, operator, reason or ticket, mode
- the repository revision of `ops/break-glass/owner-recovery.sql`
- the audit row id and the printed counts
- when the Owner completed the reset and re-enrollment
- whether the recovery codes and backup device were replaced
- anything unusual, and the outcome

#### Limitations

- **Only the unlinked sole-Owner account.** It refuses an Owner linked to a Person (decision O-SA2: the Owner has no workforce profile) and any account that is not an active Owner. A linked Owner needs a reviewed procedure change first.
- **`password_reset_tokens.issued_by_id` names the Owner account itself.** The column is NOT NULL, has no foreign key by design, and there is no issuing user. `issuer_trusted = true`, as for the `bootstrap-owner` operator link (B13-8). In the rehearsal the password set through the link stayed `credential_trusted = true`. Anything that displays "issued by" for that reset shows the Owner, so the audit row is the authoritative record of who acted.
- **No separation of duties.** One administrator resets both password and MFA. That is inherent in the single-administrator model (O-SA2) and is mitigated by the audit row, the written record and the quarterly review. The Railway superuser remains the ultimate recovery root.
- **The lost MFA encryption key is a different incident** (§4). This procedure does not touch the key. After a key loss with no escrow, `mfa_only` lets the Owner re-enroll, but every other enrolled person still needs an MFA reset.
- **The audit action is not in the contracts `AUDIT_ACTIONS` filter list.** The API accepts any well-formed action, so the viewer shows and filters the row. Adding the action to the catalogue is a small follow-up code change.
- **Rehearsed only locally**, twice: PostgreSQL 17 in Docker, first with a single database role, then (main `f1b3754`) under the PR #83 production role layout (runtime and owner roles, owner window closed, API as the runtime role); the second run showed the procedure changes no grant, ownership, role attribute or setting, and the role script and D-14 checks pass unchanged afterwards (docs/phase-4/BREAK-GLASS-REHEARSAL.md). Railway connectivity and the superuser identity must be confirmed at the first production drill.
- **No automation** (deferred to January 15, 2027). The input checks, the single transaction and the printed audit id are the controls.

**O-SA1, DECIDED 2026-12-25:** a minimum viable manual procedure (d) is documented and rehearsed before go-live; additional scripting and automation by January 15, 2027, provided the initial procedure is sufficient and verified. Recovery capability, credential security, the prevention controls (a) and the recovery drill are not deferred. The Railway superuser remains the ultimate recovery root, and kiosk attendance does not depend on the Owner account. **Production confirmation:** the Railway connection, the superuser identity and the PR #83 role layout are confirmed at the first production recovery drill.
