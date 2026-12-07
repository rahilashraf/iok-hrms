# Historical UUIDv7 attendance-exception identifiers — guard-migration design

**Status: approved by the Owner on 2026-12-07 (OPEN-DECISIONS §0s, option (i)) and implemented on the PR #56 branch as `apps/api/prisma/migrations/20261207120000_attendance_exception_id_check/` (§13).** Not merged, not deployed, and no deployment is authorized.

- §1–§12 are the reviewed design. §9 records the local prototype that validated it (uncommitted, then deleted). §13 records the implementation and its tests.
- The implementation is the §5 SQL, unchanged apart from explanatory comments.
- Once the migration is applied to a database, that database holds and accepts only random UUIDv4 exception ids. A database holding incompatible ids cannot be migrated.
- Ids already copied outside a database (exports, logs, client caches) are beyond any migration. None exist beyond development, because nothing has been deployed.

## 1. Problem

Before PR #56, `raiseException` created exception ids with `uuid7(now)`. The first 48 bits of a UUIDv7 are its creation time in milliseconds.

A MINIMAL reader is a unit-scoped reviewer seeing a Person-level exception (D2). It is deliberately given no times (`createdAt`, `updatedAt` and `resolvedAt` are `null`). But it does receive the `id` and the list cursor `<localDate>.<id>`. A v7 id therefore discloses the creation millisecond, which is often a clock-in, clock-out or capture instant.

PR #56 gives **new** exceptions random UUIDv4 ids (§0q item 1). This design covers the **historical** rows.

## 2. Inventory

### 2.1 Creation paths

| Path                                                                                                                                                                                                                                 | Id                                                                                                                                     | Evidence                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `raiseException` (`apps/api/src/attendance/attendance-exceptions.ts`). The only `INSERT INTO attendance_exceptions` in `apps/api/src`. Capture, missing clock-out, manual entry, presence, derivation and reconciliation all call it | `randomUUID()` (v4) on this branch; `uuid7(now)` on `main` `8b9c4a5`                                                                   | Code search, confirmed by the independent review        |
| SQL functions, triggers, migrations, seeds, scripts                                                                                                                                                                                  | None insert exceptions                                                                                                                 | Search of `prisma/migrations`, `scripts`, `prisma/*.ts` |
| `apps/web`                                                                                                                                                                                                                           | No exception UI or writer                                                                                                              | Review                                                  |
| Test fixtures                                                                                                                                                                                                                        | 11 raw inserts (including the `INSERT … SELECT` in `attendance-derivation.int-spec.ts`), all v4 (`randomUUID()`); no test uses `uuid7` | Search of `apps/api/test`                               |
| Prisma schema                                                                                                                                                                                                                        | `id String @id @db.Uuid`, no default                                                                                                   | `schema.prisma`                                         |

### 2.2 References to exception ids

| Reference                                                                                                               | Kind                                                                                                 | Readers                                            |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `attendance_exceptions.id` (primary key)                                                                                | Column                                                                                               | Review API (§3)                                    |
| Foreign keys                                                                                                            | **None.** No table references `attendance_exceptions.id`                                             | —                                                  |
| `audit_events.subject_id` with `subject_type = 'attendance_exception'` (reopened, resolved, dismissed, `access.denied`) | Text, append-only                                                                                    | `audit.read`: ORGANIZATION scope only              |
| `audit_events.details.openExceptionIds` (manual clock-out of an UNRESOLVED session)                                     | JSON, append-only                                                                                    | `audit.read`: ORGANIZATION scope only              |
| `attendance_exceptions.details.notConfirmedExceptionId` (PRESENCE_OUTSIDE_WINDOW)                                       | JSON, immutable (guard trigger)                                                                      | FULL readers only (`details` is `null` below FULL) |
| `idempotency_keys` stored responses                                                                                     | None. The only idempotent review route is correction-request creation, which returns no exception id | —                                                  |
| Notifications, outbox, correction requests                                                                              | None                                                                                                 | —                                                  |
| Day view (`attendance-day.ts`)                                                                                          | None. It returns type, severity and status only                                                      | —                                                  |
| Capture, presence and manual-entry responses; problem details                                                           | None                                                                                                 | Review                                             |

### 2.3 Existing UUIDv7 rows, and deployed databases

- **Deployed databases: none.** DEPLOYMENT.md says "nothing has been deployed". There is no production, pilot or staging database.
- **CI:** ephemeral service databases, destroyed after each run.
- **Local databases in the verification container** (counted 2026-12-07, before the prototype runs): none holds a v7 exception id. The only populated one held 67 v4 rows, all created by this branch.
- **Databases that cannot be inventoried from here** (other developers' machines, any database a `main` build populated before PR #56) may hold v7 rows. The guard (§5) **detects** them at deploy time and refuses to proceed.

Normally, every v7 id in an audit row or in another exception's `details` belongs to a v7 exception row that still exists. Exceptions cannot be deleted or truncated (`attendance_exceptions_no_delete` / `_no_truncate`), so the guard's scan of `attendance_exceptions` also covers those references. The table owner can disable those triggers (scenario B did, in a scratch copy). In that case audit rows could outlive their exception. Audit is ORGANIZATION-only, so this does not reach a MINIMAL reader (§8).

## 3. Exposure review

| Surface                                                | FULL (ORG)                        | SCOPED                            | MINIMAL                                                                                           |
| ------------------------------------------------------ | --------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------- |
| List and detail `id`                                   | Exposed; `createdAt` also exposed | Exposed; `createdAt` also exposed | **Exposed; `createdAt` withheld. A v7 id leaks it**                                               |
| List `nextCursor` (`<localDate>.<id>`)                 | Same                              | Same                              | **Leaks, as above**                                                                               |
| Resolve and reopen responses (`toItem` projection)     | Same                              | Same                              | **Leaks, as above**                                                                               |
| Bulk dismiss response `{id, outcome, version}`         | Echoes the ids the caller sent    | Same                              | Same; nothing new is disclosed                                                                    |
| Ordering within a date (`ORDER BY local_date, id`)     | —                                 | —                                 | With v7 ids, the order reveals relative creation order without decoding. With v4 ids it is random |
| `details` (including `notConfirmedExceptionId`)        | Exposed                           | `null`                            | `null`                                                                                            |
| Audit subject and details                              | `audit.read` (ORG)                | Not readable                      | Not readable                                                                                      |
| Day view, capture, presence and manual-entry responses | No exception ids                  | No exception ids                  | No exception ids                                                                                  |

**Conclusion:** the disclosure is limited to MINIMAL readers, through `id`, cursors and ordering, on rows whose id is time-based. FULL and SCOPED readers already receive `createdAt`, so for them an id adds nothing.

The `toItem` code comment says SCOPED shows "no times", but SCOPED returns `createdAt` (D2 hides only subject ids and details at that level). That inconsistency is noted for a later code-comment fix, not changed here.

## 4. How the design handles historical UUIDv7 identifiers

### 4.1 Approach: guard, do not rewrite

- **No deployed database exists (§2.3), so no historical v7 row needs to be kept.** The guard turns that fact into a checked precondition of every future `migrate deploy`.
- A database with any non-v4 exception id **cannot be migrated**. A database that passes **can never again receive** one (§5).
- No primary key, audit row or JSON reference is rewritten.

### 4.2 Why MINIMAL responses and cursors can then never carry a v7 value

1. Every id a reader can receive (`id`, `nextCursor`, and the ordering within a date) comes from `attendance_exceptions.id` (§3). No other table supplies exception ids to API responses.
2. Before the constraint exists, the guard refuses any database holding a non-v4 id (scenarios B and B′).
3. After it exists, PostgreSQL refuses every insert of a non-v4 id, from any path (scenario F). The guard trigger forbids changing an id (scenario F).
4. So in a migrated database, every id that MINIMAL items, cursors or ordering can expose is a random v4, which carries no time.

No API contract, projection or visibility rule changes. The fix is entirely in what data can exist.

### 4.3 Alternatives, if a kept database ever did hold v7 rows

None of these is proposed. Each needs separate Owner authorization.

| Option                                                       | Status                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rewrite ids in a separately approved migration               | **Permitted by §0q item 1 with its own approval.** Not proposed: the old ids remain in append-only audit rows and immutable exception `details` (§2.2). A mapping would have to be a new append-only record, and immutable rows would reference ids that no longer exist. It needs its own design |
| Hide v7 rows from MINIMAL readers                            | Not acceptable: exceptions would silently leave a reviewer's queue ("flagged, not silently discarded"). It is also an authorization change                                                                                                                                                        |
| Opaque or translated ids (a second public id, keyed handles) | Excluded by §0q item 1: no new server secret or id-translation architecture                                                                                                                                                                                                                       |

## 5. Proposed migration (exact)

`apps/api/prisma/migrations/<timestamp>_attendance_exception_id_check/migration.sql`:

```sql
-- Attendance exception identifiers are random UUIDv4 (OPEN-DECISIONS §0q item 1, §0s):
-- refuse to migrate a database that holds any other form, and keep it that way.
SET LOCAL lock_timeout = '5s';

LOCK TABLE "attendance_exceptions" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM "attendance_exceptions"
  WHERE NOT (substr("id"::text, 15, 1) = '4' AND substr("id"::text, 20, 1) IN ('8', '9', 'a', 'b'));
  IF n > 0 THEN
    RAISE EXCEPTION 'attendance_exceptions holds % identifier(s) that are not random UUIDv4', n
      USING ERRCODE = 'check_violation',
            HINT = 'Historical time-ordered exception ids must not be deployed (PR56-EXCEPTION-ID-GUARD-DESIGN.md). Recreate the development database; never rewrite ids in place.';
  END IF;
END $$;

ALTER TABLE "attendance_exceptions"
  ADD CONSTRAINT "attendance_exceptions_id_check"
  CHECK (substr("id"::text, 15, 1) = '4' AND substr("id"::text, 20, 1) IN ('8', '9', 'a', 'b'));
```

### 5.1 Schema change

- **One named CHECK constraint** on an existing table, following the `<table>_<column>_check` convention (review F6). Nothing else: no table, column, index, trigger, function, data or Prisma model change.
- **Prisma does not model CHECK constraints.** 29 existing migration files add CHECK constraints, and drift stays clean (scenario A).
- **The CHECK expression:** `uuid::text` is always lowercase in the 8-4-4-4-12 form. Character 15 is the version and character 20 is the RFC 4122 variant. `gen_random_uuid()` and `node:crypto` `randomUUID()` both satisfy it. v1, v6, v7, v8, nil and wrong-variant ids are refused (scenario F).

### 5.2 What it enforces

- **The DO block** fails the migration when any existing id is not v4. The message gives a **count only**, never an id, Person or date.
- **The constraint** keeps the table v4-only for every path: application code, raw SQL, `INSERT … ON CONFLICT` (scenario F), and a future regression to `uuid7` (scenario E).
- The explicit check runs before the constraint so that the failure is clear. Without it, `ADD CONSTRAINT` would also fail, with PostgreSQL's generic message.

### 5.3 Locking (review F4, F5)

- **Transaction:** with Prisma 7.10.1, the file is sent as one multi-statement query, so PostgreSQL runs it as one implicit transaction. This was **observed**:
  - a failed guard leaves no constraint;
  - `SET LOCAL lock_timeout` took effect.

  It is not a documented Prisma guarantee. It fails safe for a runner that stops at the first error: if the statements were ever run separately, `LOCK TABLE` outside a transaction would error, and nothing would change. A runner that continued after errors would still apply the pre-check and the constraint correctly, but without the 5 s lock bound (implementation review F5; recorded, no SQL change).

- **Lock mode:** `ACCESS EXCLUSIVE` is taken up front because `ADD CONSTRAINT … CHECK` needs it anyway, and upgrading from a weaker lock could deadlock.
- **What waits:** it blocks **readers and writers** of `attendance_exceptions` (review list and detail, day view, capture, presence, manual entry, derivation) for one sequential scan of the table. A queued lock request also makes later readers wait, for at most the timeout.
- **Timeout:** with `lock_timeout = '5s'`, the migration fails rather than queuing behind a long transaction (scenario C).
- **No benefit from `NOT VALID` + `VALIDATE`:** the whole file is one transaction, so it would not reduce locking.

### 5.4 Compatibility

- No API, contract, permission, visibility or audit change.
- Every code path and test fixture already produces v4 ids. The full integration suite passes with the constraint (scenario D).
- Lifecycle updates (resolve, dismiss, reopen, supersede) never change `id`, because the guard trigger forbids it. PostgreSQL re-checks the CHECK on every update, and the row's id already satisfies it (scenario D).

## 6. Failure and recovery procedure

### 6.1 Outcomes

| Situation                    | What happens                                                                                                                                                               | Recovery                                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh or v4-only database    | Applies in milliseconds. A second `migrate deploy` is a no-op                                                                                                              | —                                                                                                                                                                                                                                                                         |
| Any non-v4 exception id      | Fails with `23514`, a count-only message, and the HINT. Nothing changes. Prisma records the migration as **failed**, and every later `migrate deploy` stops with **P3009** | **Development or test database:** drop and recreate it (synthetic data only), then deploy. **Any database with kept data:** stop. This is an incident, not a routine failure. Do not resolve the migration. The rewrite needs a separate design and Owner approval (§4.3) |
| Lock not obtained within 5 s | Fails with `55P03`. Nothing changes. The migration is recorded as failed (P3009)                                                                                           | Wait until the blocking transaction ends, then `prisma migrate resolve --rolled-back <name>` and `migrate deploy` again (scenario C). Schedule outside capture hours if repeated                                                                                          |
| Any other error              | The transaction rolls back. The migration is recorded as failed                                                                                                            | Investigate. Use `--rolled-back` only after confirming that nothing was applied (the detection query in §6.3 shows `constraint_ok = false`)                                                                                                                               |

### 6.2 Prohibited

- **`prisma migrate resolve --applied`** for this migration. It marks the migration applied without running it. `migrate status` then reports "up to date" and `migrate diff` reports no drift, while the constraint is missing (observed in scenario B′). The bypass is invisible to Prisma (review F3).
- **Rewriting or deleting exception ids** to make the guard pass.
- **Disabling the guard or exception triggers** on any kept database.

### 6.3 Detection

Run this after every deploy (it is also regression test 2 in §10):

```sql
SELECT
  EXISTS (SELECT 1 FROM pg_constraint c
          WHERE c.conrelid = 'attendance_exceptions'::regclass
            AND c.conname = 'attendance_exceptions_id_check' AND c.contype = 'c' AND c.convalidated
            AND pg_get_constraintdef(c.oid) = 'CHECK (((substr((id)::text, 15, 1) = ''4''::text) AND (substr((id)::text, 20, 1) = ANY (ARRAY[''8''::text, ''9''::text, ''a''::text, ''b''::text]))))')
  AS constraint_ok,
  (SELECT count(*) FROM attendance_exceptions
   WHERE NOT (substr(id::text, 15, 1) = '4' AND substr(id::text, 20, 1) IN ('8','9','a','b'))) AS non_v4_rows;
```

- **Expected:** `constraint_ok = true` and `non_v4_rows = 0`.
- **Observed:** `t|0` on a correctly migrated database and `f|1` after the `--applied` bypass (scenario B′).
- When implemented, the DEPLOYMENT.md runbook gets this check and the §6.2 prohibition.

### 6.4 Rollback and compatibility (review F10)

- **Schema:** Prisma has no down migrations. A forward migration `ALTER TABLE "attendance_exceptions" DROP CONSTRAINT "attendance_exceptions_id_check";` removes the constraint instantly. No data depends on it, and dropping it needs its own approval.
- **Ordering:** the migration must never reach `main` without, or before, the v4 code. Code before PR #56, and any branch based on `main` before PR #56 (including PR #50), still generates `uuid7`. Against a migrated database, every exception insert would fail with `23514`, which would stop capture: clients get a generic `500 INTERNAL_ERROR` (scenario E). Such branches must include PR #56 before they run against a migrated database.
- **Prisma does not stop an older build** (observed after approval). `prisma migrate status` from `main` `8b9c4a5` against a migrated database exits `0`: "Database schema is up to date!". `migrate deploy` reports "No pending migrations to apply". Old code therefore starts, and only its exception inserts fail. The safeguards are:
  - the constraint, which fails closed and writes nothing (§13, HTTP test);
  - the operator's compatibility check before deployment (DEPLOYMENT.md §4, exception identifier guard);
  - the rollback rule in DEPLOYMENT.md §9.
- **Logs during such an outage** (scenario E):
  - the server error log records the code `23514` and the constraint name only. None of 19 entries contained the failing row or an id;
  - PostgreSQL's own server log would contain its "Failing row contains …" detail. That log is an operator resource. Its retention and access follow the database's log configuration.

## 7. Creation paths protected

- **Every creation path is protected,** because the CHECK is enforced by PostgreSQL on the table, not by the application.
- **Application, fixture and SQL paths:** `raiseException` (the only application insert), raw SQL, fixtures, `INSERT … ON CONFLICT` and any future path are all refused unless the id is v4 (scenarios E and F).
- **What it does not protect against:**
  - a table owner or superuser who drops the constraint (role separation, PR56-LINK-HISTORY-DESIGN §6);
  - an id that has v4 **form** but is not random. Only `randomUUID()` writes ids today.

## 8. Residual privacy exposure

| Item                                                     | Exposure                                                                                                                                                                                             | Disposition                                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `audit_events.subject_id` and `details.openExceptionIds` | Hold exception ids. In a migrated database they are v4 (the rows exist only for v4 exceptions, §2.3)                                                                                                 | ORGANIZATION-only (`audit.read`). FULL readers already see `createdAt`. No change                               |
| Exception `details.notConfirmedExceptionId`              | Same                                                                                                                                                                                                 | FULL only. No change                                                                                            |
| Audit rows outliving a deleted v7 exception              | Possible only if the table owner disabled the no-delete triggers                                                                                                                                     | ORGANIZATION-only. No MINIMAL path. Covered by the role separation                                              |
| `personId` on MINIMAL items                              | **Outside scope.** Person ids are UUIDv7 (`@default(uuid(7))`). They disclose when the Person record was created (HR data entry), not attendance timing. This is the project convention (DATA-MODEL) | Recorded for the Owner. No change proposed                                                                      |
| `occurrenceId` on SCOPED items                           | uuid7 of the schedule publication, alongside `createdAt`. MINIMAL items carry no occurrence id                                                                                                       | No new disclosure                                                                                               |
| PostgreSQL server log during a `uuid7` outage            | "Failing row contains …"                                                                                                                                                                             | An operator resource. Only reachable by running pre-PR-#56 code against a migrated database, which §6.4 forbids |

## 9. Prototype validation: exact results (local, uncommitted, $0)

Environment: PostgreSQL 17 (Docker, local), Prisma 7.10.1, Node 24, synthetic data, branch head `b1d5984`.

The SQL in §5 was placed in a temporary directory `prisma/migrations/20261207120000_attendance_exception_id_v4_PROTOTYPE/` for these runs only.

- A–E first used the constraint name `attendance_exceptions_id_v4`. A′, B′ and F were rerun after the rename to `attendance_exceptions_id_check` (review F6). The definition is identical.
- Afterwards, the directory was deleted and every scratch database dropped. The branch test database was recreated from the committed migrations: no prototype record, no constraint.
- `git status` showed only this document.

| Scenario | Setup                                                                                                                              | Exact result                                                                                                                                                                                                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A**    | Fresh database; all branch migrations plus the prototype                                                                           | "All migrations have been successfully applied." `migrate diff --exit-code`: exit 0, "No difference detected." `migrate status`: "Database schema is up to date!" The constraint exists                                                                                                                                                                                                      |
| **A′**   | Same, renamed constraint                                                                                                           | Applied. Drift exit 0. A **second `migrate deploy`**: "No pending migrations to apply." `convalidated = t`. The definition matches §6.3                                                                                                                                                                                                                                                      |
| **B**    | A copy of the branch test database (67 v4 rows); one id rewritten to v7 in the copy (triggers disabled for the fixture only)       | Failed: `Database error code: 23514`, "attendance_exceptions holds 1 identifier(s) that are not random UUIDv4", with the HINT. Constraint count 0; the row is unchanged (1 v7, 67 total). `_prisma_migrations`: failed (`finished_at` null). Next `migrate deploy`: **P3009**                                                                                                                |
| **B′**   | A mixed database (1 v7 + 66 v4), renamed constraint                                                                                | Same failure, reporting exactly 1. The v7 id appears **0 times** in the output. Constraint count 0, the row is unchanged, P3009 on redeploy. `migrate status` lists the failed migration. Then `migrate resolve --applied`: `migrate status` "Database schema is up to date!", `migrate diff` exit 0, but the §6.3 detection gives `f\|1` (the bypass is caught only by detection)           |
| **C**    | A concurrent session holding a lock on `attendance_exceptions` (`SELECT …; pg_sleep(20)`)                                          | Failed: `Database error code: 55P03`, "canceling statement due to lock timeout", after **6 s** elapsed. Constraint count 0. P3009 recorded. After the lock was released: `migrate resolve --rolled-back` then `migrate deploy`: "All migrations have been successfully applied." Constraint present                                                                                          |
| **D**    | Full integration suite (`pnpm test:integration`) on a fresh test database **with** the prototype applied (`convalidated = t`)      | **124 files, 1639 tests passed**, 0 failed. Afterwards: 67 exception rows, all v4                                                                                                                                                                                                                                                                                                            |
| **E**    | `raiseException` temporarily switched back to `uuid7(input.now)`, with the prototype applied. Specs: capture, presence, derivation | **49 of 99 tests failed**, each with `23514` on the constraint (44 references to the constraint name). The HTTP clients received **500**. The server log `http.unhandled_error` entries (19) contained the code and constraint name, but **no row data and no v7 id**. The source was restored (`git diff` empty)                                                                            |
| **F**    | A copy of the migrated database, renamed constraint; raw inserts copying an OPEN row with a new id and dedupe key                  | Refused with `23514 attendance_exceptions_id_check`: v7, v1, v6, v8, nil, and v4 with an invalid variant. **Accepted:** `gen_random_uuid()` (v4). **v7 with a conflicting dedupe key under `ON CONFLICT … DO NOTHING`: still refused** (the CHECK is evaluated before conflict handling). **Changing an id:** refused by the guard trigger ("an attendance exception's cause never changes") |

## 10. Regression tests to add with the approved migration (implemented: §13)

These go in a new `attendance-exception-id-migration.int-spec.ts`, using the existing scratch-database migration harness (the pattern of `attendance-derivation-migration.int-spec.ts`):

1. **Fresh database:** the constraint exists.
2. **Constraint integrity:** `convalidated` is true and the definition matches §6.3 exactly. This catches `resolve --applied`.
3. **v7 refused before the migration:** a v7 row in a database migrated to the previous migration makes the guard fail with `23514`. The message and HINT contain a count and **no id**. No constraint is created and the row is unchanged.
4. **Mixed v7 and v4:** the guard reports exactly the number of non-v4 rows.
5. **v4-only database:** the migration applies. A second deploy is a no-op. Existing rows go through resolve, dismiss, reopen, and supersede by derivation.
6. **After the migration:** inserts with v7, v1, v6, v8, nil and wrong-variant ids fail with `23514`. A v4 insert succeeds. A v7 insert under `ON CONFLICT (dedupe_key) … DO NOTHING` still fails.
7. **Id immutability:** changing an id is refused by the guard trigger.
8. **Generic failure:** a capture through a `uuid7`-generating stub returns a generic `500` problem with no id or row data.
9. **Kept:** the "PR #56 item 1" exposure test (MINIMAL ids and cursors are v4; the 48-bit prefix is not near the creation instant), and the isolation, D3 and protected-Person suites, unchanged.
10. **Not automated:** the lock-timeout behaviour (timing-dependent). It is documented and observed (scenario C).

## 11. Independent review (read-only) and dispositions

The review covered the code inventory, the exposure analysis, the migration SQL, locking, compatibility, failure modes, isolation and privacy.

**Verdict:** "technically sound and the narrowest option within the Owner's constraints". It is fit for Owner approval once F1–F3 are fixed. There were no High findings.

| ID  | Sev    | Finding                                                                                                | Disposition                                                                                                                                                                                        |
| --- | ------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Medium | The prototype directory was still in the worktree, untracked, while the draft said it had been removed | **Fixed.** Deleted after the runs. Scratch databases dropped. The test database was recreated without it. The working tree holds only this document (§9)                                           |
| F2  | Medium | Results of D and E were referenced but not recorded; §0s did not exist                                 | **Fixed.** Exact results are in §9. OPEN-DECISIONS §0s added                                                                                                                                       |
| F3  | Medium | `migrate resolve --applied` leaves no trace that Prisma can see                                        | **Fixed in the design.** It is prohibited (§6.2). The detection query (§6.3) is demonstrated in B′, and is regression test 2. A DEPLOYMENT.md runbook step is included in the implementation scope |
| F4  | Low    | Single-transaction execution is an observed Prisma behaviour, not a guarantee                          | **Fixed.** §5.3 states "observed with Prisma 7.10.1" and why it fails safe                                                                                                                         |
| F5  | Low    | `ACCESS EXCLUSIVE` blocks readers too                                                                  | **Fixed** (§5.3)                                                                                                                                                                                   |
| F6  | Low    | The constraint name broke the `<table>_<column>_check` convention                                      | **Fixed.** Renamed to `attendance_exceptions_id_check`. A′, B′ and F were rerun with it                                                                                                            |
| F7  | Low    | Bulk dismiss does not use `toItem`; the `toItem` comment says SCOPED has "no times"                    | **Fixed** in §3. The code comment is noted (§3), not changed in this docs-only commit                                                                                                              |
| F8  | Low    | "Every v7 id in audit has a live row" depends on triggers the owner can disable                        | **Fixed** (§2.3, §8)                                                                                                                                                                               |
| F9  | Low    | Rewriting was called "not acceptable", but §0q allows it with separate approval                        | **Fixed** (§4.3)                                                                                                                                                                                   |
| F10 | Low    | Ordering with `main` and PR #50, and logs during an outage                                             | **Fixed** (§6.4). Scenario E confirmed that the application log carries no row data                                                                                                                |
| F11 | Info   | 11 raw test inserts, not 10                                                                            | **Fixed** (§2.1)                                                                                                                                                                                   |
| F12 | Low    | Missing test cases                                                                                     | **Added** to §10. Several were exercised in A′, B′ and F                                                                                                                                           |
| F13 | Info   | State that the status stays "not fixed" until the migration is applied                                 | **Fixed** (status line)                                                                                                                                                                            |

## 12. Owner decision required (OPEN-DECISIONS §0s): decided 2026-12-07, option (i)

1. **Approve or reject the guard migration in §5 as written.** That covers:
   - the count-only failure;
   - the permanent `attendance_exceptions_id_check` constraint;
   - the 5 s lock timeout;
   - the detection check (§6.3);
   - the regression tests (§10).

   If approved, also choose **where** it is implemented:
   - **(i) in PR #56 before merge** (recommended: the v4 code and the guard ship together, satisfying the ordering rule in §6.4); or
   - **(ii) in a follow-up PR** merged immediately after PR #56, accepting that `main` briefly has v4 code without the guard.

2. **Confirm the operational rules:**
   - a database that fails the guard is recreated (development) or treated as an incident (kept data);
   - `migrate resolve --applied` is never used for this migration;
   - code before PR #56 never runs against a migrated database.
3. **Note** the `personId` observation (§8). No change is proposed.

Until item 1 is approved and implemented, the historical-identifier issue remains **open**. Approving this design does not by itself close it.

## 13. Implementation (Owner approval 2026-12-07, option (i))

**Files:**

- `apps/api/prisma/migrations/20261207120000_attendance_exception_id_check/migration.sql`: the §5 SQL verbatim, with comments. The name follows `<timestamp>_<snake_case>`, and the migration is ordered after `20261206120000_attendance_correction_requests`.
- `apps/api/prisma/checks/attendance-exception-id-guard.sql`: the read-only §6.3 check, committed. The operator runbook (DEPLOYMENT.md §4, checklist D-15) and the regression tests run the same file.
- `docs/DEPLOYMENT.md`: pre-deployment compatibility and database-state checks, the failure and recovery table, the `resolve --applied` prohibition, D-15, and the rollback exception.
- No application code changes. `raiseException` already uses `randomUUID()`. Not broadened to other tables or identifier types. Person ids are unchanged.

**Regression tests** (each mapped to the approval):

| Approval item                                                                                                 | Test                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fresh database migration; repeated deployment                                                                 | `attendance-exception-id-migration.int-spec.ts` "a fresh installation…": the check reports `t`/`0`, one migration record, a second deploy reports "No pending migrations", `migrate status` is clean                                                                                                                                                   |
| Existing v4 data, no corruption of foreign keys, audit or JSON references                                     | "upgrades a v4-only database…": byte-identical fingerprint of every exception row and of every audit row with an exception subject or `openExceptionIds`, before and after. An exception's `notConfirmedExceptionId` is included                                                                                                                       |
| Existing UUIDv7 data                                                                                          | "refuses a database holding UUIDv7 exception ids…": `23514`, "holds 2 identifier(s)", HINT. No id, Person, event or row data in the output. Fingerprint unchanged, no constraint, the migration recorded as failed, `P3009` on redeploy                                                                                                                |
| Lock timeout and recovery                                                                                     | "a lock timeout fails cleanly…": an `ACCESS SHARE` holder; `55P03` after at least 5 s; nothing changed; `P3009`; then `resolve --rolled-back` and a redeploy pass the check                                                                                                                                                                            |
| Missing-constraint detection                                                                                  | "the PostgreSQL check detects…": dropped, replaced by `CHECK (true)`, and `NOT VALID`. Each time Prisma `migrate status` and `migrate diff` are clean while the check reports `constraint_ok = false`                                                                                                                                                  |
| Valid v4 insertion; rejection of v1, v6, v7, v8, nil and invalid variants; raw SQL and `INSERT … ON CONFLICT` | "after the migration only random UUIDv4 ids are accepted…": v1, v3, v5, v6, v7, v8, nil, max and four non-RFC variants are refused (`23514`, the named constraint). Node `randomUUID()`, PostgreSQL `gen_random_uuid()` and upper-case input are accepted. A v7 id under `ON CONFLICT … DO NOTHING` is refused; a v4 duplicate is skipped              |
| Immutable exception identifiers                                                                               | "exception ids stay immutable…": an update to v4 or v7 is refused by the guard trigger; delete is refused                                                                                                                                                                                                                                              |
| All existing exception creation paths                                                                         | Unit test `src/attendance/attendance-exception-ids.spec.ts`: exactly one `INSERT INTO attendance_exceptions` in `src` (`raiseException`), using `randomUUID()`, no `uuid7`, no ORM create. The full integration suite runs every creation path (capture, presence, manual entry, missing clock-out, derivation, reconciliation) against the constraint |
| Client responses on failure                                                                                   | `attendance-administration.int-spec.ts` "PR #56 §0s…": an older build is simulated by a temporary trigger that sets a UUIDv7 id. The clock-out returns a generic `500 INTERNAL_ERROR` with no id, Person, constraint, SQLSTATE or row text. Nothing is written. With v4 ids the same request succeeds                                                  |
| MINIMAL response and cursor privacy                                                                           | Kept: `attendance-review.int-spec.ts` "PR #56 item 1" (every exposed id and cursor id is v4, and the 48-bit prefix is not near the creation instant)                                                                                                                                                                                                   |
| Compatible review operations                                                                                  | Kept: the review, isolation, D3 and protected-Person suites, run unchanged against the constraint                                                                                                                                                                                                                                                      |

**Mutation checks** (each mutant was run against the spec, then reverted):

| Mutation                             | Result                          |
| ------------------------------------ | ------------------------------- |
| No pre-check (`IF false`)            | The v7 test fails               |
| Variant `c` allowed                  | 4 tests fail                    |
| Constraint `NOT VALID`               | 4 tests fail                    |
| Version 7 accepted                   | 4 tests fail                    |
| No `lock_timeout`                    | The lock test fails (times out) |
| `uuid7` restored in `raiseException` | The unit test fails             |

Verification, performance, review and CI results: BATCH-4.6MIN-A-LOCAL-VERIFICATION §8 and BATCH-4.6MIN-A-SECURITY-REVIEW §8.
