# Phase 3 · S11 prerequisite: `btree_gist` verification record

**Status: condition met (2026-11-09), on operator-reported results. The temporary Railway
project was deleted on 2026-11-09; permanent removal (Railway's 48-hour grace period) and
credential cleanup are pending confirmation.** This record satisfies the S11 condition in
[`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0.4 for Batch 3.1A. It does **not** authorize Batch
3.1A implementation, any deployment or any production change.

## 1. What was verified

The approved S11 design (Option A: `btree_gist` deferrable exclusion constraints) was tested on a
disposable, non-production Railway PostgreSQL 17 database, using the two-role model:

- `iok_owner`: non-superuser migration owner (owns the database, schema objects and migrations);
- `iok_app`: restricted runtime role (connect, schema usage, table DML, sequence use, function
  execution; no ownership, `CREATE`, `TEMP`, `TRUNCATE`, `REFERENCES` or `TRIGGER`).

| Item                 | Value                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository baseline  | `main` at `5cf5a639e1cc3fc08a6c2245547e921b3f7b5a57`                                                                                                                                                                                                                      |
| Environment          | Separate, disposable Railway project `iok-hrms-s11-nonprod`, service `postgres-ssl` (deployment Active during the test), image `ghcr.io/railwayapp-templates/postgres-ssl:17`, volume `postgres-ssl-volume`, region US East; synthetic data only; no application deployed |
| PostgreSQL           | **17.11**, TLS connection                                                                                                                                                                                                                                                 |
| `btree_gist`         | **1.7**, installed by `iok_owner` (non-superuser)                                                                                                                                                                                                                         |
| Verification package | `iok-hrms-s11-verification.tar.gz`, SHA-256 `e7f194afd586465279ac404c41e793526473a3227ccc95988fcc9bb206c2515a` (README, eight scripts, `SHA256SUMS`); archive and all eight script checksums verified before execution                                                    |
| Migrations rehearsed | The 24 existing Prisma migrations, applied by `iok_owner` from an operator machine                                                                                                                                                                                        |
| Date                 | 2026-11-09                                                                                                                                                                                                                                                                |
| Operator             | The IOK-HRMS owner                                                                                                                                                                                                                                                        |

## 2. Results (as reported by the operator)

| #   | Runbook step                  | Result                                                                                                      |
| --- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | S11-1 identity and version    | PASS: PostgreSQL 17.11, TLS                                                                                 |
| 2   | S11-2/3 migration role        | PASS: `iok_owner` non-superuser, no elevated attributes; database `CREATE` held                             |
| 3   | Admin setup                   | PASS: `iok_app` created as the restricted runtime role                                                      |
| 4   | S11-4 and install             | PASS: `btree_gist` 1.7 installed by `iok_owner`                                                             |
| 5   | S11-6 deferrable exclusion    | PASS: touching, cross-assignment, cancelled and temporarily overlapping rows accepted                       |
| 6   | S11-6 conflict                | PASS: overlapping intervals refused with SQLSTATE `23P01`                                                   |
| 7   | E5 migrations                 | PASS: all 24 existing migrations deployed and independently verified                                        |
| 8   | Runtime permission audit      | PASS: 14 PASS, 1 INFO (A1–A14 PASS; A15 information)                                                        |
| 9   | Runtime refusals              | PASS: all 21 prohibited operations refused with SQLSTATE `42501`                                            |
| 10  | Runtime allowed actions       | PASS: migration metadata read, advisory locks, custom settings, function calls, row writes, runtime `23P01` |
| 11  | Probe cleanup                 | PASS: temporary schema `s11_probe` removed                                                                  |
| 12  | S11-7 repeat-safety           | PASS: final extension-state verification unchanged                                                          |
| 13  | Final `prisma migrate status` | PASS: database schema is up to date                                                                         |

**Conclusion.** The approved `btree_gist` design is viable on the tested Railway PostgreSQL 17
configuration under the two-role model. **The trigger-based fallback (Option B) is not
required** and remains unapproved.

## 3. Evidence status (E1–E6)

| #   | Evidence                                                 | Status                                                                                                                                                                                                                                                       |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1  | Environment identity, image, version                     | **Recorded** (confirmed in Railway): project `iok-hrms-s11-nonprod`, service `postgres-ssl`, image `ghcr.io/railwayapp-templates/postgres-ssl:17`, PostgreSQL 17.11, volume `postgres-ssl-volume`, region US East, deployment Active at the time of the test |
| E2  | Role attributes, `CREATE`, extension availability        | Reported PASS                                                                                                                                                                                                                                                |
| E3  | Deferrable exclusion, `23P01`, unchanged extension state | Reported PASS                                                                                                                                                                                                                                                |
| E4  | Runtime refusals, allowed actions, permission audit      | Reported PASS (21 refusals; audit 14 PASS, 1 INFO)                                                                                                                                                                                                           |
| E5  | 24 migrations as `iok_owner`; status up to date          | Reported PASS                                                                                                                                                                                                                                                |
| E6  | Operator, date, package checksum, deviations             | **Verified:** operator and date recorded; `sha256sum -c iok-hrms-s11-verification.tar.gz.sha256` returned `OK`, and `sha256sum -c SHA256SUMS` passed for all eight scripts, before execution; no deviations reported                                         |

The redacted logs are held by the operator. They were not reviewed line by line for this record;
the results above are the operator's summary.

## 4. Observations (non-blocking)

1. **Inherited database access (A15).** `iok_app` can connect to the server's default databases
   through privileges that `PUBLIC` holds by default. Acceptable in the disposable test. For
   production: revoke `CONNECT` (and `TEMP`) from `PUBLIC` on every database other than the
   application database, or confirm the provider's defaults, and re-run the audit.
2. **Function `EXECUTE` privileges (production hardening, tracked separately).** The runtime can
   execute every function in `public`. For functions created by migrations this comes from the
   owner's default privileges and from PostgreSQL's default `EXECUTE` grant to `PUBLIC`; for
   extension members (`citext`, `btree_gist`), which are owned by the bootstrap superuser, it comes
   only from the `PUBLIC` default. A production review should decide whether to revoke the
   `PUBLIC` default (`ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`) and grant
   only what the runtime needs, without breaking trigger functions or extension operators.
3. **Scope of this evidence.** These infrastructure checks prove the extension, constraint and
   privilege model. They do **not** replace the Batch 3.1A scheduling concurrency suite (R10.6
   T1–T10) or its invariant and mutation tests.

## 5. Production carry-forward (not authorized here)

- Before the first production migration, re-run S11-1 to S11-4 (read-only) on the production
  database.
- Production migrations run with the owner credential outside the running API (decision: the
  production migration process is controlled separately from the API service). The current
  `DEPLOYMENT.md` §4 pre-deploy wording predates that decision and must be revised before any
  production deployment.
- Adopt B13-5 roles, observations 1 and 2, and checklist D-14 as part of the authorized
  production rollout.

## 6. Cleanup

| Item                                                                          | Status                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Temporary schema `s11_probe`                                                  | Removed (step H3)                                                                                                                                                                                                |
| Railway project `iok-hrms-s11-nonprod`                                        | **Deletion initiated and confirmed on the dashboard (2026-11-09).** The dashboard shows the project as deleted (2 active projects, `sis` and `hrms`, and 1 deleted project); the S11 project is no longer active |
| PostgreSQL service `postgres-ssl`, volume `postgres-ssl-volume` and TCP proxy | Included in the project deletion. **Permanent removal pending:** subject to Railway's 48-hour grace period                                                                                                       |
| Temporary database passwords (`iok_owner`, `iok_app`, admin)                  | **Pending** separate operator confirmation                                                                                                                                                                       |
| Operator machine environment variables (macOS)                                | **Pending** separate operator confirmation                                                                                                                                                                       |
| Local clone used for E5 and shell/`psql` history                              | **Pending** operator confirmation                                                                                                                                                                                |
