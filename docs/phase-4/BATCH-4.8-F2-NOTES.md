# Batch 4.8 F2 — Attendance evidence and review operations (notes)

**Authorization.** On 2026-12-18, after PR #65 (A1) merged as `main` `42f8b19`, the Owner authorized **F2 only**: the attendance administration screens, built on existing Next.js components and existing backend APIs (OPEN-DECISIONS §0af). F3–F6 and Phase 4.9 are not authorized.

**Out of scope (not built):**

- any API, contract, schema or migration change;
- the exception-linking action (G4, deferred): resolve and dismiss never send `linkOccurrenceId` or `allocateToAssignmentId`;
- accepting `WRONG_ASSIGNMENT` requests (never acceptable, C5), `OTHER` requests (D5) or a missing `BREAK_START` (B-5): these are reject-only, with an explanation;
- the combined "accept a missing clock-in and void the existing one" operation (`voidClockIn`, §14.3);
- daily lists, timesheets, dashboards, approvals, policies and kiosk administration (F3–F6).

This PR also carries the **A1 documentation follow-up** (a separate commit): OPEN-DECISIONS §0ae and BATCH-4.8-A1-NOTES §4 record A1-Q1 and A1-Q2 as approved and A1-Q3 as approved provisionally. The 10-Person program timesheet limit must be reassessed on reference hardware before production acceptance. No A1 behaviour or performance threshold changed.

## 1. What is built

| Screen                                                      | Files                                                                                                            | Shown to (usability only; the API decides)                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Exception queue (`/attendance/exceptions`)                  | `components/attendance/review/exceptions-queue.tsx`, `app/(app)/attendance/exceptions/page.tsx`                  | `attendance.read` above SELF                                                                 |
| Exception detail (`/attendance/exceptions/:id`)             | `review/exception-detail.tsx`, `app/(app)/attendance/exceptions/[id]/page.tsx`                                   | same; Resolve/Dismiss with `attendance.manage`; Reopen with ORGANIZATION `attendance.reopen` |
| Correction requests (`/attendance/correction-requests`)     | `review/correction-queue.tsx`, `app/(app)/attendance/correction-requests/page.tsx`                               | `attendance.manage` above SELF                                                               |
| Attendance records (`/attendance/people/:id/events`)        | `review/person-events.tsx`, `app/(app)/attendance/people/[id]/events/page.tsx`                                   | `attendance.read` above SELF; entry, correct and void with `attendance.manage`               |
| Allocation decisions (`/attendance/people/:id/allocations`) | `review/allocation-decisions.tsx`, `app/(app)/attendance/people/[id]/allocations/page.tsx`                       | ORGANIZATION `attendance.read`; decisions with ORGANIZATION `attendance.manage`              |
| Shared review UI                                            | `review/review-ui.tsx` (reason dialog, refusal messages, cursor paging), `review/use-person-names.ts`            |                                                                                              |
| Pure helpers                                                | `lib/attendance-review.ts` (+ `attendance-review.spec.ts`)                                                       |                                                                                              |
| Navigation                                                  | `lib/navigation.ts`, `components/shell/sidebar-nav.tsx`; links on the Person-day page and the Attendance landing |                                                                                              |

Navigation adds **Exceptions** and **Correction requests** to the Attendance section. **Attendance** stays current on the Person-day pages only (`alsoActive`), so one item is current at a time.

## 2. APIs used (all existing, no change)

| Screen               | Requests                                                                                                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exception queue      | `GET /attendance/exceptions` (from/to ≤ 31 days, status, type, program, keyset cursor); `POST /attendance/exceptions/bulk-dismiss`                                                                   |
| Exception detail     | `GET /attendance/exceptions/:id`; `POST …/:id/resolve` (`RESOLVED` or `DISMISSED`, version, reason); `POST …/:id/reopen`                                                                             |
| Correction requests  | `GET /attendance/correction-requests`; `POST …/:id/accept` (`Idempotency-Key`); `POST …/:id/reject`                                                                                                  |
| Attendance records   | `GET /attendance/people/:id/events` (≤ 31 days); `POST /attendance/events`, `POST /attendance/events/:id/correct`, `POST /attendance/events/:id/void` (each with `Idempotency-Key`)                  |
| Allocation decisions | `GET /attendance/people/:id/day` (FULL view: derivation version and Person-day hash); `GET /attendance/people/:id/allocation-decisions`; `POST /attendance/allocation-decisions` (`Idempotency-Key`) |
| Names                | `GET /people/:id` and `GET /assignments/:id`, only with `workforce.read` (scoped and age-protected by the API)                                                                                       |

## 3. Authorization and privacy in the UI

- **The API is authoritative.** Page guards and button visibility follow the caller's permissions only for usability; every read and change is authorized by the API, which also refuses self-review (`SELF_ENTRY`, `SELF_APPROVAL`) and stale versions.
- **Exactly what the API returns.** Items are shown as FULL, SCOPED ("Details limited to your access") or MINIMAL as the API marks them; no counts, totals or cross-program figures are computed. SCOPED and MINIMAL items show no times, details or resolution beyond what the API sent.
- **Program readers choose a program.** The API requires `programId` for PROGRAM and supervisor readers; the queue asks for one before loading. Programs come from the caller's own PROGRAM grants (or the organization list for ORGANIZATION readers), never inferred.
- **Refused reads look the same.** A 403 or 404 on any read shows one message ("does not exist, or it is not visible with your access"), so hidden and age-protected records are indistinguishable from missing ones.
- **Identities.** Other reviewers are never named: a decision shows "You" or "Another reviewer"; event actors show "You" or the recording source. No user ids are displayed. Person names come only from `GET /people/:id`; otherwise "Person". Page titles are generic.
- **Allocation decisions are ORGANIZATION-only** (page guard, link visibility, and the API). The decision names the FULL view's derivation version and hash.
- **No browser storage.** Nothing is written to local or session storage; URLs carry only ids and dates.

## 4. Mutations, conflicts and refresh

- **Reason required** on every decision (5–500 characters, checked before sending and again by the API).
- **Idempotency.** Accept, manual entry, correction, void and allocation decisions send an `Idempotency-Key` from the existing helper: the same key while the payload is unchanged, a new key for a changed payload, reset after success. A replayed response is reported as "already recorded".
- **Never retried.** Mutations are sent once per submit. A refusal that means the screen is out of date (`CONFLICT`, `EXCEPTION_STATE`, `CORRECTION_REQUEST_STATE`, `CORRECTION_REQUEST_STALE`, `ALREADY_SUPERSEDED`, `EVENT_VOIDED`, `ATTENDANCE_CHANGED`, `ATTENDANCE_RECOMPUTE_PENDING`) shows "This changed since you loaded it — nothing was changed" with a **Refresh** button; the reason stays as typed. Corrections and voids name the chain head the page loaded, so a change made elsewhere is refused, never re-aimed.
- **Recalculation pending.** After any change the success message says the day is recalculated shortly. The allocation page refuses to offer a decision while a recalculation is pending or the day has no FULL/PROVISIONAL derivation.
- **MFA and sessions** use the existing handling (`useAction`: an ended session or missing MFA goes to sign-in).
- **Bulk dismissal** is offered for open INFO items only (FRONTEND-AND-UX §2.5), one reason for all, with the per-item outcomes reported (dismissed, not available, not permitted, own attendance, changed, no longer open).
- **Times** are entered as Toronto wall-clock times and sent as instants with an explicit offset; a time skipped or repeated by a daylight-saving change is refused, never guessed.

## 5. Known limitations

- **Supervisor-only readers** (ASSIGNED_PEOPLE) must send a `programId` to list exceptions, but are never told program identifiers (L3), so the queue cannot list exceptions for them; they reach their people's day and records pages from My Team. A contract change would be needed to list supervised Persons' exceptions without a program; not proposed here.
- **Names** cost one `GET /people/:id` per Person on screen (at most six at a time), as in F1.
- **Allocation decisions** allocate one whole piece at a time, as the day view lists it (no splitting in the UI).

## 6. Tests

- Unit (`attendance-review.spec.ts`, 24 tests): labels and identities, ranges and reasons, stale codes, acceptability of each request kind, proposal summaries, evidence chains (head, voided, orphan changes), Toronto instants (DST gap and overlap), request bodies, allocation candidates and blockers.
- Browser (`attendance-review.e2e.ts`, 16 tests, real API and production build, synthetic world in `e2e/support/review-world.ts`): navigation by permission; FULL queue; program reader (program required, SCOPED only, no Person-level, other-program or age-protected item, not-available detail pages); resolve and reopen with reasons; stale version refused and refreshed (never retried, other reviewer not named); self-review refused; program manager bulk dismissal; correction accept and reject (reject-only kinds explained); manual entry with validation; own-attendance entry refused; correct, undo and stale chain head; program reader refused records spanning another program and the protected Person; allocation decisions organization-only; allocation recorded and a stale derivation refused; keyboard; axe (WCAG 2.0–2.2 A/AA) on all five screens and an open dialog at 1440, 768, 390 and 320 CSS px with no horizontal scrolling.
- Fixture change: `e2e/support/timed-policy.ts` adds a third synthetic policy variant (`CORRECTIONS_ON_GRACE`, 5-minute late/early grace) so LATE_START and EARLY_DEPARTURE exceptions exist; the existing variants are unchanged.

- Results at the PR head (local, synthetic data, disposable databases dropped afterwards): contracts unit 195, API unit 665, web unit 228, API integration 1951 (133 files) on a fresh database, full browser regression 197/197 (production build, real API, disposable PostgreSQL 17 container), web typecheck/lint/format clean, no schema drift, gitleaks clean on the branch history, `pnpm audit --prod` clean.

## 7. Independent security review

No Critical, High or Medium findings. Four Low findings, all fixed in this PR:

- **L1:** closing a dialog after a network failure or server error now keeps its `Idempotency-Key`, so sending the same manual entry, correction, void or decision again replays instead of recording it twice. The key is reset only after success or a definite refusal.
- **L2:** a correction whose time equals the current effective time's minute (which would only drop its seconds) is refused before sending.
- **L3:** the manual-entry dialog starts from the page's current date each time it opens.
- **L4 (fixture):** the grace policy variant is never used as the e2e organization default binding, so other specs keep their no-grace default whatever runs first.

Checked with no findings: scope leaks, identities, per-row name lookups (scoped and age-protected by the API, no audit, no protected fields), forbidden body fields, ORGANIZATION-only decisions, idempotency-key reuse, mutation retries, URL handling, XSS, CSRF, MFA, time zones, stale targets, self-review, storage, page titles and fixtures.

## 8. Residuals and gates (unchanged)

TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open. No performance threshold is set or changed.
