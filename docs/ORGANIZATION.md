# IOK-HRMS — Organization and Program Structure

Status: backend implemented in Phase 2, Batch 2.1; web pages in Batch 2.2 (see
[Web pages](#web-pages-batch-22)). The design is in
[`phase-2/ARCHITECTURE.md`](phase-2/ARCHITECTURE.md) §2, and the batch notes are in
[`phase-2/BATCH-2.1-NOTES.md`](phase-2/BATCH-2.1-NOTES.md) and
[`phase-2/BATCH-2.2-NOTES.md`](phase-2/BATCH-2.2-NOTES.md).

## Model

| Table                    | Rows                    | Notes                                                                                                                                                                                                                     |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations`          | **Exactly one**, seeded | Institute of Knowledge Foundation (IOK). `legal_name` (protected), `display_name`, `short_name`, `timezone` = `America/Toronto` (protected). A `singleton` column with CHECK + unique index makes a second row impossible |
| `legal_employers`        | **One**, seeded         | Institute of Knowledge Foundation, the sole legal employer. `legal_name` (protected, unique case-insensitively), `operating_name` (ordinary), `status` (protected). Paid engagements reference it from Batch 2.4          |
| `programs`               | None seeded             | First-class operational units: name, optional code and description, informational operational dates, status                                                                                                               |
| `positions`              | None seeded             | Title, optional code, optional free-text category (decision P3), description, status                                                                                                                                      |
| `work_locations`         | None seeded             | Physical sites (spec "Location", deviation D1): name and optional address. All use the organization time zone (decision P47)                                                                                              |
| `program_work_locations` | —                       | Where a program operates: program, work location, `start_date`, inclusive `end_date` (calendar dates in America/Toronto). Informational: never affects access                                                             |

What the model deliberately leaves out:

- **No departments** (decision P35).
- **No organization ids** on business tables (decision P6).
- **No program hierarchy or associations** (decision P37).
- **No seeded programs, positions or locations.** IOK enters IOK Masjid, IOK Islamic School,
  Weekend School, Full-Time Hifdh and others through the API (the UI arrives in Batch 2.2).

Common rules:

- **Identifiers and actors:** UUIDv7 ids; actor ids (`created_by_id`, `updated_by_id`) without
  foreign keys.
- **Versioning:** a `version` column for optimistic concurrency.
- **Names and codes:** case-insensitive unique names and codes (`citext`). Codes are 1–20
  letters, digits or hyphens.
- **No deletion.** Every foreign key is `ON DELETE RESTRICT`, and triggers refuse `DELETE` and
  `TRUNCATE` on all six tables. Records are deactivated, reactivated or ended instead.

## Endpoints (`/api/v1`)

Every route needs a signed-in session, MFA where policy requires it (always, for Owners and
Admins), CSRF on changes, strict validation, and the declared permission organization-wide.
They are pinned by `route-protection.int-spec.ts`.

| Method and route                                          | Permission                                      | Notes                                                                                                                                                                  |
| --------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /organization`                                       | `organization.read`                             | `{id, legalName, displayName, shortName, timezone, version, updatedAt}`                                                                                                |
| `PATCH /organization`                                     | `organization.manage`                           | `{version, displayName?, shortName?}`. Protected fields are rejected (`400`)                                                                                           |
| `PUT /organization/identity`                              | `organization.manage_identity` (**OWNER only**) | `{version, legalName, confirmLegalName, reason (≥ 10 characters)}`                                                                                                     |
| `GET /organization/legal-employers`                       | `organization.read`                             | `{legalEmployers: [...]}`                                                                                                                                              |
| `PATCH /organization/legal-employers/:id`                 | `organization.manage`                           | `{version, operatingName \| null, reason}`. `legalName` and `status` are rejected (`400`)                                                                              |
| `PUT /organization/legal-employers/:id/identity`          | `organization.manage_identity` (**OWNER only**) | As for the organization                                                                                                                                                |
| `GET /organization/reference`                             | any of: `organization.read`                     | Minimal `{id, name, code, status}` lists for pickers. `kinds=programs,positions,workLocations,legalEmployers`; `status` defaults to ACTIVE; at most 500 per kind       |
| `GET /organization/{programs\|positions\|work-locations}` | `organization.read`                             | `q` (literal, case-insensitive), `status`, `sort` (`name`, `createdAt`), `order`, `page` (1–10,000), `pageSize` (1–100, default 25) → `{items, page, pageSize, total}` |
| `POST /organization/{kind}`                               | `organization.manage`                           | `201`. Duplicate name or code: `409`                                                                                                                                   |
| `GET /organization/{kind}/:id`                            | `organization.read`                             | Programs add `usage {openWorkLocationLinks, unrevokedProgramGrants}`; work locations add `usage {openProgramLinks}`                                                    |
| `PATCH /organization/{kind}/:id`                          | `organization.manage`                           | `{version, …}`; `null` clears an optional field. Stale: `409`. A no-op returns the record unchanged                                                                    |
| `POST /organization/{kind}/:id/deactivate`, `/reactivate` | `organization.manage`                           | `{version, reason}`. An invalid transition or a record still in use: `409` with counts                                                                                 |
| `GET /organization/programs/:id/work-locations`           | `organization.read`                             | Links, newest start first, with `phase` (UPCOMING, CURRENT or ENDED); paginated (default 50)                                                                           |
| `POST /organization/programs/:id/work-locations`          | `organization.manage`                           | `{workLocationId, startDate}`. Both must be ACTIVE; a link overlapping another of the same pair: `409`                                                                 |
| `POST /organization/program-work-locations/:linkId/end`   | `organization.manage`                           | `{version, endDate (≥ start), reason}`. A link is ended once and never reopened                                                                                        |

The four `POST` create routes (programs, positions, work locations, program–location links)
accept an optional `Idempotency-Key` header (UUID; 24-hour replay window). The behaviour is
described in [`API-CONVENTIONS.md`](API-CONVENTIONS.md#authorization).

**There is no route** to:

- create, delete or deactivate the organization or a legal employer;
- change the time zone;
- delete any record.

### Rules enforced

- **Deactivation guard.**
  - A program cannot be deactivated while it has open (current or upcoming) work-location
    links, or unrevoked PROGRAM-scoped grants.
  - A work location cannot be deactivated while it has open program links.
  - The API checks this under row locks and reports counts. Triggers refuse the same state
    changes on any path, checking links without an end date and unrevoked PROGRAM grants.
  - From Batch 2.4, a program, position or work location cannot be deactivated while any
    non-cancelled assignment that has not ended refers to it (`currentOrUpcomingAssignments`
    in the usage counts). The API reports the count; triggers refuse the same change on any
    path (`positions_deactivation_guard` is new). If the day changes between the two checks
    (Toronto midnight), the trigger's refusal is answered with `409 CONFLICT`, never `500`
    (`phase-2/BATCH-2.4-NOTES.md`).
- **Links only between active records:** checked by the API and by a trigger.
- **Effective dates** are calendar dates in America/Toronto. "Today" comes from the API clock in
  that zone (`src/common/local-date.ts`), never from the database session.

## Protected legal identity

Legal identity is kept distinct from editable display and operating names (approved safeguard,
[`phase-2/ARCHITECTURE.md` §2.5](phase-2/ARCHITECTURE.md#25-protected-organizational-identity-approved-safeguard-2026-11-04)).

| Field                                                                                                         | Who may change it                                                                                                      |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Organization legal name; legal employer legal name                                                            | OWNER only, through the identity routes: typed confirmation, reason, version check; audited with the old and new value |
| Organization time zone, singleton (`id`, `singleton`), legal employer status, creating or deleting either row | Nobody through the API. A reviewed migration only                                                                      |
| Display name, short name, operating name                                                                      | `organization.manage` (OWNER, ADMIN)                                                                                   |

There are four layers of protection.

1. **Contracts.**
   - The ordinary `PATCH` schemas are strict and do not contain the protected fields; sending
     them returns `400`.
   - The identity schema requires `confirmLegalName` to repeat the new name exactly, and a
     reason of at least 10 characters.
2. **Permission.**
   - `organization.manage_identity` is **non-delegable**. The existing database trigger allows
     non-delegable permissions only on the built-in OWNER role, so it can never be added to
     ADMIN or to a custom role, through the API or by direct SQL.
   - Changes run through `AccessMutations`, which re-checks the session, MFA and the permission
     inside the transaction.
3. **Database triggers** (`organizations_identity_guard`, `legal_employers_identity_guard`, plus
   `TRUNCATE` guards):
   - **Legal name:** an UPDATE of `legal_name` requires the transaction-local setting
     `iok.allow_legal_identity_change = on`. Only the two Owner identity handlers set it, with
     `set_config(..., true)`, immediately around their single update, after authorization.
     The setting is never derived from request input.
   - **Migration-only fields:** an UPDATE of the time zone, `id`, `singleton`, `created_at` or
     employer `status`, and any INSERT, DELETE or TRUNCATE, requires
     `iok.allow_organization_settings_change = on`. Only a reviewed migration sets it.
     The identity setting does **not** unlock these.
4. **Audit.**
   - `organization.identity_changed` and `organization.legal_employer.identity_changed` record
     the field, the previous and next legal names (organization names are not personal data),
     the reason, the actor and the correlation ID.
   - They are readable only by holders of `audit.read`.

### Scope and limits of the database guards

**What they protect against:**

- application mistakes, such as a future code path updating a protected column;
- ad-hoc SQL run by an operator without the setting;
- restores: triggers are restored with the schema, and the rehearsal script checks this.

**What they do not protect against:**

- **A database superuser or the table owner,** who can disable triggers
  (`ALTER TABLE … DISABLE TRIGGER`) or set the settings themselves. That role is outside the
  protection boundary. It is controlled operationally: the database credentials live in
  Railway variables, access is restricted to named operators, and changes are recorded in the
  provider's logs ([`SECURITY-OPERATIONS.md`](SECURITY-OPERATIONS.md)).
- **Code running in the API process.** The settings are ordinary transaction-local settings,
  so any code with a database connection could set them. The guarantee therefore rests on code
  review: only `withLegalIdentityChange()` in `organization.service.ts` sets the identity
  setting, and no code sets the migration setting.

## Audit events

| Action                                                                 | When                                      | Details                                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------ |
| `organization.updated`                                                 | Display or short name changed             | `changedFields`                                                          |
| `organization.identity_changed`                                        | Owner changed the organization legal name | `field`, `previous`, `next`; reason                                      |
| `organization.legal_employer.updated`                                  | Operating name changed                    | `changedFields`; reason                                                  |
| `organization.legal_employer.identity_changed`                         | Owner changed the employer legal name     | `field`, `previous`, `next`; reason                                      |
| `organization.program.{created,updated,deactivated,reactivated}`       | Program changes                           | Created: name and code. Updated: `changedFields`. Status changes: reason |
| `organization.position.{created,updated,deactivated,reactivated}`      | Position changes                          | As above                                                                 |
| `organization.work_location.{created,updated,deactivated,reactivated}` | Work location changes                     | Updated: field names only (no address values)                            |
| `organization.program_location.{linked,ended}`                         | Link created or ended                     | Program, location and date; reason when ended                            |
| `access.denied`                                                        | A refused request (throttled)             | Required permission and route **[Existing]**                             |

Audit writes commit atomically with each change. The audit viewer lists these actions under the
**organization** category.

## Migration

`20261105130000_idempotency_keys` adds the `idempotency_keys` table:

- **Columns:** actor, key, route scope, SHA-256 request hash, response status and body, and
  timestamps.
- **Constraints:**
  - one row per actor and key;
  - only 2xx responses;
  - a body of at most 64 KiB;
  - a window of at most 24 hours.

`20261105120000_organization_structure`:

1. **Tables and constraints.** Creates the six tables with constraints, partial and status
   indexes, and the `(scope_type, scope_id)` partial index on unrevoked grants.
2. **Seeds** the two confirmed rows (idempotent: `WHERE NOT EXISTS`).
3. **Guard triggers:** identity, no-delete, deactivation and link guards.
4. **Catalogue.** Inserts the three permissions (`ON CONFLICT DO NOTHING`).
5. **Built-in roles.** Adds them to OWNER (3) and ADMIN (2: `read`, `manage`) inside one `DO`
   block that sets `iok.allow_system_role_change` transaction-locally (the Phase 1
   protected-role convention).

What it does not change:

- no Phase 1 column, row or constraint;
- existing accounts, grants, sessions and audit events (proved by
  `organization-migration.int-spec.ts`, which upgrades a populated Phase 1 database).

It is forward-only. Fix forward with a new reviewed migration. Take a backup before deploying
([`BACKUP-RECOVERY.md`](BACKUP-RECOVERY.md)).

## Web pages (Batch 2.2)

The web app's Administration group has Organization, Programs, Positions, Work Locations and
Legal Employer, under `/organization` (details in
[`FRONTEND.md`](FRONTEND.md#organization-and-programs-phase-2-batch-22)). They call the
routes above through the same-origin `/api/v1` forwarder; no route, permission or schema was
added.

- **Who sees what.** The pages need `organization.read`. Create, edit, deactivate,
  reactivate, link and end controls need `organization.manage`. "Change legal name" (on the
  overview and the legal employer page) needs `organization.manage_identity`. The API
  enforces all of this again.
- **Ordinary edits.** Display and short name (overview), operating name with a reason (legal
  employer). The legal name and time zone are not in these forms; the time zone is shown
  read-only.
- **Identity workflow.** The new name typed twice and a reason (10–500 characters), then a
  From/To/Reason review, then `PUT …/identity` with the record version. Errors (stale
  version, validation, refusal) are shown and the old name stays until the API confirms.
- **Lifecycle.** Deactivation and reactivation ask for a reason. If the API refuses because
  the record is in use, its explanation is shown; nothing is ended or revoked automatically.
- **Links.** Shown as current, upcoming and history; added with a start date (default today in
  America/Toronto) and ended with a last day and reason. No delete, no reopen.
- **Idempotency.** Creates send an `Idempotency-Key`; a manual retry after a failure reuses
  it, so the API replays the original response.
