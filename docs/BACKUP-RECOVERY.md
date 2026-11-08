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
workstation or a Railway shell:

```bash
pg_dump --format=custom --no-owner --no-privileges --file="iok-hrms-$(date +%Y%m%d-%H%M).dump" "$DATABASE_URL"
```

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

`scripts/backup-restore-rehearsal.sh <source-url>` (`pnpm ops:backup-rehearsal`) does the
following, and only accepts a **local `*_test` database**:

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
2. **Dump and restore.** `pg_dump --format=custom` to a private (0600) file, then `pg_restore`
   into a new database.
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
   - there is no schema drift (`prisma migrate diff`);
   - `prisma migrate status` reports it up to date.
5. **Clean up.** Drop the restored database and delete the dump.

Batch 10 rehearsal result (synthetic data in the e2e database after the performance test):

- **Data:** 6,026 accounts and 100,212 audit events.
- **Dump:** 5.4 MB, created in 456 ms; restored in 832 ms.
- **Checks:** fingerprints matched, append-only held, and drift and status were clean.

Details are in [`PHASE-1-ACCEPTANCE.md`](PHASE-1-ACCEPTANCE.md#9-backup-and-restore).

Phase 2, Batch 2.1 rehearsal (local test database, synthetic data; 2026-11-04): fingerprints
matched, including the new tables and every new trigger. Append-only and identity protection
held, and drift and status were clean.

Restores work with the guard triggers, because `pg_restore` loads data before it creates
triggers. Never disable triggers to "fix" a restore.

### Production restore [operator]

1. **Stop writes.** Scale `api` to zero (or stop it). `web` will show "service unavailable".
2. **Restore into a _new_ database.** Use the platform restore, or decrypt the dump and run
   `pg_restore --no-owner --no-privileges --exit-on-error --dbname=<new database url> <dump>`.
   Never restore over the only copy.
3. **Verify the restore.** Point a one-off shell at the new database and run the fingerprint
   queries from the rehearsal script. Then run `pnpm --filter @iok/api exec prisma migrate status`.
4. **Check the MFA key.** Confirm the key in Railway is the one that was in use when the backup
   was taken (§4).
5. **Switch over.** Point `api`'s `DATABASE_URL` at the restored database, start `api`, check
   `/api/v1/health/ready`, sign in as an Owner, and open the audit log.
6. **Record the restore.** Note in IOK's incident log the backup timestamp, the data-loss window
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
  locked locations, or a hardware-backed password vault with two administrators). Keep them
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

| Situation                                                 | Procedure                                                                                                                                                                                                                                                              | Status                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| **Lost database credentials**                             | Rotate the database password in the provider, update `DATABASE_URL` in Railway, redeploy `api`. Review the audit log and the provider's access logs for misuse.                                                                                                        | Needs approval [operator]           |
| **Leaked database credentials**                           | As above, immediately. Revoke all sessions (`UPDATE sessions SET revoked_at = now(), revoked_reason = 'ADMIN_REVOKED' WHERE revoked_at IS NULL`, by an operator, then audit-noted). Consider rotating the MFA key if a dump may have leaked.                           | Needs approval [operator]           |
| **Database corruption**                                   | Stop `api`. Restore the newest good backup into a new database (§3), verify, switch over. Do not attempt in-place repair of audit rows; they are append-only by design.                                                                                                | Implemented (restore) + [operator]  |
| **A person loses Google Authenticator**                   | Sign in with a recovery code, then re-enroll. If they have no codes left, a **second administrator** with control of the account resets their MFA (`POST /users/:id/mfa/reset`, reason required). The same administrator cannot also reset their password within 24 h. | Implemented                         |
| **An Owner loses Google Authenticator**                   | As above. Another Owner performs the reset; only an Owner controls an Owner.                                                                                                                                                                                           | Implemented (needs ≥ 2 Owners)      |
| **The sole Owner loses authenticator and recovery codes** | No in-app recovery. **Emergency Owner recovery is deferred** (decision Q4, [`MFA.md`](MFA.md)); there is deliberately no bypass. Prevention: keep at least two Owners, and keep each Owner's recovery codes in a safe.                                                 | Deferred; prevention is required    |
| **A deployment applied a bad migration**                  | Roll back code (§9 of [`DEPLOYMENT.md`](DEPLOYMENT.md)). Migrations are forward-only: fix forward with a reviewed migration, or restore the pre-release backup and accept losing changes made since.                                                                   | Implemented (backup before release) |

## 6. Owner account recovery: limitations

- **No unrestricted bypass.** There is no command or endpoint that grants Owner access to
  someone without an authenticated, authorized Owner. The bootstrap command works **only
  while no active Owner exists**. It cannot be used to take over a running installation.
- **If every Owner is unusable**, recovery requires a deliberate, audited, operator-run database
  procedure with two people present. IOK must design and approve it before go-live, and it
  must record an audit event. It is not implemented, by decision.
- **Prevention is the control.**
  - Keep two or more Owners, each with Google Authenticator and printed recovery codes in a
    safe.
  - Escrow the MFA key (§4).
  - Rehearse §3 quarterly.
