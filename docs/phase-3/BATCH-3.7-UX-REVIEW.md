# Batch 3.7 — Independent UX and Accessibility Review

**Reviewer:** an independent, read-only review agent. It made no edits and ran nothing.

**Date:** 2026-11-16.

**Scope:** `git diff 1f89f8e..97bca5d -- apps/web`, `BATCH-3.7-NOTES.md`, the Batch 3.6 UX review, and the screenshots (board desktop and mobile, picker mobile, impact desktop, My Schedule mobile and week, bell mobile, notifications mobile, overlaps mobile, awaiting desktop).

**Verdict at review time:** not ready, with **8 material issues** and a list of minor polish. The reviewer found the batch consistent with the rest of IOK-HRMS:

- It reuses the shared components.
- Every state has a text badge and a colour edge.
- A button that dismisses a destructive action gets its own name ("Keep request", "Keep cover").
- Successes are announced and focused.
- Targets are at least 24 px.

**All 8 material issues are fixed** in `05164b8`. The independent re-review confirmed them (see `BATCH-3.7-SECURITY-REVIEW.md` §Re-review), and its follow-up Lows were fixed in `6bcb96f`.

## Material issues and fixes

| #   | Issue                                                                                                                                                                                                | Fix                                                                                                                                                                                                                                                                     | Evidence                                                                                                           |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1   | **The bell popover was cut off on the left at 390 px** because it was anchored to the bell and the account menu sits beside it (WCAG 1.4.10).                                                        | Below `sm` the popover is `fixed inset-x-4 top-16`; from `sm` it is anchored to the bell.                                                                                                                                                                               | Browser test 34–36 asserts the popover lies inside the viewport at 390 and 320 px; `notification-bell-mobile.png`. |
| 2   | **"Load the latest record" after a `409` loaded nothing**: the dialogs passed `onReload={onClose}`.                                                                                                  | Every coverage, overlap and Move duties dialog takes an `onReload`, wired to the board, drawer, Overlaps or profile reload.                                                                                                                                             | Code; browser test 4, 6–9, 14.                                                                                     |
| 3   | **The impact panel appeared without warning**: focus stayed on the submit button and nothing was announced.                                                                                          | The panel takes focus and scrolls into view when it appears or a choice is missing. Its heading and one status line are read out; the status line is omitted when a notice alert already announces.                                                                     | Browser test 19–22.                                                                                                |
| 4   | **Validation messages were on the wrong field**: an impact choice error showed on Reason; "Acknowledge each warning" showed on the acknowledgement reason, and only one of the two errors at a time. | The impact error is shown in the panel; the acknowledgement fieldset has its own error (`aria-describedby`); the reason and acknowledgement errors are independent.                                                                                                     | Code (`coverage-dialogs.tsx`, `work-dialogs.tsx`).                                                                 |
| 5   | **"Review and publish" left the user where they were**, and "Preview loaded" was announced before anything loaded.                                                                                   | Focus moves to the preview once it has loaded (or immediately if it is already shown), and the status reads "Loading the preview for that day." until then.                                                                                                             | Browser test 23–24 checks focus on the preview.                                                                    |
| 6   | **Coverage states read alike**: "Released" meant both a holder release and a released substitute, and an unpublished release showed red "No cover yet" and red intervals.                            | A released substitute reads "Substitute released". The alarm (red badge, red intervals, colour edge, "not fully covered" count) follows the **published** fill only; unpublished differences read "… once published" in the warning tone. The legend lists every state. | Unit tests (`coverage-impact.spec.ts`); browser test 10; `coverage-board-*.png`.                                   |
| 7   | **For an engagement end or cancel, the impact counts did not say which assignment they belong to.**                                                                                                  | Each bullet starts with its assignment's label.                                                                                                                                                                                                                         | Code (`schedule-impact.tsx`).                                                                                      |
| 8   | **The Overlaps person filter said "Selected person"** when opened from a profile or the drawer.                                                                                                      | The name is resolved from the API's scoped overlap and authorization data (never from a hidden side); "Loading person…" until then.                                                                                                                                     | `overlaps-*.png`.                                                                                                  |

## Minor polish (documented, not changed in 3.7)

These are Low or Informational. None blocks a task, and none affects security.

| Item                        | Note                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Focus after mark-as-read    | After "Mark all as read" or a row's "Mark as read", the button disappears and focus falls to the page (WCAG 2.4.3 polish).                                                               |
| Notifications toggle        | "Show unread only"/"Show all" changes its label and also uses `aria-pressed`; one of the two is enough.                                                                                  |
| Bell count                  | A change in the unread count is not announced (label only).                                                                                                                              |
| Picker time errors          | "Check candidates" does nothing when a time is invalid and the error sits on "From" only; overnight conflict badges show times without dates.                                            |
| Repeated control names      | Card buttons and "Open the duty in the calendar" repeat with identical names on every card; the link is redundant inside the duty drawer.                                                |
| Lingering board messages    | The success alert stays after the filters change; "N requests shown" is announced again after each reload.                                                                               |
| Time formats                | Overlaps uses 12-hour times, the rest of the batch 24-hour; an overlap crossing midnight shows no date on its end.                                                                       |
| Revoke result and approvals | The revoke result lists times only; the approvals list ignores the program and date filters; a BUSY side does not say why there is no Approve button.                                    |
| My Schedule                 | A "Published" badge on every item is redundant on a published-only page; in the 7-column week view a long "Covering for" pill wraps into an oval; no screenshot shows an overnight duty. |
| Range errors                | Board and Overlaps range errors are not tied to the date fields.                                                                                                                         |
| Awaiting queue cap          | The title shows the full count while the list is capped at 50.                                                                                                                           |
| Uncovered filter            | There is no single "Uncovered (any)" option; `OPEN` and `PARTIALLY_COVERED` are separate options.                                                                                        |
| Notes vs code               | The notes said the bell fetches 10 items; it fetches 8. The notes are corrected.                                                                                                         |

Resolved after the review: the "Cancel" dismiss button beside "Cancel them" now reads "Back" while the impact panel is open, the stale impact preview is cleared when the targets change, and Move duties hides its form and disables submit when there is no target.

## Accessibility evidence

- **axe (WCAG 2.2 AA rule set), 0 violations**, scanned in `e2e/coverage-schedule.e2e.ts` on:
  - the Coverage Board with a partly covered request (1–3);
  - the candidate picker (4, 6–9);
  - Overlaps with an authorization (15–18);
  - the End dialog with the impact panel open (19–22);
  - My Schedule agenda (25–28);
  - the Notification Centre after read-all (28–32);
  - Overlaps at 320 px and the board after keyboard use (34–36).
- **Not scanned by axe:** the open bell popover and the My Schedule week view. They are covered by screenshots and the reflow check only.
- **Batch 3.6 suites still pass:** `scheduling`, `a11y` and `a11y-phase2`.
- **Reflow:** no horizontal scroll at 390 and 320 px on the board, My Schedule, Notifications and Overlaps. The bell popover lies inside the viewport at both widths (34–36).
- **Keyboard:** the board's first action opens its dialog with Enter, and Escape returns focus to the button (34–36). The impact panel and the loaded preview receive focus (19–22, 23–24).
