# Phase 3, Batch 3.6 — Scheduling Calendar, Templates, Timetables and Publication UI

**Status:** this reconciliation was written **before coding**. Choices that the approved documents do not settle are listed as P36-n for owner confirmation.

**Authorization and baseline:**

- authorized by the owner on 2026-11-16;
- baseline `main` at `13c7d8942d8935b7f85751fd434acbd07a201111` (Batch 3.5, rahilashraf/iok-hrms#33, merged);
- branch `feature/phase-3-batch-3.6-scheduling-ui`.

**In scope:** frontend only. Scheduling navigation; the calendar (week, day, month, agenda); the duty drawer with revision history and a published-versus-working comparison; one-off duty create, edit, cancel and discard; schedule templates (list, create with server preview, edit, activate, extend, end, cancel, generated duties); the Salah timetable grid (fill tools, paste, diff preview, save); the Publication Centre (preview, acknowledgements, publish, history, awaiting-other-publisher queue); the person profile Schedule section.

**Not in scope:** any backend, migration or contract change; the coverage board, overlap management, My schedule and the notification bell (Batch 3.7); attendance, payroll, QuickBooks; deployment.

## 1. Sources

`ROADMAP.md` (3.6 row and the Revision 2/3 additions), `ARCHITECTURE.md` §2, §4, §5, §11, `ARCHITECTURE-REFINEMENTS.md` R1, R7, `ARCHITECTURE-CLARIFICATIONS.md` R13, `API-CONTRACTS.md` §1–§3, §10.3, `OPEN-DECISIONS.md` (3.1B-D1, P34A-2, P34B-6, P35-x), and the contracts in `packages/contracts/src/schedules.ts` and `coverage.ts`. **Only routes that exist in `route-protection.int-spec.ts` are used.**

## 2. API inventory (existing routes used)

| UI                 | Routes                                                                                                                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Calendar           | `GET /schedules/occurrences` (from, to ≤ 93 days, programId, personId, assignmentId, templateId, status, pending, cursor, limit ≤ 500); `GET /schedules/overlaps` (badges; `view=WORKING` for managers, `PUBLISHED` otherwise); `GET /schedules/coverage` (coverage badge, published state only, only when a program is selected) |
| Names              | `GET /assignments?programId&phase` and `GET /assignments/:id` (person display name, program, position, location; `workforce.read`, scope-filtered and age-protected by the API); `GET /organization/reference` for filter options (`organization.read`), else the caller's own program grants (`scopeLabel` from `/access/me`)    |
| Duty drawer        | `GET /schedules/occurrences/:id`, `GET /schedules/occurrences/:id/revisions`                                                                                                                                                                                                                                                      |
| Duty actions       | `POST /schedules/occurrences`, `PATCH /schedules/occurrences/:id`, `POST …/:id/cancel`, `POST …/:id/discard-change`                                                                                                                                                                                                               |
| Templates          | `GET/POST /schedules/templates`, `GET/PATCH /schedules/templates/:id`, `POST …/activate`, `…/extend`, `…/end`, `…/cancel`; generated duties via `GET /schedules/occurrences?templateId`                                                                                                                                           |
| Timetable          | `GET/PUT /schedules/series/timetable`                                                                                                                                                                                                                                                                                             |
| Publication Centre | `GET /schedules/publications/preview`, `POST /schedules/publications` (Idempotency-Key), `GET /schedules/publications?programId`, `GET /schedules/publications/awaiting-other-publisher`                                                                                                                                          |
| Person profile     | `GET /schedules/occurrences?personId&from&to` (next 14 days)                                                                                                                                                                                                                                                                      |

## 3. Gaps found (no backend change made; owner decision requested where noted)

| ID  | Gap                                                                                                                                                                                                   | What the UI does                                                                                                                                                                                                                                                                                                                                                                                                              | Smallest backend change, if wanted                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | **No dry-run template preview.** The server returns its 8-week preview only from `POST /schedules/templates`, which creates a `DRAFT` template. A draft template generates no duties until activated. | Creation is a two-step flow: create the draft, show the server's preview (dates, times, DST flags, problems), then **Activate** or **Cancel draft**. No recurrence is computed in the browser. Editing an `ACTIVE` template has no preview: the response's counts (changed, created, cancelled, conflicts, skipped) are shown, and every change is a draft revision reviewed in the Publication Centre before anyone sees it. | `POST /schedules/templates/preview` with the create body (and `PATCH`'s fields plus the template id), returning `templatePreviewItemSchema[]`; no writes. **Owner decision.** |
| G2  | **The duty list has no position or work-location filter.**                                                                                                                                            | Those two filters are not offered (a client-side filter over one paginated page would be misleading).                                                                                                                                                                                                                                                                                                                         | Optional `positionId` and `workLocationId` query parameters on `GET /schedules/occurrences`. **Owner decision.**                                                              |
| G3  | **Duties carry ids only, no names.**                                                                                                                                                                  | Names come from `GET /assignments` (scope-filtered by the API). A reader without `workforce.read` sees "Name not available" and the duty's times; nothing is guessed.                                                                                                                                                                                                                                                         | None required.                                                                                                                                                                |
| G4  | **3.1B-D1: `GET /schedules/slots` and `PATCH /schedules/slots/:id` are deferred.**                                                                                                                    | **Not a blocker.** The timetable `GET` returns slots with holders, status and pending state; `PUT` edits any number of slots (including one) idempotently with the authoritative diff. The single-slot workflow is a one-cell save.                                                                                                                                                                                           | Keep deferred (recommendation). Recorded for 3.8 acceptance.                                                                                                                  |
| G5  | **Duty groups (S33) are not implemented** (`dutyGroupId` is always null).                                                                                                                             | Nothing about groups is displayed; no group data is invented.                                                                                                                                                                                                                                                                                                                                                                 | A separate backend decision.                                                                                                                                                  |
| G6  | **Coverage is listed per program only** (`GET /schedules/coverage` needs `programId`).                                                                                                                | The coverage badge appears only when a program filter is set, from the **published** coverage state; no reason, note, pay or substitute name is shown in the calendar.                                                                                                                                                                                                                                                        | None required for 3.6 (the board is Batch 3.7).                                                                                                                               |
| G7  | **A publication was not tied to the reviewed preview** (security review M1).                                                                                                                          | **Closed (owner decision 2026-11-16; implemented in this batch, see §9).** The backend now binds every manual publication to a preview token, checked under the publication locks. The interim client-side re-read was removed.                                                                                                                                                                                               | —                                                                                                                                                                             |

## 4. Design choices (owner confirmation requested)

| ID     | Choice                                                                                                                                                                                                                                                                                                                              | Why                                                                               |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| P36-1  | Routes `/scheduling/calendar`, `/scheduling/templates`, `/scheduling/timetables`, `/scheduling/publication`; a "Scheduling" navigation section. Calendar: `schedules.read` at a unit scope; Templates and Timetables: `schedules.manage` (Timetables also read-only with `schedules.read`); Publication Centre: `schedules.publish` | ARCHITECTURE §11.1; SELF-only readers belong to My schedule (3.7)                 |
| P36-2  | Calendar state (view, date, filters) lives in the URL query, so views, reloads and back/forward keep it; ids only, never names                                                                                                                                                                                                      | "Preserve filters and date context"; no private value in URLs                     |
| P36-3  | Bounded loading: one view's range (day 1, week 7, month 42, agenda 14 days), pages of 500 up to 2,000 duties, then "narrow the filters"; overlap and coverage badges load for the same range                                                                                                                                        | No unbounded 93-day organization fetch                                            |
| P36-4  | No calendar library: a small CSS-grid week/day view, a month grid and an agenda list built from the existing components                                                                                                                                                                                                             | No new dependency; accessible, testable markup                                    |
| P36-5  | The drawer shows the working copy to managers and the published copy to readers (the API decides which); the comparison uses the revision equal to `publishedRevision` from the revisions endpoint                                                                                                                                  | Uses existing endpoints only                                                      |
| P36-6  | Errors are shown from the problem's `code` and extensions (`publicationProblems`, `publicationWarnings`, `undeliverable`, `eligibilityFindings`, `scheduleOverlaps`, field errors); a `409 CONFLICT` offers "Load the latest" and never retries                                                                                     | "Never silently retry a conflicting write"                                        |
| P36-7  | Publication: blocking problems are listed with **no** acknowledge control; each warning has its own checkbox; publishing sends only the checked codes; eligibility warnings require the reason field; a new Idempotency-Key per confirmed attempt, reused only for a network retry of the same payload                              | Acknowledgement never bypasses a block (P35-11, P34A-16)                          |
| P36-8  | The timetable grid edits holders and times per cell; fill tools (same time over a range, shift by ±N minutes, copy previous period, paste) produce explicit cells in the browser; the diff preview compares against the loaded server state; the server's returned diff is shown after saving                                       | R7.2 / R13.5: the server receives only explicit cells and remains authoritative   |
| P36-9  | Reassignment versus coverage: changing a cell's holder is a reassignment (R13.3); the grid says so and points to coverage (Batch 3.7) for unavailability                                                                                                                                                                            | R13.3 "the UI asks which applies"; coverage UI is 3.7                             |
| P36-10 | Person profile Schedule: the next 14 days of duties the caller may see, published state badges, and a link to the calendar filtered to the Person; shown only with `schedules.read` at a unit scope                                                                                                                                 | ARCHITECTURE §11.2 item 8                                                         |
| P36-11 | `ApiError` gains a `problem` field carrying the parsed problem extensions                                                                                                                                                                                                                                                           | The scheduling UI needs the extensions; the existing duplicate field is unchanged |

## 5. What was built

| Area                    | Files (`apps/web/src`)                                                                                                  | Notes                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Navigation              | `lib/navigation.ts`, `components/shell/sidebar-nav.tsx`                                                                 | A "Scheduling" section: Calendar and Timetables (`schedules.read` at a unit scope), Schedule Templates (`schedules.manage`), Publication Centre (`schedules.publish`); the Phase 1 "Scheduling (Phase 3)" placeholder is removed; breadcrumbs                                                         |
| Calendar                | `components/scheduling/calendar-page.tsx`, `calendar-views.tsx`, `use-calendar-data.ts`, `use-assignment-names.ts`      | Week (default), day, month, agenda (default below 768 px); date picker; program, status, person and pending filters; assignment and template filters from links; legend; overlap and published-coverage badges; bounded paging                                                                        |
| Duty drawer and dialogs | `duty-drawer.tsx`, `duty-dialogs.tsx`, `components/ui/dialog.tsx` (drawer variant)                                      | Authorized details, published-versus-working comparison, revision history, DST notes; create (with eligibility acknowledgement), edit, cancel (category), discard pending change; started-duty exceptions only for organization-wide managers                                                         |
| Templates               | `templates-page.tsx`, `template-dialogs.tsx`                                                                            | List and filters; create as draft with the server's 8-week preview, then activate, keep or cancel; edit (with "apply from" for active templates); activate, extend (limit stated), end, cancel; history; link to generated duties                                                                     |
| Timetables              | `timetable-page.tsx`                                                                                                    | Program, range ≤ 93 days and series columns; grid of slots with holders, status and unsaved markers; cell editor (times, single or joint, holders, mark cancelled, reassignment explained); same time, shift, copy previous period, paste; review diff with overlap warnings; one `PUT` with a reason |
| Publication Centre      | `publication-centre.tsx`                                                                                                | Program and range; added, changed and cancelled lists with published values on request; blocks (no acknowledgement) and warnings (one acknowledgement each, reason for eligibility); undeliverable recipients; self-involvement option; re-check before publishing; result; history; awaiting queue   |
| Person profile          | `schedule-section.tsx`, `components/workforce/person-profile.tsx`                                                       | Next 14 days and "Open in calendar"                                                                                                                                                                                                                                                                   |
| Shared                  | `lib/scheduling.ts`, `lib/api-client.ts` (`ApiError.problem`), `components/workforce/ui.tsx` (`FormDialog.cancelLabel`) | Date ranges, display states, labels, paste parsing, timetable diff (display only)                                                                                                                                                                                                                     |

No backend, migration or contract change. No new dependency.

## 6. Tests (scenario map)

`apps/web/e2e/scheduling.e2e.ts`: 13 browser tests against the real API on a disposable database; `apps/web/src/lib/scheduling.spec.ts`: 15 unit tests.

| Brief scenario                                             | Test                                                                                                                                                |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–3 (calendar, views, mobile)                              | "1–3: the calendar opens in week view…" (views, URL state after reload, 320 px agenda without horizontal scroll, axe)                               |
| 4, 27 (program scope, minors)                              | "4, 27: a program manager sees only their program…" (Owner control)                                                                                 |
| 5–6 (create, stays draft)                                  | "5–6: a manager creates a one-off duty…" (validation, draft badge, reader cannot see it, axe)                                                       |
| 7–9, 24 (edit, compare, history, publish updates calendar) | "7–9, 24: editing a published duty…"                                                                                                                |
| 10–11, 13–14 (templates)                                   | "10–11, 13–14: templates are previewed by the server…" (16 dates, activate, extend at the limit, end, cancel a draft)                               |
| 12 (DST)                                                   | "12: a nonexistent daylight-saving time is flagged in the server preview"                                                                           |
| 15–18 (timetable)                                          | "15–18: the timetable grid…" (malformed paste rejected with line and column, fill, edit, diff, double-click save, server idempotency, reassignment) |
| 19–21 (publication)                                        | "19–21: the Publication Centre separates blocking problems from warnings" (blocked row marked; changed-since-review stops publication)              |
| 22–23 (self-publication)                                   | "22–23: self-prepared changes need a different publisher…" (API `422 SELF_INVOLVED`)                                                                |
| 25 (concurrency)                                           | "25: a concurrent edit is refused with a clear conflict and never retried"                                                                          |
| 26 (person profile)                                        | "26: the person profile shows the authorized next 14 days…"                                                                                         |
| 28 (no management rights)                                  | "28: users without management rights get no management actions" (API `403` on a write)                                                              |
| 29–30 (keyboard, accessibility)                            | "29–30: keyboard operation, focus return and accessible dialogs" (320 px reflow and axe on Templates, Timetables, Publication Centre)               |

Screenshots: `docs/screenshots/phase-3/batch-3.6` (22 files: desktop 1440 px, tablet 834 px, mobile 390 px; synthetic data), produced by `apps/web/e2e/scheduling.screenshots.capture.ts`.

## 7. Accessibility

axe (WCAG 2.0/2.1/2.2 A and AA rules) passes on the calendar (desktop and 320 px), the drawer with the comparison, the create, cancel and template dialogs, the template preview, the timetable grid, paste and review dialogs, the Publication Centre and the person profile. Two real defects found by axe during development were fixed: visible text missing from accessible names (week and month day buttons, timetable cells) and scrollable tables that were not keyboard-focusable. Keyboard: every action is a button or link; the drawer opens with Enter, closes with Escape and returns focus; the view switcher reports its state with `aria-pressed`. Live regions announce loaded periods, saved changes and publication results. See `BATCH-3.6-UX-REVIEW.md` for the independent review.

## 8. Limitations and residuals

- **Owner decisions of 2026-11-16 (`OPEN-DECISIONS.md` §16):**
  - **G7:** implemented (§9).
  - **G1 and G2:** approved as deferred enhancements, not implemented.
  - **G4 (3.1B-D1):** stays deferred.
- **Still open:**
  - **G5:** duty groups are not implemented.
  - **G6:** coverage badges appear only with a program filter.
- **UX polish** items listed as open in `BATCH-3.6-UX-REVIEW.md`.
- **Security residuals:** M1 is closed by G7 (§9). I2–I5 and the G7 re-review's Info items are in `BATCH-3.6-SECURITY-REVIEW.md`.
- **Carried forward unchanged:** PP-L4, F3, F8, P33-14, SM5, the narrow P32-10/F1 exception, the Batch 3.4 and 3.5 security residuals, and the two known test-fixture reliability issues (the S31 coverage-fixture position, the short Person-name suffix in `test/support/work.ts`).

## 9. G7: backend-enforced publication preview token (owner decision 2026-11-16)

**Design.**

- **Preview:** `GET /schedules/publications/preview` returns `previewToken`, which is `pp1.` plus HMAC-SHA-256 (base64url). The key is derived by HKDF from the server secret under its own label (`iok-hrms publication preview token v1`). The MAC covers the canonical JSON of:
  - the caller's user id, the program, `from` and `to`;
  - everything the preview shows: added, changed and cancelled items (with revision, published revision, times, fields, unit, `started`), blocking problems, warnings with their subjects, eligibility findings, enforcement state, the self-involved count and undeliverable recipients.
  - The configuration hint `otherPublisherAvailable` is the only field left out.
  - `canonicalJson` sorts object keys and every array, so the unordered pending queries give a stable token.
  - The preview covers only the caller's authorized set, so the token commits only to what that caller sees.
- **Publish:** `POST /schedules/publications` requires the token (contract-level `400` if missing or malformed). In `publishLocked`:
  1. The transaction takes every lock: the access lock, the idempotency key, program `FOR SHARE`, the timetable lock, Persons including extra rounds, slots, duties, requests and coverage.
  2. It re-reads the pending set a final time.
  3. It recomputes the full preview of the authorized set with the same `assess()` the preview uses, and compares tokens in constant time.
  4. On any difference it refuses with `409 PUBLICATION_PREVIEW_STALE`, rolls back, and writes the `schedule.publication.preview_stale` audit (program and range only). Nothing is regenerated.
  5. Every existing check then runs unchanged: blocks, self-involvement, overlaps, eligibility and safeguarding, coverage, warning acknowledgements and the eligibility reason, undeliverable recipients (before and after writing), and `lockAsPlanned`.
- **Re-review fix L1:** every warning _subject_ recomputed for the published members, before and after writing, must be one the reviewed preview listed under the same code (`hasUnseenWarningSubject`). Otherwise the publication is refused as stale. An acknowledgement therefore covers only what the publisher was shown, including when `occurrenceIds` or `excludeSelfInvolved` narrows the publication, or when an advisory finding commits between the two evaluations.
- **Selection:** narrowing selects units within the previewed set, so a narrowed publication is always a subset of what was reviewed.
- **Idempotency:** the token is part of the request body.
  - The same key and body replay the stored publication.
  - A spent token under a new key is stale.
  - The same key with a different token is `409 CONFLICT`.
- **Trust boundary:**
  - **Manual publication** (`POST /schedules/publications`, kind `MANUAL`) always needs the token. No request field skips it.
  - **Internal publications are separate code paths and are not exempted:**
    - discard (`DISCARD`);
    - impact resolutions and move-future-duties (`IMPACT_RESOLUTION`).
  - Each publishes only what its own authorized operation changes, in its own transaction, bound by that operation's checks: versions, and the HMAC impact token (R4.2) with its warning acknowledgements (P35-11).
- **Frontend (Publication Centre):**
  - The token travels with the displayed preview and is sent unchanged.
  - If the form's program or dates no longer match the preview, publishing is disabled.
  - On `PUBLICATION_PREVIEW_STALE` it shows the warning and moves focus to it, and keeps Publish disabled.
  - "Review the updated changes" loads a fresh preview with acknowledgements cleared.
  - Nothing is refreshed or published automatically.
  - The interim client-side fingerprint re-read was removed.

**Changes.**

- **Contracts:** `publicationPreviewTokenSchema`; `previewToken` on the preview and the publish request; error code `PUBLICATION_PREVIEW_STALE`.
- **API:**
  - `publication.service.ts`: `assess()` was extracted from `preview()`, plus the token key, `previewToken()`, `canonicalJson()`, the comparison, and `assertWarningsReviewed()`.
  - `publication-plan.ts`: `hasUnseenWarningSubject()`.
  - `app-exception.ts`: the new code.
- **Web:** `publication-centre.tsx`.
- **No migration, no new permission, no new dependency.**

**Tests.**

- `apps/api/test/schedules-publication-token.int-spec.ts` has 16 tests:
  - valid publication and an opaque, deterministic, caller-bound token;
  - missing or malformed token gives 400, an unmatched one gives 409;
  - program, range and caller binding;
  - changed revision, with rollback and audit;
  - a duty added after the review (also when narrowed);
  - a duty cancelled or discarded;
  - coverage request and substitute coverage changes;
  - warning and eligibility-finding changes;
  - an unrelated change outside the scope;
  - replay and idempotency;
  - a revoked grant gives 403, plus self-involvement and acknowledgements with a valid token;
  - L1 narrowing;
  - three deterministic races using database locks as barriers:
    - the timetable lock, before the first read;
    - a duty row lock, after the first read and before the final re-read;
  - the canonical form.
- Unit tests: `hasUnseenWarningSubject` (`publication-plan.spec.ts`) and the contract pins (`schedules.spec.ts`).
- Browser test 19–21 is extended: scope change, the server's 409, focus, no automatic publish (history count unchanged), acknowledgement reset, publish after re-review, and axe.
- **Existing suites:**
  - Their publish helpers now fetch the preview token first (`test/support/publication.ts`).
  - Races where a change commits after that preview now expect the G7 outcome: `409 PUBLICATION_PREVIEW_STALE` with nothing published, then a re-review that publishes. These are:
    - coverage: release vs publication (both orders), and the substitute assignment ending;
    - the eligibility tier upgrade;
    - the account unlink;
    - overlap approval and revocation.
  - Replays resend the identical body.

**Mutation testing:** 12 mutants of the final `publication.service.ts`, all killed by the G7 suite (16 tests). The list is in `BATCH-3.6-SECURITY-REVIEW.md` §G7.

**Independent re-review:** M1 is fully resolved. L1, L2, I-b, I-c and I2 are fixed; I1, I-a and I3 are accepted as Info. Details in `BATCH-3.6-SECURITY-REVIEW.md` §G7.
