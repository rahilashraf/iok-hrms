# Phase 2, Batch 2.9 — Supervision and Scoped-Access Frontend

Scope: the user interface for the Batch 2.7 supervision and oversight API and the Batch 2.8
scoped-authorization API (authorized 2026-11-07), on `main` at `e83324c` (the Batch 2.8 merge).
**No backend, contract or database change.** No Batch 2.10 work.

Screenshots: `docs/screenshots/phase-2/batch-2.9/`. Verification:
[`BATCH-2.9-LOCAL-VERIFICATION.md`](BATCH-2.9-LOCAL-VERIFICATION.md).

## Principles

- **The API decides.** Every list is exactly what the API returns for the caller, already
  filtered in SQL for the caller's grants (PROGRAM, ASSIGNED_PEOPLE), age protection
  (`workforce.read_minors`), transfer history (R1, L2) and supervisor visibility (R7). The
  browser never loads a wider list to filter it, never re-derives a relationship and never
  shows a Person the API did not name. Controls are conveniences; the API authorizes every
  request and the UI shows its explanation for `403`, `404`, `409` and validation errors.
- **Relationships are not access.** The Supervisors card, the oversight card and My Team say so
  explicitly. Oversight shows whether a designated person's account independently holds a
  PROGRAM grant only when the API provides `hasProgramGrant` (`grants.read` holders).
- **No hidden identities.** The person picker searches `GET /people` (scoped); hidden and
  missing records look the same ("not available"); profile titles never contain a name;
  per-Person sections are keyed by Person so nothing carries over between records.
- **Existing patterns.** Shared `Dialog`, `FormDialog`, `useAction`, `useApiQuery` (reload
  after every change), `IdempotentOperation` for creates, `ErrorWithReload` for stale versions;
  no new UI library.

## What was built

### A. Supervisors on profiles (`components/workforce/supervision-section.tsx`)

- General supervisors, assignment supervisors grouped by assignment ("Program · Position") and,
  where present, the people this person supervises; PRIMARY/SECONDARY badges, phase badges
  (current, upcoming, ended, cancelled) and inclusive date periods; names link to profiles.
- "Show cancelled relationships" for organisation-wide readers only (as the API allows).
- **Add general supervisor** (organisation-wide `assignments.manage`, reason required) and **Add
  assignment supervisor** (program-scoped `assignments.manage` suffices; choose one of the
  person's visible current or upcoming assignments; dates checked against it; reason optional).
  Creates carry an Idempotency-Key.
- **End** (inclusive last day, can only bring the end forward, reason) and **Cancel** (entered in
  error, reason), with "Load the latest record" on a stale version.
- P33 (eligibility), P41 (cycles, same-program mutual supervision, one PRIMARY at a time),
  self-supervision and own-relationship refusals are shown as the API words them; the
  `cross_program_mutual_supervision` warning is shown after a successful create.

### B. Program oversight (`components/organization/oversight-section.tsx`)

- Coordinators and program supervisors, phases and dates; current and upcoming by default, with
  "Show ended (and cancelled) designations".
- **Designate a person**, **End** and **Cancel** for organisation-wide `assignments.manage`
  (P45). A prominent note: designations never give access.

### C. Scoped grants (`components/admin/user-dialogs.tsx`, `user-detail.tsx`)

- The grant dialog offers the role's grantable scopes: Whole organisation, Own records only,
  **A program** (active-program picker from `GET /organization/programs?status=ACTIVE`), and
  **People they supervise** — enabled only when the account's linked Person is visible to the
  administrator (`GET /users/:id` `person`); the API derives the anchor and no Person ID is ever
  chosen or sent. DEPARTMENT is never offered.
- A **review step** (role, scope, end date, person) before the grant is made; unit-scope grants
  note that two-step verification is required.
- Grant lists, revocation dialogs and history show the API's `scopeLabel` ("Program: School",
  "People they supervise"). Expiry and revocation work as before; delegation, account control
  and MFA are enforced by the API.

### D. Role editor (`components/admin/role-editor.tsx`, `lib/access-logic.ts`)

- All grantable scopes are shown with explanations; a role's existing PROGRAM and
  ASSIGNED_PEOPLE scopes are loaded and preserved.
- **Fix for the Batch 2.8 limitation:** an edit sends only the fields that changed
  (`roleChanges`), so changing the name, description or permissions never re-sends a reduced
  scope list. A scope the editor cannot send (an inert DEPARTMENT) is kept unless the scopes are
  changed, and the confirmation then says it will be removed.
- A permission unusable at every chosen scope is marked unavailable (as the API refuses it); a
  usable permission notes the chosen scopes where it has no effect.
- **Confirmation** before saving any permission or scope change, listing additions and removals,
  because it applies at once to everyone holding the role.

### E. My Team (`/team`, `components/workforce/my-team.tsx`, `lib/team.ts`)

- For holders of `workforce.read` at PROGRAM or ASSIGNED_PEOPLE. Organisation-wide readers
  (e.g. Payroll Staff) use the directory.
- "What your access covers": the caller's program and supervisor grants with the API's labels,
  and what each covers.
- Search (name or work email), "Everyone my access covers" / "People I supervise"
  (`supervisedByMe`), a program filter for multi-program managers, server pagination, loading,
  error-with-retry and empty states.
- Each person links to the profile and lists their current and upcoming work **as narrowed by
  the API** (Batch 2.8 F2): a worker's assignments in other programs never appear.

### Also

- Profiles open for any non-SELF `workforce.read` (program and supervisor readers); their back
  link and breadcrumb lead to My Team for readers without organisation-wide access.
- Protected details can be revealed with `workforce.read_protected` at a unit scope (the API
  checks coverage and audits every reveal); edits stay organisation-wide.
- My Record names the worker's own current supervisors (already returned by `/me/assignments`
  since Batch 2.7; age-protected supervisors are not named). Self-service is otherwise unchanged.

## Authorization table (UI conveniences; the API decides)

| Control                                    | Shown when                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| My Team                                    | `workforce.read` at PROGRAM or ASSIGNED_PEOPLE                                |
| Profile page                               | `workforce.read` at ORGANIZATION, PROGRAM or ASSIGNED_PEOPLE                  |
| Add general supervisor; end/cancel general | `assignments.manage` organisation-wide; Person ACTIVE                         |
| Add assignment supervisor; end/cancel      | `assignments.manage` at a non-SELF scope; visible current/upcoming assignment |
| Show cancelled supervision                 | `workforce.read` organisation-wide                                            |
| Designate / end / cancel oversight         | `assignments.manage` organisation-wide                                        |
| Show cancelled oversight                   | `organization.read` or `workforce.read` organisation-wide                     |
| Reveal protected details                   | `workforce.read_protected` at a non-SELF scope                                |
| Assign / revoke a role                     | unchanged (`roles.assign`; delegation and account control by the API)         |
| Edit a role                                | unchanged (`roles.manage`)                                                    |

## Backend gaps (documented, not changed)

No required capability was missing. Observations for later batches, none blocking:

- The grant dialog cannot tell an unlinked account from one linked to a Person the
  administrator cannot see (`person: null` in both cases, by design); "People they supervise"
  is then disabled with an explanation. An inactive linked Person is refused by the API (`409`).
- Program managers without `organization.read` cannot open program pages, so they see program
  oversight only if they also hold that permission.

## Known limitations

- Program managers cannot create, correct, transfer, end or cancel assignments in the UI
  (the API allows it at PROGRAM scope since Batch 2.8; the Batch 2.6 work dialogs remain
  organisation-wide). Not requested for this batch.
- The engagement "Relationships" card does not yet show each assignment's
  `primarySupervisor`; the Supervisors card lists them.
- The person picker shows up to 8 matches; refine the search for more.
- Some generic API codes reveal that a hidden relationship exists without naming anyone (the
  PRIMARY-overlap `409`, the cross-program warning); documented in the Batch 2.8 security review.
- English only; screenshots use synthetic names and programs.

## Tests

- Unit (`src/lib/access-ui.spec.ts`, 16): unit-scope permission helpers and navigation,
  breadcrumbs, grantable roles and scopes, ASSIGNED_PEOPLE availability, scope text, role-change
  computation (no scope loss, DEPARTMENT handling, consequential changes), permission
  availability, supervision ordering, grouping and action rules, My Team coverage and views.
- Browser (`e2e/scoped-ui.e2e.ts`, 18, real API and disposable database): A9 (School and Weekend
  managers, cross-program isolation, R7), A10 (ASSIGNED_PEOPLE supervisor), A11 (cancelled work
  leaves the team), supervision create / PRIMARY conflict / end / cancel, program-manager
  assignment supervision with a scoped picker, protected minors, oversight without and with a
  program grant, PROGRAM and ASSIGNED_PEOPLE grants (disabled when unlinked), revoked and expired
  grants, role-editor scope preservation and confirmation, Employee and Payroll Staff refusals,
  empty state, phone layout, keyboard and axe on every new page and dialog.
- Existing tests changed only where they pinned behaviour this batch was asked to change:
  `admin.e2e.ts` (the grant review step; the role-change confirmation).
