# Phase 2, Batch 2.2 — Implementation Notes

Scope: the organization and program **frontend** only (authorized 2026-11-04), built on the
Batch 2.1 API without changing it. References: [`../FRONTEND.md`](../FRONTEND.md) (routes,
components, behaviour, tests, screenshots) and [`../ORGANIZATION.md`](../ORGANIZATION.md).

## What was built

- **Pages** under `apps/web/src/app/(app)/organization/`: overview, programs, program detail,
  positions, work locations, legal employer. Each has a server-side page guard on
  `organization.read` (usability only) and a no-access page otherwise.
- **Navigation.** Five Administration items (permission-aware; exact matching for
  "Organization") and breadcrumbs. No Departments item, no Person pages.
- **Components** in `apps/web/src/components/organization/`: a shared management list, a
  shared record form dialog, a shared admin view for positions and work locations, the
  program list and detail (with location links), the overview, the legal employer page and
  the Owner-only legal identity dialog. Phase 1 components are reused; no UI dependency was
  added.
- **API client.** `PUT`; an `idempotencyKey` option (header on mutations only); a `replayed`
  flag from `Idempotency-Replayed`. `lib/idempotency.ts` keeps one key per logical create.
  Mutations are still never retried automatically.
- **Labels.** Record status, link phase, the Organization audit area and the 18 organization
  audit actions.

## Decisions and assumptions

| Topic                        | What was done                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stale-version detection      | On `409` the client re-reads the record and compares `version`; it never parses message text (the API uses `CONFLICT` for several cases)                    |
| Counts on the overview       | From the list endpoints' `total` (`pageSize=1`); the organization endpoint has no counts and none was added                                                 |
| Position and location detail | Not built (not requested); edits happen in place on the list                                                                                                |
| Identity confirmation field  | Paste is allowed (blocking paste harms accessibility); the API still requires an exact match                                                                |
| Successor location links     | A location whose link has an end date can be linked again from a later date; open-ended links are excluded from the picker; overlaps are refused by the API |
| Program links per page       | Up to 100 links per program are loaded (IOK has a handful)                                                                                                  |
| Read-only organization users | Tested with a custom role holding only `organization.read`; such a grant makes the account privileged, so it enrols MFA (Phase 1 rule)                      |

No business rule, permission, migration or API contract was changed.

## Verification

See the pull request for the commands and results: format, lint, typecheck, unit tests (web,
API, contracts), API integration tests, Prisma validation, both builds, the full Playwright
suite (including `organization.e2e.ts` with axe at desktop, tablet and mobile and 320 px
reflow), dependency audit, gitleaks and the backup rehearsal.

## Not in this batch

Batch 2.3 and later (people, engagements, assignments), deployment, and any production data.
