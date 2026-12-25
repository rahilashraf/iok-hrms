# Break-glass rehearsal record (O-SA1), 2026-12-25

- **Code:** `main` at `18b1c76762b302e7151df6a5548022b786fb7ea4` ("D-5: audit cross-program BUSY disclosures (#86)"), in a detached, disposable worktree. PR #83 (`feat/db-role-separation` at `d0761fb`) was read but not applied.
- **Database:** local Docker container `iok-b3-pg`, PostgreSQL 17.12, on 127.0.0.1:5440. A new database `iok_breakglass_test` was migrated with `prisma migrate deploy` (all migrations on main) and dropped afterwards. Two disposable clones, both named `iok_breakglass_clone_test`, were created from it and dropped for the destructive guard tests. Nothing else in the container was touched. `iok-pg17` and port 5433 were not used.
- **Role layout:** a single role (the container's superuser) migrated the database, ran the API and ran the script. This is not the PR #83 production layout (see Limitations).
- **Data:** synthetic only: `owner@example.test` ("Synthetic Owner") and `other.admin@example.test` ("Synthetic Admin"). Passwords were made-up strings. A fresh random `MFA_ENCRYPTION_KEY` lived in an owner-only temporary env file, deleted afterwards.
- **Cost:** $0, all local.
- **Files:** `ops/break-glass/owner-recovery.sql`, `ops/break-glass/lookup.sql` and docs/BACKUP-RECOVERY.md §6a (d). The HTTP driver (a local rehearsal script, not committed); it computes TOTP itself with HMAC-SHA1 (RFC 6238). `driver/snapshot.sql` is the fingerprint query. `evidence/` holds the logs and snapshots, with tokens redacted.
- **The API was real:** `pnpm build`, then `node dist/main.js` on 127.0.0.1:3911, NODE_ENV=development, `INVITATION_DELIVERY=manual`.
- **The CLI was real:** `node dist/cli/iok-cli.js bootstrap-owner --email owner@example.test --name "Synthetic Owner" --operator "rehearsal operator" --output <0600 file>`.
- **psql:** run inside the container: `docker exec -i -e PGUSER=… iok-b3-pg psql -X -d <db> -v target_email=… -v target_user_id=… -v reason=… -v operator=… [-v mode=…] -f - < breakglass.sql`. The password was never put on a command line. Two runs used an interactive pty instead (`script` + `docker exec -it`) with `\set` and `\i`.

## 1. Setup through the real application (driver `setup`: 12/12 PASS)

- The Owner was bootstrapped through the CLI and activated through the link: `POST /activation/complete`.
- The Owner's first sign-in returned an `ENROLL` challenge. The Owner enrolled TOTP and received 10 recovery codes.
- Owner sessions:
  - session 2: password + TOTP;
  - session 3: password + a recovery code (9 codes left unused);
  - one MFA challenge left open;
  - one failed sign-in (401).
- The Owner invited a synthetic **Admin** (`POST /invitations`, manual link). The Admin activated and enrolled TOTP.
- Baseline fingerprint (`evidence/snap-0-after-setup.txt`):
  - users=2, roles=4, role_permissions=89, grants=2, invitations=2, audit=28;
  - Owner: ACTIVE, PASSWORD_SET, trusted, version 2, failed_logins 2, 1 active authenticator, 9 unused codes, 1 open challenge, 3 live sessions.

## 2. Negative guard tests: all PASS (exit 3, nothing changed)

Each run printed `ERROR: break-glass: …` and psql exited with 3 (ON_ERROR_STOP). The fingerprint of the whole database was identical before and after (`snap-1-after-negatives.txt`, `snap-1b.txt`, `snap-2b.txt`).

| Case                                                                                 | Refusal                                                               |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Target is the Admin (active account, not an Owner)                                   | does not hold an active, organization-wide Owner grant                |
| Unknown email                                                                        | matches 0 accounts (exactly 1 required)                               |
| Owner email + Admin id                                                               | email and id identify different accounts                              |
| Upper-case/space email variant + wrong id; operator text `x'); DROP TABLE users; --` | different accounts (the operator text is only data; nothing executed) |
| No `reason` / reason "forgot" (6 chars)                                              | reason is required (20 to 1000 characters)                            |
| No `operator`                                                                        | operator is required                                                  |
| No `target_user_id` / no `target_email`                                              | … is required                                                         |
| `mode=everything`                                                                    | mode must be full or mfa_only                                         |
| `link_minutes=1440`                                                                  | link_minutes must be a whole number from 10 to 60                     |
| Not a superuser (`SET ROLE pg_monitor` first)                                        | run as a PostgreSQL superuser                                         |
| `mode=mfa_only` while the password is `RESET_REQUIRED`                               | mfa_only needs a usable password; use mode full                       |

Clone-only tests used a disposable copy. They needed changes that real constraints forbid in the main test database:

| Case                                                                                                                                                 | Refusal                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Duplicate email: `users_email_key` dropped in the clone, `OWNER@example.test` inserted                                                               | target_email matches 2 accounts   |
| Owner `DEACTIVATED` (a second synthetic Owner was added first, because the `access_active_owner_guard` trigger refuses to deactivate the last Owner) | the account is DEACTIVATED        |
| Owner grant revoked                                                                                                                                  | no active Owner grant             |
| Owner grant expired (`valid_until` in the past)                                                                                                      | no active Owner grant             |
| Owner with credential state `NONE`                                                                                                                   | the account has no password       |
| Owner linked to a synthetic Person                                                                                                                   | the account is linked to a Person |

Two first attempts at clone setup were refused by the database's own last-Owner and grant-reinstatement guards. The script then ran and committed on the clone. Both clones were dropped.

## 3. Full mode (forgotten password + total MFA loss)

The rehearsal simulated total loss: the driver used the old password, TOTP secret, codes and session cookies only to prove they no longer work. The script was run **twice** to show that an earlier link is superseded.

`evidence/run1.out`, `run2.out`: exit 0, `BREAK-GLASS COMMITTED`.

| Run | Authenticators | Recovery codes | Challenges | Sessions | Superseded resets |
| --- | -------------- | -------------- | ---------- | -------- | ----------------- |
| 1   | 1              | 9              | 1          | 3        | 0                 |
| 2   | 0              | 0              | 0          | 0        | 1                 |

`active_owners` was 1 in both runs.

Database after both runs (`snap-2-after-full.txt`, no API traffic in between):

- **`access_md5` and `others_md5` were identical to the baseline.** Roles, permissions, grants and invitations were unchanged. The Admin's user row, sessions, TOTP, codes, challenges, password and resets were byte-for-byte unchanged.
- users stayed at 2 and grants at 2. audit rose by 2.
- Owner: RESET_REQUIRED, version 4, failed_logins 0, nothing active or open, 1 pending reset.
- The TOTP row was REVOKED with `revocation_reason = break_glass` and its secret erased. Sessions were revoked as `PASSWORD_RESET`.
- The reset rows: run 1's was REVOKED; run 2's was PENDING, with `issued_by_id` = the Owner and `issuer_trusted = true`.
- The audit rows had the expected actor, action, reason and details, and `created_xid` was set.

API verification (driver `afterFull` 21/22 + `finalLogin` 1/1):

| Check                                                                                           | Result                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------- |
| Old Owner sessions 1–3 → `GET /auth/me`                                                         | PASS (401)                            |
| Old password sign-in                                                                            | PASS (401)                            |
| Pre-break-glass open MFA challenge                                                              | PASS (dead, 401)                      |
| Run 1 link (superseded)                                                                         | PASS (400)                            |
| Run 2 link verifies (`POST /password-reset/verify`)                                             | PASS (200)                            |
| Reusing the old password on reset                                                               | PASS (refused, 400)                   |
| New password set (`POST /password-reset/complete`)                                              | PASS (200)                            |
| Link reused                                                                                     | PASS (400, single use)                |
| Sign-in with the new password returns an **ENROLL** challenge                                   | PASS (202 ENROLL)                     |
| Old TOTP code on that challenge                                                                 | PASS (401)                            |
| Old recovery code                                                                               | PASS (401)                            |
| Re-enrollment gives 10 new codes; the session is MFA-verified                                   | PASS                                  |
| The Owner sees both break-glass rows in the audit viewer (`GET /audit/events?action=…`)         | PASS (2 rows)                         |
| `POST /auth/mfa/recovery-codes` regenerates; enrollment codes refused, a regenerated code works | PASS                                  |
| Other account: pre-existing session still valid; password + its TOTP still sign in              | PASS                                  |
| Owner normal sign-in with new password + new TOTP                                               | **first FAIL, then PASS** (see below) |

**The one failure was a rehearsal artifact, not the procedure.** The final Owner sign-in got `429 RATE_LIMITED`: the rehearsal had used up the per-account sign-in rate limit of 10 per 15 minutes, which is held in memory. The API was restarted, which clears it, and the same check passed (`finalLogin`, 202 then 200). This is now a follow-up note in BACKUP-RECOVERY.md §6a (d): break-glass does not reset that limit.

After recovery: credential_state PASSWORD_SET and `credential_trusted = true`, kept through the reset link because the Owner holds organization-wide `workforce.read_protected`. One active TOTP. Access fingerprint unchanged.

## 4. MFA-only mode (password known, every factor lost)

`evidence/run3.out`: exit 0.

- Counts: authenticators 1, recovery codes 9, sessions 3.
- Afterwards: password unchanged (`password_credentials.changed_at` the same), PASSWORD_SET, 0 factors, 0 sessions.
- `access_md5` and `others_md5` were unchanged across the run (`snap-4`, `snap-5`).

API (driver `afterMfaOnly`, 7/7 PASS):

- the old session was refused;
- the same password returned an **ENROLL** challenge;
- the old TOTP and old recovery codes were refused;
- the Owner re-enrolled and regenerated the codes;
- the other account was unaffected.

## 5. Interactive psql (pty), as through `railway connect`

- **Error path:** `\set …` with a wrong id, then `\i ops/break-glass/owner-recovery.sql`. The script printed the ERROR and the prompt became `=!#`; the next statement got "current transaction is aborted". `ROLLBACK;` restored the session. This is why the runbook says to type `ROLLBACK;` at once after any error.
- **Success path:** `\set` the variables including `app_url` and `link_minutes 15`, then `\i`. It committed and printed the complete `https://hrms.example.test/reset-password#token=…` link. Afterwards no transaction was open, and `:bg_token` was unset.

## 6. Final script version

After the last wording edit, the script was run once more in full mode (`run5.out`, exit 0). Driver `finalScript`, 6/6 PASS:

- the link verified;
- the new password was set;
- enrollment was forced;
- the Owner re-enrolled and regenerated the codes;
- the other account was unaffected.

## 7. Integrity checks after all runs: all PASS

- `iok-cli schedule-invariants-check` → `violations: 0`, exit 0.
- `attendance_invariant_violations` and `schedule_invariant_violations` = 0.
- `pnpm db:drift` → "No difference detected", exit 0. `prisma migrate status` → up to date. The script contains no DDL, GRANT or DELETE.
- `audit_events` triggers present: `audit_events_no_update_delete`, `audit_events_no_truncate`, `audit_events_xid_stamp`. `UPDATE audit_events …` was refused ("append-only"), and `DELETE FROM password_reset_tokens` was refused ("never deleted"). All 5 break-glass rows have `created_xid`.
- Audit rows have no hash chain on `main`, so there is no chain to verify.
- Final counts: users 2, roles 4, role_permissions 89, grants 2 (both active, unchanged), invitations 2. `access_md5` was the same at every snapshot from baseline to end.
- Secret leakage:
  - the reset tokens of runs 1–2 do not appear in the PostgreSQL container log (`log_statement = none`, `log_min_error_statement = error`);
  - no `token=` appears in the API logs;
  - the token is never in SQL statement text.

## 8. Not done / limitations (honest)

- **Not rehearsed on Railway.** `railway connect`, the `postgres` superuser identity and the production network path are assumptions until the first production drill (docs/BACKUP-RECOVERY.md §6a (d)).
- (First rehearsal only; done in the second rehearsal below.) **The PR #83 role layout was not applied.** The procedure runs as a superuser, which bypasses table privileges, and changes no role. No `owner-login.sql` window is needed. The API's own reads and writes of these tables are unaffected by who ran the break-glass. Applying `database-roles.sql` to a rehearsal DB and repeating section 3 is a cheap follow-up once PR #83 merges.
- **The web pages (`/activate`, `/reset-password`, the MFA screens) were not driven.** Their API endpoints were.
- **Link expiry was not waited out.** Expiry is checked by the application's existing reset code (`findUsable`); `link_minutes` bounds were tested.
- **The Person-linked Owner case is refused, not supported** (a design choice; see docs/BACKUP-RECOVERY.md §6a (d)).
- **Clean-up:** the API was stopped. `iok_breakglass_test` and both clone DBs were dropped (0 `iok_breakglass%` databases remain). The worktree `/home/user/wt/bg` was removed. Temporary env, state and link files were deleted. The script copy put into the container's `/tmp` for the pty test was removed.

### Second rehearsal: Break-glass re-rehearsal under the PR #83 role layout (O-SA1), 2026-12-25

- **Code:** main `f1b3754dd22565dd1df84742e732f11c75e57de0` (PR #83 merged), detached disposable worktree `/home/user/wt/bg2` (removed afterwards). `pnpm install --frozen-lockfile`, `pnpm prepare:codegen`, `pnpm --filter @iok/api build`.
- **Break-glass files:** `ops/break-glass/owner-recovery.sql` and `lookup.sql` copied unchanged from branch `docs/initial-deployment-plan` (`/home/user/wt/b1`, not modified).
- **Database:** container `iok-b3-pg` (PostgreSQL 17.12, 127.0.0.1:5440), new DB `iok_bg2_test` owned by the superuser (as on Railway). Roles `bg2_owner` (stands in for `iok_owner`) and `bg2_app` (`iok_app`), created by `database-roles.sql` itself (`-v owner_role=bg2_owner -v app_role=bg2_app`). Host psql 16.15. All dropped at the end. `iok-pg17`/5433 not touched. Synthetic data only; $0; local only (not CI, not production).
- **Secrets:** passwords set as SCRAM verifiers only (as `\password` does), held in a 0600 PGPASSFILE / env vars, never on a command line or printed; deleted at the end. Reset token redacted from all saved evidence (`evidence-roles/`).

### 1. Production layout set-up (DEPLOYMENT.md §4 order) — PASS

1. superuser: `psql -v owner_role=bg2_owner -v app_role=bg2_app -f apps/api/prisma/roles/database-roles.sql` → exit 0, created `bg2_owner` NOLOGIN/no password, `bg2_app` LOGIN/no password.
2. superuser: runtime password set (SCRAM verifier).
3. superuser: owner password set, `owner-login.sql -v window=open` → `bg2_owner` LOGIN, VALID UNTIL +120 min.
4. migrate job, verbatim start command from DEPLOYMENT §4 with `MIGRATION_DATABASE_URL` = owner URL and no `DATABASE_URL` → 60 migrations applied, `db:runtime-narrowing` "Script executed successfully", exit 0. `audit_events` already `bg2_app=ar/bg2_owner`, `_prisma_migrations` no app entry, before any admin step.
5. superuser: `owner-login.sql -v window=close` → NOLOGIN, no password.
6. superuser: `database-roles.sql` (owner_window=closed) → exit 0 (closing checks passed).

### 2. Application as the runtime role only — PASS

- API `node dist/main.js` with `DATABASE_URL` = `bg2_app` (no owner/superuser URL in its env). Ready 200.
- `node dist/cli/iok-cli.js bootstrap-owner --email owner@example.test --name "Synthetic Owner" --operator "rehearsal operator" --output <0600 file>` with the API's env (runtime role) → exit 0. **The CLI works under the runtime role.**
- Driver `setup` 12/12 PASS: activation, forced ENROLL, TOTP + 10 codes, 3 Owner sessions (one via a recovery code), 1 open challenge, 1 failed sign-in; synthetic Admin invited, activated, TOTP enrolled, session open.

### 3. Total loss, full mode as the SUPERUSER — PASS

- `lookup.sql` (superuser) → 1 Owner row, ACTIVE, PASSWORD_SET, unlinked, 1 authenticator, 9 codes, 3 sessions.
- `psql -X -v target_email=… -v target_user_id=… -v reason=… -v operator=… -v mode=full -v app_url=http://localhost:3000 -f owner-recovery.sql` → exit 0, `BREAK-GLASS COMMITTED`, `mode=full authenticators=1 recovery_codes=9 challenges=1 sessions=3 superseded_resets=0 active_owners=1`. **The owner role stayed NOLOGIN throughout; no release window is needed.**
- DB right after: `access_md5` and `others_md5` unchanged (roles, grants, invitations, the Admin's account/sessions/factors byte-identical); Owner RESET_REQUIRED, 0 factors/codes/challenges/sessions, 1 pending reset; audit +1 (actor CLI, `databaseUser=iok` i.e. the superuser, `created_xid` stamped by the owner-owned trigger).
- Privilege/ownership snapshot (every object in `public`, role attributes, memberships, ACLs, audit triggers, presets): identical before and after.
- Driver `afterFull` 21/21 PASS: old sessions/password/open challenge refused; link verifies via the API (`/password-reset/verify` 200), old password refused as new, new password set, link single-use; sign-in forces ENROLL; old TOTP/recovery code refused; re-enrolled (10 codes), session MFA-verified; **break-glass audit row visible in `GET /audit/events` to the Owner (served by the runtime role)**; codes regenerated, old set refused, new works; normal sign-in works; Admin's existing session and password+TOTP sign-in unaffected.

### 4. After break-glass: role script + D-14 — PASS

- `database-roles.sql` re-applied (closed window) → exit 0, output identical to the post-migration run; privilege snapshot identical to the baseline (sorted, 122 lines, same md5).
- D-14: `\du bg2_app` = `No inheritance` only; `\du bg2_owner` = `Cannot login` (+ the expired-window VALID UNTIL); `rolcanlogin=f`, no password; `\dp audit_events` = `bg2_owner=arwdDxtm/bg2_owner, bg2_app=ar/bg2_owner`; `\dp _prisma_migrations` no app entry; DB ACL `{iok=CTc/iok,bg2_owner=Cc/iok,bg2_app=c/iok}` (no PUBLIC CONNECT, no T for either role); no presets; app owns 0 objects; `has_table_privilege` app on audit_events = INSERT,SELECT only; on `_prisma_migrations` none.
- As `bg2_app`: DISABLE TRIGGER (`must be owner`), TRUNCATE / UPDATE / DELETE of the break-glass audit row (`permission denied for table audit_events`), CREATE TEMP TABLE (`permission denied to create temporary tables`), system-role change with `iok.allow_system_role_change` (`can only be changed by a migration`, DETAIL owner-only), SELECT `_prisma_migrations` (denied) — all refused. SELECT of the break-glass rows and an INSERT (rolled back) succeed.
- D-15 `t|0`, D-16 `148|0|{}|0|{}|{}|…` as the runtime role (expected values).
- `prisma migrate status` (superuser) "Database schema is up to date".

### 5. mfa_only and negatives — PASS

- Negative, wrong user id (Owner email + Admin id): exit 3, `target_email and target_user_id identify different accounts`. Extra: Admin as target: `does not hold an active, organization-wide Owner grant`. Extra (layout-specific): script run as `bg2_app`: `run as a PostgreSQL superuser (current user bg2_app is not one)`. Data and privilege snapshots unchanged after all three.
- mfa_only (superuser): exit 0, `authenticators=1 recovery_codes=9 challenges=0 sessions=3`; password unchanged (`password_credentials.changed_at` same), PASSWORD_SET; privileges unchanged. Driver `afterMfaOnly` 7/7 PASS (after an API restart, see below). Two break-glass rows readable by the runtime role. Role script re-applied again → exit 0, privileges = baseline, D-14 output identical.

### Differences from the single-role rehearsal

- Owner/Admin flows and results are the same; the script needed **no change** under the role layout.
- New facts established: the script runs with the owner role NOLOGIN (no release window, no owner credential); it changes no grant, ownership, role attribute, membership or preset (role script closing checks and D-14 still pass, snapshot identical); the superuser-written audit row is append-only to the runtime role (SELECT/INSERT only) and is visible in the audit viewer; the runtime role cannot run the script (superuser guard); `bootstrap-owner` works with the runtime role's `DATABASE_URL`.
- Note: the runtime role can run `lookup.sql` (it only SELECTs tables the API already reads). Harmless; the procedure still says to run it as the superuser.

### Rehearsal artifacts (not procedure failures)

- First `afterMfaOnly` attempt: `429 RATE_LIMITED` on the Owner sign-in (in-memory per-account limit 10/15 min, used up by the rehearsal's own sign-ins; same artifact as the single-role rehearsal). API restarted, re-run 7/7 PASS.
- Host psql 16 cannot run `\l` against PG 17 (`daticulocale`); `pg_database.datacl` was queried instead. Production psql must be ≥ the server major for `\l` in D-14 (operator tooling note, not a procedure change).
- First D-14 INSERT probe failed on `audit_events_actor_check` (my probe lacked `actor_label`); privilege was granted; corrected probe succeeded.

### Leakage

- Reset token: 0 hits in API logs and the PostgreSQL container log; no `token=` in API logs. Runtime password: 0 hits in the container log (`log_statement=none`).

### Clean-up

- DB `iok_bg2_test` and roles `bg2_owner`, `bg2_app` dropped (none left). API stopped. Secret files (pgpass, passwords, MFA key, driver state, raw run output) deleted. Worktree removed.

## Script versions

Both rehearsals ran the scripts as committed in `77c43ed` (unchanged through `f63061c`):

| Script                               | SHA-256 (rehearsed)                                                |
| ------------------------------------ | ------------------------------------------------------------------ |
| `ops/break-glass/owner-recovery.sql` | `2f0b923919efa8fb643eaf6aba8b8381ce2e666aee8e56d0bac665f3c0ead1ca` |
| `ops/break-glass/lookup.sql`         | `10f13cde74524dcfb25310a2d4daaaea4a4fa45dedfb52bcebe158cfe355eaf1` |

**Review fixes after the rehearsals (2026-12-25).** Two small changes from the final review: the active-Owner count in `owner-recovery.sql` and the Owner filter in `lookup.sql` also require the Owner role to be active (`r.is_active`, matching the existing grant guard; a CHECK constraint already keeps the SYSTEM Owner role active, so this is defence in depth), and a trailing `/` in `app_url` is stripped. Local check only (throwaway `_test` database on main's schema, synthetic Owner, local Docker; not CI, not Railway): `lookup.sql` lists the Owner; a negative case (mismatched id) exits 3 with no change; a `full` run with `app_url` ending in `/` exits 0, prints the link with a single `/reset-password`, writes the `identity.break_glass.owner_recovery` audit row (actor `CLI`) and a PENDING reset, and leaves the account `RESET_REQUIRED`. The database was dropped afterwards. The production drill uses these versions:

| Script                               | SHA-256 (current)                                                  |
| ------------------------------------ | ------------------------------------------------------------------ |
| `ops/break-glass/owner-recovery.sql` | `5f66ebd0a579923d1c339b614d0d1c880a49b7394acc5d436919cbd8ec847af7` |
| `ops/break-glass/lookup.sql`         | `9541a6bd0989fbd092d4db3be7af9a6c1b63110161a50b28d0505024b90c3177` |

Before the drill, compare `sha256sum ops/break-glass/*.sql` on the release commit with this table.
