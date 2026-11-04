# Phase 2, Batch 2.1 — Implementation Notes

Scope: the organization and program structure backend only (authorized 2026-11-04). The module
reference is [`../ORGANIZATION.md`](../ORGANIZATION.md).

## What was built

- **Prisma models and migration** (`20261105120000_organization_structure`):
  - `Organization` (singleton), `LegalEmployer`, `Program`, `Position`, `WorkLocation`,
    `ProgramWorkLocation`;
  - two seed rows (Institute of Knowledge Foundation as organization and legal employer);
  - guard triggers.
- **Permissions:**
  - `organization.read` and `organization.manage` (OWNER, ADMIN);
  - `organization.manage_identity` (non-delegable; OWNER only).
- **API:** the `organization` module, with 28 routes (see `ORGANIZATION.md`).
- **Idempotent creates:** an optional `Idempotency-Key` header (UUID) on the four create
  routes, through a reusable `IdempotencyService` and the `idempotency_keys` table; the web
  forwarder relays the header.
- **Access-control facilities:**
  - `@RequireAnyPermission` (an OR requirement for reference data);
  - a **shared** mode of the access-control advisory lock (`lockAccessControl(tx, 'shared')`,
    `AccessMutations.run(…, { lock: 'shared' })`) for organization and workforce changes.
- **Audit:** 19 new actions and an `organization` category in `@iok/contracts`.
- **Backup rehearsal:** fingerprints the new tables and checks identity protection after
  restore.

## Decisions applied

| Decision                                      | How it is applied                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------- |
| P34                                           | This is batch 2.1 of the approved roadmap                                        |
| P35                                           | No department table, API or column                                               |
| P5 / D1                                       | `WorkLocation`                                                                   |
| P6 / D2                                       | No organization ids; the singleton is enforced by the database                   |
| P36                                           | One seeded legal employer; no create or deactivate route                         |
| P38                                           | Informational program operational dates; program–location links                  |
| P47                                           | No per-location time zone                                                        |
| P3                                            | Free-text position category                                                      |
| P12a                                          | ADMIN gains `organization.read` and `organization.manage`                        |
| Protected legal identity (P12a/P36 safeguard) | Owner-only non-delegable permission, typed confirmation, reason, audit, triggers |

## Discrepancies found, and the smallest safe corrections (for review)

1. **The reference endpoint's permission list contains permissions that are not active yet.**
   - **The conflict:** `API-CONTRACTS.md` §2.2 opens `GET /organization/reference` to any of
     `organization.read`, `workforce.read`, `assignments.manage` and `documents.manage`. Two of
     these are RESERVED (`workforce.read`, `assignments.manage`) and one does not exist yet
     (`documents.manage`). Listing them now would let EMPLOYEE and PAYROLL_STAFF, who hold the
     reserved `workforce.read`, open a route through a reserved permission. That contradicts
     the Phase 1 guarantee pinned by the route-protection test ("a reserved permission can
     never open a route").
   - **Correction:** Batch 2.1 lists `organization.read` only. Each later batch adds its
     permission when it activates it (2.3 `workforce.read`, 2.4 `assignments.manage`,
     2.10 `documents.manage`).
   - **Impact:** no change to approved policy.
2. **The deactivation guard, before the assignment tables exist.**
   - **The design:** a program, position or location cannot be deactivated while current or
     upcoming assignments reference it (from 2.4), or, for programs, while unrevoked PROGRAM
     grants do (from 2.8).
   - **What Batch 2.1 does:**
     - it already enforces the **PROGRAM-grant** part, because `user_role_grants` exists. It is
       tested with fixture grants, since the API refuses PROGRAM grants until 2.8;
     - it adds the analogous rule for **open program–location links**, so an active program
       never "operates at" an inactive site;
     - the assignment part arrives with the assignment tables in 2.4.
   - **For review:** the link rule is an implementation choice. The alternative is to end
     links automatically on deactivation; it was not chosen, because it would silently change
     history.
3. **Response field names.**
   - `GET /organization` returns `legalName` + `displayName` (the approved §2.5 split), not the
     single `name` that `API-CONTRACTS.md` §2.1 still shows.
   - List responses use `{items, page, pageSize, total}` for all three kinds.
   - Program detail adds `usage.openWorkLocationLinks`. No assignment or oversight counts exist
     yet; positions have no `usage` until assignments exist.
4. **Reasons.**
   - Ordinary reasons are 1–500 characters, matching the existing Phase 1 contracts, not the
     1–1,000 range in `API-CONTRACTS.md` §1.
   - Identity-change reasons need at least 10 characters (a "meaningful reason").
5. **`Idempotency-Key` (implemented in Batch 2.1 after review).**
   - An earlier revision deferred it to Batch 2.3. Review asked for it here, so it is now
     implemented on all four create routes, as a reusable mechanism that the workforce
     batches will use (see `API-CONVENTIONS.md`).
   - Migration: `20261105130000_idempotency_keys`.
6. **Not in Batch 2.1:** the `409 POSSIBLE_DUPLICATE` code, which arrives with the
   duplicate-person rules in Batch 2.3.

## Known limitations

- **Audit viewer labels:** there is no frontend change in this batch. The existing audit viewer
  shows the new actions and the `organization` category by their raw names until Batch 2.2 adds
  labels.
- **Reference lists** are capped at 500 per kind. IOK has a handful of each; pagination can be
  added if that ever changes.
- **The database guards** do not bind a superuser or table owner (`ORGANIZATION.md`).
- **Not deployed.** The migration has been applied only to disposable local test databases.
