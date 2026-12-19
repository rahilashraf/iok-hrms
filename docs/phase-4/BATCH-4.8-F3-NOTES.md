# Batch 4.8 F3 — Attendance approvals frontend (notes)

**Authorization.** On 2026-12-19, after PR #66 (F2) merged as `main` `b1771b4`, the Owner authorized **F3 only**: the attendance approval and reopening screens, built on the existing Next.js application and the existing approval API (OPEN-DECISIONS §0ag). F4–F6 and Phase 4.9 are not authorized.

**Out of scope (not built):** any API, contract, schema, migration, permission or dependency change; a decision-history view (no history API exists, so none was invented); daily lists, timesheets, dashboards, policies and kiosk administration (F4–F6); volunteer service approval (Phase 5). Phase 4 is not production-ready.

## 1. What is built

| Screen                      | Route                                     | Notes                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approvals queue             | `/attendance/approvals`                   | Date range (≤ 31 days, default the last 7), decision status (default awaiting decision), program, and `?personId=` for one Person. Keyset paging. Each assignment-day shows the stored decision, the settlement and the calculation state as separate badges, plus "Recalculating". Batch approve and reject (≤ 100 per request) with per-item results; per-row approve, reject and reopen; "Review the day". |
| Person-day approvals        | `/attendance/people/[id]/approvals?date=` | Calculation state, version and time from the day view, with its recalculation notices; the approval-blocking exceptions the day view returned; links to the day detail, the attendance records and the exception queue; one decision card per assignment-day.                                                                                                                                                 |
| Reopen                      | both                                      | ORGANIZATION `attendance.reopen` only, with a reason; sends the decision's `version`.                                                                                                                                                                                                                                                                                                                         |
| Separation override         | both                                      | Offered only after a `SEPARATION_OF_DUTIES` refusal, only to an ORGANIZATION approver, only while the day still has the figures the refusal was about. Needs a reason and an explicit confirmation. Never offered for `SELF_APPROVAL`.                                                                                                                                                                        |
| Navigation and entry points | sidebar, Attendance home, F1 day view     | "Approvals" for non-SELF `attendance.read` holders; the F1 Person-day page links to its approvals.                                                                                                                                                                                                                                                                                                            |

The shared F2 components are reused: `ReasonDialog` (with a new optional-reason mode for approval notes), `ReviewError`, `CursorPager`, `usePersonNames`, `useAssignmentNames`, `DayNav`, `derivationNotices`, `useIdempotentOperation`. `APPROVAL_STATE` joins the F2 list of refusals that mean "refresh first".

## 2. APIs used (all existing, no change)

`GET /attendance/approvals`, `POST /attendance/approvals`, `POST /attendance/approvals/reject`, `POST /attendance/approvals/:id/reopen` (API-CONTRACTS §9), `GET /attendance/people/:id/day`, `GET /people/:id`, `GET /assignments/:id`.

## 3. Authorization and privacy in the UI

- The API decides scope (historical program and supervision coverage on each date), age protection, self-approval, separation of duties, blocking exceptions and hash currency. The UI only hides controls the API would refuse anyway, and shows each per-item outcome as returned.
- Nothing is computed in the browser: no totals, counts or eligibility rules. The only local check is that a day is awaiting decision, completely calculated and not recalculating, using the fields the API returned.
- Blocking exceptions are linked only from the `exceptionIds` the API returned. Otherwise the reviewer is told that the exceptions are not visible with their access, with no count or detail.
- Deciders are shown only as "You" or "Another reviewer". Page titles are generic. A hidden or protected Person gives an empty list or a "not available" page, the same as a missing one.
- **Settlement:** "Settled" appears only when the API sets `settled`. An approved day that is recalculating or whose figures changed is shown as "Not settled", with the reason. Nothing is described as payroll-ready.
- Nothing is written to browser storage; names are held in component state only.

## 4. Mutations, conflicts and refresh

- Approve and reject send the `derivationHash` the reviewer saw and an `Idempotency-Key` (`useIdempotentOperation`). The key is kept only while an outcome is unknown (network failure or 5xx). It is reset after any definite answer. Nothing is re-sent automatically.
- `ATTENDANCE_CHANGED`, `ATTENDANCE_RECOMPUTE_PENDING`, `ATTENDANCE_NOT_APPROVABLE`, `APPROVAL_STATE` and `NOT_FOUND` each show an explanation on the day ("Nothing changed"), and the list is refreshed.
- A dialog submitted after its day changed (decided, reopened or recalculating) is refused locally with a refresh notice; nothing is sent.
- Reopen refusals (`CONFLICT` on a stale version, `APPROVAL_STATE`, `SELF_APPROVAL`, `FORBIDDEN`) use the F2 `ReviewError`.
- MFA, CSRF and session handling are the existing `apiRequest` and `useAction` behaviour.

## 5. Known limitations

- **No decision history.** Only the current decision record is shown: the last action, decider, time, reason, override flag and the cause of an automatic return. Earlier decisions are in the audit log only.
- **Names** cost one request per Person and assignment on screen (at most six at a time), as in F1 and F2.
- **Program filter** options come from the organization reference (`organization.read`) or the reader's PROGRAM grants. An ORGANIZATION approver without `organization.read` sees only "All programs".
- **Approved rows leave the default (awaiting decision) list** after a batch. The batch summary reports them, and the "All" filter shows them.
- **Low (accepted, review L4):** changing the note or reason after an unknown outcome creates a new key, so that resend is a new request. The API still records each decision at most once per hash (`ALREADY_*` or `APPROVAL_STATE`).

## 6. Tests

- **Unit** (`attendance-approvals.spec.ts`, 17 tests):
  - settlement wording, including that no text says payroll or payable;
  - decision readiness and request items bound to the reviewer's hash;
  - every API outcome labelled, with "nothing changed" on each refusal;
  - batch summaries;
  - the override offered only for separation of duties to an ORGANIZATION approver;
  - result keys.
- **Browser** (`attendance-approvals.e2e.ts`, 14 tests; real API, production build, synthetic world in `e2e/support/approval-world.ts`):
  - navigation by permission (a read-only reader gets no decision controls; SELF has no access);
  - approved but not settled while recalculating;
  - batch approval with per-item results, then settled;
  - rejection requires a reason, and another reviewer sees the reason but not the decider;
  - reopen is ORGANIZATION-only;
  - the day page (calculation and links, linked from F1);
  - a pending recalculation and a changed hash are refused and refreshed, with exactly one request sent;
  - blocking exceptions are linked for the organization and never revealed to a program approver;
  - separation of duties, with the ORGANIZATION override (reason and confirmation required) and without one for a program approver;
  - self-approval is refused with no override;
  - program scope and age protection (no Program B or protected Person listed or named; "not available" pages);
  - keyboard use (select, open and Escape, with focus restored);
  - axe (WCAG 2.0–2.2 A/AA) on the queue, the one-Person queue, the day page, a result and a reject dialog, at 1440, 768, 390 and 320 CSS px, with no horizontal scrolling.

- **Results at the PR head** (local, synthetic data, disposable databases and container removed afterwards): contracts unit 195, API unit 665, web unit 245, API integration 1951 (133 files) on a fresh database, full browser regression 211/211 (production build, real API, disposable PostgreSQL 17), web typecheck, lint and format clean, no schema drift (`db:drift`), gitleaks clean on the full history, `pnpm audit --prod` clean (full audit: one pre-existing low in a development dependency).

## 7. Independent security review

One independent review of the final diff found **no Critical, High or Medium** issues. Lows:

| #   | Finding                                                                         | Disposition                                                                                                 |
| --- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| L1  | A dialog on a day that had changed since it opened did nothing, with no message | Fixed: refused locally with a refresh notice, nothing sent                                                  |
| L2  | A stored refusal could offer an override after the day's figures changed        | Fixed: the override is offered only for the hash the refusal was about, and only while the day is decidable |
| L3  | "The calculation is complete" could appear for a PROVISIONAL or UNDERIVABLE day | Fixed: shown only for a FULL, current derivation                                                            |
| L4  | Editing the note after an unknown outcome makes a new idempotency key           | Accepted (§5); the API's per-hash rules still prevent a double decision                                     |

A re-review of the fixes (`c4b87ea`) confirmed L1–L3 and found no new Critical, High, Medium or Low issue.

## 8. Residuals and gates (unchanged)

TF1–TF6, P4-R4, P4-R5, B13-5 and the four mandatory performance gates stay open. No performance threshold is set or changed.
