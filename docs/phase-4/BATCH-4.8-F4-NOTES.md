# Batch 4.8 F4 — Attendance policy administration and recalculation frontend (notes)

**Authorization.** On 2026-12-20, after PR #67 (F3) merged as `main` `c22c70b`, the Owner authorized **F4 only**: the attendance policy administration and historical recalculation screens, built on the existing Next.js application and the existing policy, binding, resolution and recalculation APIs (OPEN-DECISIONS §0ah). F5, F6 and Phase 4.9 are not authorized.

**Out of scope (not built):** any API, contract, schema, migration, permission or dependency change; archiving a policy (no archive endpoint exists); DEPARTMENT bindings (refused by the API, P35); a text search for assignments (no such API); daily lists, timesheets, dashboards and kiosk administration (F5, F6). Phase 4 is not production-ready.

**Missing essential backend APIs: none.** Every authorized F4 feature is built on an existing endpoint. Where an endpoint does not exist, the feature is left out and listed under §5, not invented.

## 1. What is built

| Screen                | Route                                       | Notes                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Policy list           | `/attendance/policies`                      | Status filter (Active, the default, or Archived: the only filter the API supports), keyset paging, the mode and latest revision of each policy. A "Read only" notice for readers without `attendance.policies.manage`.                                                                                             |
| Policy detail         | `/attendance/policies/[id]`                 | "In force today" (the revision whose dates cover today, if any), every revision with its effective dates and rules (Current, Upcoming or Ended), and the bindings grouped by level with their dates and targets. Links to this policy's recalculations and to the effective-policy viewer.                         |
| New policy            | `/attendance/policies/new`                  | Name, mode, first effective date (after today), rules and a reason. Only the fields in the policy-rules contract; no invented defaults.                                                                                                                                                                            |
| New revision          | `/attendance/policies/[id]/revise`          | Prefilled from the latest revision, with its `version`. The date must be after today and after the latest revision's start (the API's next-revision rule).                                                                                                                                                         |
| Bindings              | policy detail dialogs                       | "Bind this policy" (Organization, Program, Position or Assignment; an assignment is chosen by program, then from that program's current and upcoming assignments) and "Replace" for an existing binding (a later date and another policy; the current binding ends the day before). Bindings are prospective only. |
| Effective policy      | `/attendance/policies/effective`            | Program, assignment (current and ended) and date, or `?assignmentId=&date=` deep links. Shows the level that decided, the target, the policy and the revision with its mode and start date.                                                                                                                        |
| Recalculate           | `/attendance/policies/[id]/recalculate`     | The limits (62 days back, 500 Person-days, the next revision only, mode and session rules fixed, bindings unchanged); the date window; the rules editor with session rules locked; a reason; a dry-run preview; the validity countdown; an explicit confirmation; commit.                                          |
| Recalculation history | `/attendance/recalculations` (`?policyId=`) | Keyset paging, each with its policy, revision, dates, Person-days and progress.                                                                                                                                                                                                                                    |
| Recalculation detail  | `/attendance/recalculations/[id]`           | Progress ("Recalculating: N of M Person-days still waiting", or finished), "Check progress", the organization's derivation backlog for managers, the details, and the estimates reviewed at the preview. Links to the approvals queue.                                                                             |
| Navigation            | sidebar, Attendance home, breadcrumbs       | "Policies" and "Recalculations" in Attendance; a "Settings" card on the Attendance home.                                                                                                                                                                                                                           |

All dates are organization-local calendar dates in America/Toronto. Existing components are reused: `FormDialog`, `ErrorWithReload`, `DateNote`, `CursorPager`, `useApiQuery`, `useAction`, `useIdempotentOperation`, `useOrganizationReference`, `useAssignmentNames`.

## 2. APIs used (all existing, no change)

`GET /attendance/policies`, `GET /attendance/policies/:id`, `POST /attendance/policies`, `POST /attendance/policies/:id/revisions`, `POST /attendance/policy-bindings`, `PATCH /attendance/policy-bindings/:id`, `GET /attendance/policy-resolution`, `POST /attendance/recalculations/preview`, `POST /attendance/recalculations`, `GET /attendance/recalculations`, `GET /attendance/recalculations/:id`, `GET /attendance/jobs/status`, `GET /assignments`, `GET /assignments/:id`, `GET /organization/reference`.

## 3. Authorization and privacy in the UI

- **Read access (Owner decision, APPROVED 2026-12-20; approval record: PR #68).** Organization-wide `attendance.read` holders may open the read-only policy and recalculation views when the backend authorizes them; they see a "Read only" notice and no change controls. Creating policies, revising them, changing bindings and recalculating stay restricted to ORGANIZATION `attendance.policies.manage` plus MFA (the new, revise and recalculate pages need that permission, and the API refuses anyone else). Program-scoped and other unauthorized readers get no protected policy information through navigation, filters, route handling or response differences: navigation and the policy and recalculation pages need an organization-wide permission, and the effective-policy viewer neither fetches nor shows policy content for program-scoped readers. This is the approved interpretation of FRONTEND-AND-UX §1 (Attendance → Settings); no permission changed.
- The API stays authoritative. Every change needs ORGANIZATION `attendance.policies.manage` and MFA. A password-only session is sent to sign in (`MFA_REQUIRED`), and a grant revoked mid-session gets "You don't have permission for this change".
- **Bindings of age-protected Persons** are removed by the API unless the reader has ORGANIZATION `workforce.read_minors`. The UI shows only what is returned, plus a general note that some bindings may be hidden. Assignment names come only from the scoped assignment reads; anything else shows as "not available".
- **Effective policy** needs `attendance.read` covering that assignment on that date (historical program scope, age protection). A hidden assignment is answered like a missing one ("Not available"). The policy name and link are shown only to organization-wide readers; program-scoped readers see the level, revision and mode.
- Nothing is written to browser storage. URL parameters are validated (UUIDs, calendar dates, a fixed set of notice values).

## 4. Mutations, recalculation and refresh

- **Idempotency.** Policy creation, revisions, new bindings and recalculation commits send an `Idempotency-Key` from `useIdempotentOperation`. The key stays the same while the request body is unchanged. Nothing is retried automatically. After a network failure or server error the outcome is reported as unknown: the fields are locked, and "Send the same form again" or "Send the same commit again" resends the identical request with the **same key**, so the API replays a change it already made ("Already committed"). Closing the add-binding dialog after an unknown outcome keeps its values and key.
- **Binding replacement** is a versioned `PATCH` with no idempotency key (the API's design). After an unknown outcome the dialog locks and asks for a reload instead of a resend. A stale version gets "Reload the policy".
- **Prospective only.** Revisions and bindings must start after today. The UI checks this first, and the API refuses otherwise (`RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`). A past date can be applied only through a recalculation.
- **Recalculation preview.** The proposal is the next revision only: its effective date is within the window (after the latest revision's start, at most 62 days back, not after today), the mode cannot change, and the session rules are copied unchanged from the latest revision with their fields disabled (`RECALCULATION_SESSION_RULES_CHANGED` if anything differs). The counts are labelled **estimates** ("Preview: estimates"), and the screens say the recalculation itself decides the actual results.
- **Commit.** It sends exactly the previewed proposal, the preview token and the counts. Changing any field discards the preview. An expired preview (15 minutes) disables the commit and asks for a new preview. A stale, tampered or changed preview (`RECALCULATION_PREVIEW_STALE`, version `CONFLICT`) asks for a new preview. An explicit confirmation is required, and it says nothing is ready for payroll.
- **After a commit.** The detail page shows pending recomputation accurately (`pendingPersonDays` of `requestedPersonDays`) and says that recalculated attendance is not approved, settled or ready for payroll by itself, with a link to the approvals queue. Approvals that the recalculation invalidated return to awaiting decision there (F3 shows "Recalculating" and "Not settled" while pending).
- Recorded evidence (events, sessions, corrections) is never changed by these screens; the API recalculates derivations only.

## 5. Known limitations

- No archive or unarchive: the API has no endpoint for it. Archived policies are listed and readable.
- Assignments for a binding or the effective-policy viewer are picked by program, then from that program's list. There is no text search, because the API has none. The viewer needs `workforce.read` to list assignments; a direct `?assignmentId=` link works without it.
- Program and position names come from the organization reference (active entries, `organization.read`). An inactive target shows a generic label.
- Recalculation history labels policies from one page of up to 200 policies; beyond that a policy shows as "Policy" (review L6).
- The derivation-backlog card needs `attendance.policies.manage` (the API's rule); others see the recalculation's own progress only.
- "Today" is evaluated when a screen renders. A page left open past midnight in Toronto shows yesterday's limits until it re-renders; the API re-checks every date (review L5).

## 6. Tests

- **Unit (Vitest):** `src/lib/attendance-policies.spec.ts`, 22 tests: rule form round-trips with no invented defaults, the prospective and recalculation date windows, the 62-day limit, the next-revision rule, progress text that never mentions payroll, countdowns, and which refusals need a new preview or are unknown outcomes. Full web unit suite: 267 passed.
- **Browser E2E against the real API** (`e2e/attendance-policies.e2e.ts`, 12 tests, synthetic data only, a dedicated fixture policy bound only to F4 assignments):
  1. navigation, and read-only access for organization-wide readers;
  2. create a policy and a prospective revision; a revision that does not start later is refused;
  3. bind and replace (prospective, one binding per target), including a replacement whose answer is lost;
  4. MFA required;
  5. a grant revoked mid-session is refused by the API;
  6. effective policy, with historical scope and a program reader who cannot see the policy content;
  7. age-protected bindings hidden without permission;
  8. preview limits, estimates and confirmation; edits discard the preview; tampered and stale tokens and a session-rule change are refused;
  9. an expired preview needs a new one (nothing is sent);
  10. unknown commit outcome resent with the same key and replayed once; pending recomputation and "Not settled" in approvals; after derivation, finished, and the invalidated approval is back to awaiting decision; the next revision must start later;
  11. keyboard-only use;
  12. axe (WCAG 2.2 A/AA tags) at desktop, tablet, phone and 320 px, with no horizontal scrolling.
- Full results are in the PR description.

## 7. Independent security review

A separate reviewer read the diff and the API code. **No Critical, High or Medium findings.** Low findings:

| #   | Finding                                                                                                           | Status                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| L1  | After an unknown outcome, the binding-replacement dialog offered a resend, which has no key and would be refused. | Fixed: the dialog locks and asks for a reload. E2E covered. |
| L2  | Closing the add-binding dialog after an unknown outcome cleared its values, so a replay needed retyping.          | Fixed: values and key are kept.                             |
| L3  | Any `?committed=` value showed the committed notice.                                                              | Fixed: only `new` or `replayed`.                            |
| L4  | The E2E check that an invalidated approval returns to awaiting decision was conditional.                          | Fixed: asserted unconditionally.                            |
| L5  | "Today" is evaluated per render.                                                                                  | Open (display only; the API re-checks dates). §5.           |
| L6  | Policy names in the history come from one page of 200.                                                            | Open (display only). §5.                                    |

## 8. Residuals and gates (unchanged)

TF1–TF6, P4-R4, P4-R5, B13-5 and the four mandatory performance gates stay open. No performance threshold is set or changed.
