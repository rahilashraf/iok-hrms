# Phase 2, Batch 2.6 — Implementation Notes

Scope: the workforce frontend (authorized 2026-11-05), built on the merged Batch 2.1–2.5 APIs.
**No backend change:** no endpoint, permission, migration, table or contract shape was added.
The API is authoritative; every page guard and hidden control is a convenience only.
Information architecture: ARCHITECTURE §11. Frontend reference:
[`../FRONTEND.md`](../FRONTEND.md#workforce-phase-2-batch-26).

## Decision P10 (self-editing): still open

P10 is **not** recorded as approved in `DECISIONS.md` or `OPEN-DECISIONS.md`. This batch
implements the recommended, read-only My record and **no** self-editing or self-service
correction. P10 still needs IOK's explicit final confirmation; using the recommended behaviour
does not approve it.

## Routes and navigation

A **Workforce** section in the sidebar (between the dashboard and Administration):

| Route                    | Nav item                  | Shown with (UX only)                      | Main API calls                                                                                                  |
| ------------------------ | ------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `/workforce`             | Directory                 | `workforce.read` organization-wide        | `GET /people` (q, status, programId, positionId, workLocationId, engagementKind, hasAccount, sort, order, page) |
| `/workforce/new`         | (Add person button)       | `workforce.manage` organization-wide      | `POST /people` (Idempotency-Key; duplicate confirmation)                                                        |
| `/workforce/people/[id]` | (from the directory)      | `workforce.read` organization-wide + UUID | `GET /people/:id`, and per section the people, work and account-link routes below                               |
| `/workforce/assignments` | Engagements & Assignments | `workforce.read` organization-wide        | `GET /assignments` (programId, positionId, workLocationId, kind, phase, sort, order, page)                      |
| `/my-record`             | My Record                 | `workforce.read` at any scope             | `GET /me/person`, `GET /me/assignments`, `GET /me/person/protected-details` (on request)                        |

- The disabled "Workforce — Phase 2" placeholder is replaced by these three items.
- Non-SELF `workforce.read` means ORGANIZATION in this batch: PROGRAM and ASSIGNED_PEOPLE are
  not evaluable until Batch 2.8 and are **not** simulated in the frontend.
- Employees see only My Record; the directory pages show the "no access" page and the API
  lists nothing for them.
- No route exists for My team, supervision, documents, qualifications, program-scoped
  management, scheduling, attendance or payroll.

## Pages and components (`src/components/workforce/`)

- `directory.tsx`: server-side search, filters, sorting and paging in the URL; one row per
  Person with every current or upcoming program/position (up to 20, from the API); account
  status; table from 768 px, cards below; refresh, clear filters, empty and error states.
- `add-person.tsx`: identity form with an explicit age-category choice (no default; Unknown
  explained as protected like a minor); `409 POSSIBLE_DUPLICATE` step; safe success when the
  new Person is hidden from the creator.
- `person-profile.tsx`: header (name, status, primary work email, lifecycle), Identity (names,
  age category only for `read_minors` holders, work contacts), then the sections below.
- `engagements-section.tsx` + `work-dialogs.tsx`: Relationships (engagements with their
  assignments) and Program assignments (grouped by program, cross-referencing the engagement);
  add, correct, end and cancel engagements; add, correct/transfer, end and cancel assignments.
- `protected-section.tsx`: protected personal details, collapsed until requested.
- `account-link-section.tsx`: linked account, suggestions, link and unlink.
- `history-section.tsx`: record history, loaded on request.
- `assignments-directory.tsx`, `my-record.tsx`, `reference.ts` (organization pickers),
  `ui.tsx` (phase badges, the date note, the one-form dialog, the mutation runner).
- Shared changes: `ApiError.duplicate` carries the `POSSIBLE_DUPLICATE` extension members;
  `Dialog` returns focus to its opener also when it is unmounted while open; workforce labels;
  calendar-date helpers (`lib/workforce.ts`).

## Workflows

- **Duplicate confirmation (Persons).** Only the candidates the API returned are shown (name,
  status, matched rule names; never matched values) with an "Open record" link. A hidden
  candidate is reported only as "a possible match exists that you cannot see", with no
  confirm action (no token is issued). Confirming resubmits with the API's single-use
  `duplicateConfirmationToken` and a required reason. The form keeps every value; any edit
  discards the earlier answer.
- **Concurrent engagements and duplicate assignments.** On `409 POSSIBLE_DUPLICATE` the dialog
  shows the overlapping records and requires a fresh `concurrentJustification` /
  `duplicateJustification` before resubmitting (the Batch 2.4 re-confirmation rule applies to
  corrections too). Different-kind overlaps never warn.
- **Paid engagements** rely on the API's default legal employer (no picker); volunteer
  engagements send neither employer nor category.
- **End versus cancel.** Separate dialogs and wording: ending records finished work (last day,
  P18 category, reason; the engagement end reports the assignments it ended); cancelling is for
  records entered in error. The API's refusals (an assignment starting after the end date, a
  cancellation after an assignment started) are shown with their explanation; nothing is
  cancelled silently.
- **Transfers** are corrections that change the program; the dialog says so, and the API
  requires authority over both programs.
- **Stale versions.** Every change sends the current `version`; a `409 CONFLICT` keeps the
  dialog values and offers "Load the latest record". Nothing is retried or reapplied.
- **Idempotency.** Person, engagement and assignment creates send an `Idempotency-Key` reused
  only for a retry of the same payload.
- **Protected details.** Never prefetched. "Show protected details" calls the audited
  endpoint; values live only in component memory. Hiding clears them and cancels any request in
  flight (`use-protected-reveal.ts`: the request is aborted and its generation invalidated, so a
  late response or error is discarded and can never re-display hidden data). The same applies
  when another Person is opened (keyed remount) and when the page is left or the session ends
  (unmount). The Hide control is offered while a request is in flight. Show and refresh are
  separate: only the explicit "Show" reveals; the background re-read after a successful save
  runs only while the user's last choice is "shown", so a save that completes after Hide never
  fetches or reopens the details (and Show clears a stale save notice). Not in titles, URLs,
  storage or logs. Editing (date of birth and verification, personal and emergency contacts)
  appears only with organization-wide `workforce.manage` + `workforce.read_protected`. My record
  uses the same mechanism for its own details.
- **Account links.** Suggestions are labelled as suggestions, not proof of identity. The
  administrator selects an account (from suggestions or a search of the user directory),
  gives a reason and confirms; the account's current version is read just before linking.
  Unlinking explains that the account is not deactivated, loses My record at once, and may
  lose identity-dependent access; the revoked-grant count is reported.
- **Lifecycle.** Deactivation and reactivation take a reason and the version; a
  `linked_account_active` warning is shown as such; nothing is unlinked or deactivated
  automatically.
- **History** is fetched on request in pages of 20 ("Show older changes"); tier-2 revisions are
  shown only as having happened, never with their values.
- **Dates (D5).** `YYYY-MM-DD` strings throughout, formatted without time-zone conversion;
  defaults use today in America/Toronto; every date form shows "Dates use the America/Toronto
  calendar. End dates are inclusive." Phases come from the API.

## Authorization in the UI

| Control                                            | Shown with                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| Add person, edit names, contacts, lifecycle        | `workforce.manage` organization-wide                                   |
| Engagement add / correct / end / cancel            | `workforce.manage` organization-wide (Person active)                   |
| Assignment add / correct / transfer / end / cancel | `assignments.manage` organization-wide                                 |
| Age category badge and change                      | `workforce.read_minors` (+ `workforce.manage` to change)               |
| Protected section / its edit controls              | `workforce.read_protected` / + `workforce.manage`, organization-wide   |
| Linked account details                             | `users.read` organization-wide (others see only whether one is linked) |
| Link / unlink                                      | `workforce.manage` + `users.manage` + `users.read`, organization-wide  |
| Program, position and location filters/pickers     | `organization.read` (the reference endpoint)                           |

No role names are checked; only effective permissions.

## Tests and evidence

- **Unit:** `src/lib/workforce.spec.ts` (calendar dates across DST and leap days, query strings,
  field errors).
- **Browser** (`e2e/workforce.e2e.ts`, real API and database, 18 tests): navigation and the
  Employee/Payroll boundaries; Add person (validation, no default age, email error, one
  record); duplicate confirmation (visible candidate, token + reason, hidden match blocks
  confirmation); A1–A3 + A20; A4–A6; A7 (minus supervision, Batch 2.7); end, cancel and
  transfer with API refusals; stale edit; protected reveal (audited), concealment, no storage
  or URL leak, Admin refused; hiding during an in-flight reveal or post-edit re-read, and
  opening another Person mid-request, never re-display data (also for My record); a save
  completing after Hide (delayed mutation response) neither re-reads nor reopens; A12; A8 (link via suggestion, My record, SELF limited to
  `/me/*`, unlink); deactivation warning and reactivation; assignment list filters and 503
  retry; axe on every page and the main dialogs at 1440, 820, 390 and 320 px with no horizontal
  overflow; keyboard dialog focus.
- **Screenshots:** `docs/screenshots/phase-2/batch-2.6/` (`e2e/workforce.screenshots.capture.ts`),
  fabricated data only.

## Known limitations

- The directory cannot filter by assignment kind (`GET /people` has no such filter) and its
  summaries show program and position only; the kind is shown on the profile and in the
  assignment list.
- Program, position and location filters and pickers need `organization.read`; Payroll Staff
  (who lack it) filter by search, status, engagement kind and account only.
- Cancelled engagements and assignments are not listed on the profile (the profile contract
  returns non-cancelled records); their history remains in History.
- Work contacts: add, make primary and archive (no in-place value edit). Emergency contacts:
  add and archive (no in-place edit).
- Linking and unlinking need `users.read` (to find the account and its version).
- The mobile directory shows all filters stacked (no collapsible filter panel).
- Supervisors, documents, qualifications, program scopes and self-editing are later batches.
