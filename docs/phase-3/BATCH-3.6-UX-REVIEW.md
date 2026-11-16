# Batch 3.6 — Independent UX and Accessibility Review

**Reviewer:** an independent, read-only review agent (code and screenshots; it ran nothing and edited nothing).

**Date:** 2026-11-16. **Scope:** the scheduling screens at `b296984` and the screenshots in `docs/screenshots/phase-3/batch-3.6`.

**Verdict:** consistent with IOK-HRMS, with solid accessibility groundwork. **Eight material issues** were raised; **all eight were fixed** in `ff95ee5`. Low-priority polish is listed separately below; the items marked ✅ were also done.

## What works well (reviewer)

Existing components and patterns throughout (headings, cards, alerts, form dialogs, badges, fields, empty states); the "Scheduling" navigation section and breadcrumbs match Workforce and Administration; every state has an edge colour, a text badge and a legend; the drawer's comparison table names "Published (what employees see)" and "Working (being prepared)"; the drawer is a native modal `<dialog>` that returns focus; the view switcher uses `aria-pressed`; real tables with captions and header scopes; scrollable tables are focusable named regions; the Publication Centre gives blocks no acknowledge control; plain-language error titles; agenda below 768 px with no horizontal scroll; loading, empty and error states everywhere.

## Material findings (all fixed)

| #   | Finding                                                                                                | Fix (`ff95ee5`)                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The week view was cramped on tablets (words broken mid-word, "Pending change" badge clipped).          | Seven columns only on wide screens (two on small tablets, four on large ones); badges wrap; words break only between words. See `calendar-week-tablet.png`.  |
| 2   | The Publication Centre did not say which change is blocked or warned.                                  | Each affected row carries "Blocked: …" or "Warning: …" badges and an "Open in calendar" link for its date and program.                                       |
| 3   | Template preview problems used technical server wording; "skipped (see the template)" pointed nowhere. | Plain-language messages for each known problem (server text as fallback); skipped dates and reasons are listed in the result.                                |
| 4   | Some click targets were below 24 × 24 px (WCAG 2.2 2.5.8).                                             | Month-day, week-heading, "+N more", "Show the published values" and "Open in calendar" targets are at least 24 px (most 32 px); "+N more" names its date.    |
| 5   | The publish result might not be announced; focus could be lost after publishing or cancelling a duty.  | A persistent status region announces the outcome; focus moves to the result after publishing and to the drawer content after a drawer action.                |
| 6   | "Cancel" sat beside "Cancel duty" / "Cancel template".                                                 | The dismiss button reads "Keep duty", "Keep change", "Keep template" or "Back".                                                                              |
| 7   | Timetable edits were too easy to lose.                                                                 | Discarding asks for confirmation; leaving the page with unsaved cells warns; the destructive cell action reads "Mark slot cancelled" and is no longer first. |
| 8   | Timetable columns had to be typed as series keys.                                                      | Checkboxes for Fajr, Dhuhr, Asr, Maghrib, Isha and Jumuah; free text only under "Other series or a second congregation".                                     |

## Low-priority polish

| Item                                                                                                            | Status                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Publish count included one's own excluded changes; publish help text not tied to the button                     | ✅ Done                                                      |
| Raw series keys in publication rows                                                                             | ✅ Done (friendly labels)                                    |
| Double announcement of the calendar period                                                                      | ✅ Done (one status region)                                  |
| Template preview date column clipped on mobile                                                                  | ✅ Done (wraps)                                              |
| Assignment pickers load the first 100 current and 100 upcoming assignments in a plain select                    | Open: a searchable picker for large programs                 |
| Edit and discard dialogs for a started duty rely on the server refusal when the caller cannot make an exception | Open: the server refuses clearly; disable earlier later      |
| Template preview has no "Edit draft" step (cancel or keep, then edit)                                           | Open                                                         |
| Page-level success alert on Templates persists until the next action                                            | Open                                                         |
| Mobile calendar: filters take the first screen; collapse behind "Filters"                                       | Open                                                         |
| Timetable save result shows counts, not the per-cell diff; no link to the Publication Centre                    | Open                                                         |
| Timetable clash check compares edited cells with each other only                                                | Open (the server's overlap rules still apply at publication) |
| Templates, Timetables and Publication Centre filters are not kept in the URL                                    | Open                                                         |
| "Cancelled" uses the info colour; "Template: selected" chip has no name; `window.confirm` style                 | Open                                                         |
| Awaiting-other-publisher list shows no program, person or action and caps at 50                                 | Open                                                         |
| A pending-count badge on "Publication Centre" in the navigation                                                 | Open (suggestion)                                            |

## Addendum: G7 publication preview token (2026-11-16)

G7 changes the publication flow but not its layout. Below, what changed and how it was checked, against the brief's UX requirements. All of it is covered by browser test 19–21, which passes with axe.

| Requirement                                                       | Behaviour                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Obtain the token with the preview; keep it only with that preview | The token comes in the preview response, is held only with the displayed preview, and is sent unchanged. A new preview replaces the whole panel.                                                                                                         |
| Invalidate when the scope changes                                 | If the program or dates in the form differ from the displayed preview, publishing is disabled. The help text reads "The program or dates changed. Preview the changes again before publishing."                                                          |
| Clear stale message                                               | On `409 PUBLICATION_PREVIEW_STALE`, a warning appears: "The pending changes changed since you reviewed them". It says nothing was published and that warnings must be acknowledged again. Focus moves to it. Publishing stays disabled for that preview. |
| Review again; reset acknowledgements                              | "Review the updated changes" loads a fresh preview. Its panel starts with no acknowledgements and no reason entered.                                                                                                                                     |
| Never publish automatically                                       | Nothing is refreshed or resent automatically. The administrator acknowledges and publishes again. The test checks that the publication history count does not change in between.                                                                         |
| Warning and block presentation unchanged                          | Blocks still have no acknowledgement control; each warning still has its own checkbox.                                                                                                                                                                   |

The help text under the button now reads: "Exactly these changes publish together; if anything changed since this preview, nothing is published." It no longer refers to the removed client-side re-check. The screenshots were regenerated with synthetic data.

No new UX findings. The open polish items above are unchanged.
