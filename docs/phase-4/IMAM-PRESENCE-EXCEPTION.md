# Imam PRESENCE attendance: urgent cross-phase exception

Status: **decisions approved 2027-01-01; Stage 1 (automatic TIMED coverage) implemented on `feature/imam-presence-coverage`, not merged**. Owner instruction of 2027-01-01. Nothing here activates PRESENCE in production. Activation and deployment need separate Owner authorization (§5).

## 1. Requirements (Owner, 2027-01-01)

1. Imams record presence for their scheduled Salah duties and never clock out. Teachers and administrators stay TIMED.
2. The mode belongs to the assignment or duty, not the employee. Mixed Imam and teacher assignments are supported.
3. An actual TIMED session that covers the scheduled Salah time at the same location automatically satisfies that Salah presence. No separate Salah clock-in is needed during the session.
4. No artificial events and no duplicate hours.
5. Coverage is re-evaluated after attendance corrections.
6. The presence window is initially **30 minutes before to 10 minutes after** the scheduled start, **inclusive**.
   - It is editable in the policy admin UI without a deployment or database work, reusing policy scope, inheritance, effective-dated revisions, permissions and audit.
   - Historical evaluations are preserved.
7. Prioritize the smallest complete safe release. It must be migration-free where feasible; any migration needs separate design and rehearsal approval.

## 2. What already satisfies them (no code needed)

- **R1, R2:** the attendance mode is resolved per assignment (Assignment → Position → Program → Organization policy binding), and the kiosk offers the union of the Person's actions. Confirming presence never reads or writes `timed_sessions` (ARCHITECTURE §6), so a TIMED duty stays open.
- **R6:** `rules.presence.windowBeforeMinutes` and `windowAfterMinutes` (0–720) are edited in the policy admin UI through effective-dated, scoped, audited policy revisions. Window bounds are inclusive. Each confirmation stores the window and policy revision it was judged under.
  - The documented default shown in the UI is now 30/10 (`ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS`).
  - The API never applies a default: the Owner enters 30/10 in the PRESENCE policy.

## 3. TIMED coverage (decisions approved 2027-01-01; Stage 1 implemented)

The Owner approved option A for D1–D6 on 2027-01-01, together with D7–D10 below. Coverage is a pure evaluation (`apps/api/src/attendance-presence/presence-coverage.ts`). It is computed on read and in the missed-confirmation job and never stored. No migration, worker, queue or Redis is added.

It is used in four places:

1. the missed-confirmation job (`presence-not-confirmed.job.ts`), which does not raise `PRESENCE_NOT_CONFIRMED` for a covered occurrence;
2. derivation (`deriveAndStore`), which re-raises the prompt when a correction, void or unresolved session removes coverage (`presence-prompts.ts`);
3. the kiosk choice list (`presenceChoices[].alreadyCovered`), which shows "Already covered by your clock-in. No need to confirm.";
4. the attendance day view (`presenceCoverage[]`), where the admin timeline distinguishes "Confirmed at kiosk" from "Covered by timed session (clocked in HH:MM, out HH:MM)", with the covering session as the reference.

Coverage creates no events, confirmations, sessions or hours, and it leaves derivation results and their hashes unchanged (D7). A presence _confirmation_ still never touches `timed_sessions`; only the _evaluation_ reads them. This amends ARCHITECTURE §6 and FUTURE-ROADMAP 4.2.

### 3.1 Rules as implemented

A TIMED session of the same Person covers a published PRESENCE occurrence with scheduled start _t_ and duty location _L_ only if all of these hold:

- **D1, interval (inclusive).** The session's clock-in is at or before _t_, and:
  - **CLOSED:** the clock-out is at or after _t_.
  - **OPEN (provisional):** _t_ is at or before now and at or before the session horizon (clock-in plus the maximum session length). It is shown as provisional until the session closes.
  - **UNRESOLVED (missing clock-out):** _t_ is at or before the session's **last recorded evidence**, meaning the latest of the clock-in and any break start or end, and at or before the horizon. The horizon is only a maximum, not evidence that the Person was there. So an unresolved session covers duties up to its last recorded action and never covers later ones. When the missing-clock-out job marks a session UNRESOLVED, the recompute it requests re-evaluates the Person's prompts, and later Salah duties get a prompt. A later clock-out or correction closes the session and restores coverage. Any prompt already raised stays OPEN for a reviewer to dismiss (D6).
  - **VOID:** never covers.
- **D2, breaks (Owner decision 2027-01-02).** The session is not on a recorded break at _t_. A break is **start-inclusive, end-exclusive**: the Person is on break iff break start ≤ _t_ < break end. A Person whose break ends exactly at the Salah start is back on duty and is covered if every other requirement holds. An open break (no end) that started at or before _t_ still prevents coverage.
  - **Automatically closed breaks (Owner decision 2027-01-02, final).** A break that ends only because the clock-out closed it (`session_breaks.auto_closed`; its end event is the session's CLOCK_OUT, not a BREAK_END, which the database enforces) still prevents coverage at the clock-out instant: the Person is on break iff break start ≤ _t_ ≤ clock-out. An explicit return exactly at _t_ is back on duty, also when the clock-out is at the same instant; a clock-out exactly at _t_ with no active break covers. The distinction uses only this persisted flag, never matching timestamps, and needs no migration. Kiosk, manual and accepted MISSING_PUNCH clock-outs set it, a corrected clock-out moves the auto-closed end with it, and adding an explicit break end clears it.
  - D6 re-raise judges a session with the breaks recorded when the prompt was closed: a break recorded later did not exist then, and an end recorded later (a backdated BREAK_END, or the clock-out that closed it) was not known, so the break was still open then. So a backdated clock-out that closes a break already open at the dismissal does not re-raise the prompt, while a backdated paper break and clock-out entered after a dismissal made while covered does (independent review of the auto-closed rule, High, fixed).
  - Break ends remain evidence for an unresolved session (D1) unchanged, and TIMED break deductions are not affected.
- **D3, location.** _L_ is set, and the kiosk device that recorded the session's clock-in has location _L_. An unknown duty location, a manual clock-in (no device) or another location means not covered.
- Coverage is evaluated against the duty's scheduled start, not against the window. A covered duty is never "confirmed": confirming it anyway is allowed and counted once (the one-live-confirmation index is unchanged).

**D3 relocation rule (no migration).** `PATCH /attendance/kiosks/:id`, the route the web Edit dialog uses, refuses to change a kiosk's work location once any attendance event was recorded on it: `409 CONFLICT`, "This kiosk has recorded attendance, so its work location cannot be changed. To move it, register a new kiosk at the new location and revoke this one." The check runs under the device row lock. An unused kiosk can still be moved, and the Edit dialog explains the rule. So history is never reinterpreted through a changed device location. A device relocated _before_ this release cannot be detected from data: check the `attendance.kiosk.updated` audit entries before activation (§5).

**Timetable location.** The Timetables review dialog has "Work location for new slots". It applies only to slots created in that save; existing slots are not reinterpreted. Salah slots created earlier without a location are never auto-covered until a schedule change gives them one.

**D5, windows.** Out-of-window confirmations are recorded and flagged, not refused. The window (initially 30 before and 10 after) is edited in Attendance → Policies. Each occurrence is judged under the policy revision in force for it.

**D6, prompts (migration-free).** Coverage never closes a prompt automatically. Reviewers dismiss obsolete prompts. When coverage is later removed from a duty whose prompt was already resolved or dismissed, a new prompt is raised with the chained key `<base>:R:<previous id>`, because the original dedupe key stays reserved (AI9). The details carry `cause: TIMED_COVERAGE_REMOVED`. Re-evaluation happens after the window has closed, for duties after the job's activation boundary, when no live confirmation exists and some timed session of the Person started at or before the duty's start and could have reached it (its clock-out or, if later, its horizon). So Imam-only Persons are unaffected. The job's watermark is not required: the job commits each Person-day before it advances the watermark for a chunk, and a recompute in between must not lose the prompt (review M2). The job and the derivation share the dedupe key. Coverage counts as removed when a session that covered the duty at the reviewer's decision was later voided, became unresolved, or was **closed in place before the start** (a backdated manual clock-out or an accepted missing punch on an OPEN session, review H1). The session's state at the decision comes from its recorded clock-out instant, and its breaks as recorded then (the end event's `received_at`).

**D7–D9.** Coverage adds no hours (see D7 above). D8 and D9 make it an attendance record only; pay stays in Phase 6.

**D10, reviewers.** No code change was needed. `PRESENCE_NOT_CONFIRMED` is owned by the Imam assignment's program. A custom role granted at PROGRAM scope for the masjid program, with `workforce.read`, `attendance.read` and `attendance.manage`, lets the masjid program manager see the prompt and resolve or dismiss it. Owner/Admin (ORGANIZATION scope) keep oversight. Self-review is refused. A manager of another program gets the generic 404. In the day view, the program manager receives the CLIPPED form, in which the covering session's times are withheld.

## 4. Test matrix (synthetic Persons only; run locally)

Unit (`presence-coverage.spec.ts`): inclusive bounds; open and provisional sessions; an unresolved session limited to its last evidence; void; breaks (start-inclusive, end-exclusive, with each boundary ±1 ms and ±1 minute, open breaks, and an unresolved session whose last evidence is a break ending exactly at the start; auto-closed breaks: closed by the clock-out exactly at the start, explicit return and clock-out at the same instant, a clock-out with no break, D6 judged with the breaks recorded at the dismissal); same, other and unknown locations; multiple sessions; coverage removal since a prompt closed; a DST day.

Integration (`test/attendance-presence-coverage.int-spec.ts`):

| Scenario                                                                                                                                                                                                                                                                                                                                                                                                                        | Decision              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Mixed Person clocked in at the Salah location: covered and provisional while open, no prompt, session open; same hours as a control Person                                                                                                                                                                                                                                                                                      | D1, D7                |
| Clock-out exactly at the Salah start covers (inclusive)                                                                                                                                                                                                                                                                                                                                                                         | D1                    |
| Window 30/10 revised to 20/15 from a future date; each occurrence judged under its own revision                                                                                                                                                                                                                                                                                                                                 | D5                    |
| On break at the start; clocked in at another location; manual clock-in; duty without a location: none covers                                                                                                                                                                                                                                                                                                                    | D2, D3                |
| Break boundary (unit and integration): ends 1 minute before the start, or exactly at it: covered; ends 1 minute after, or starts exactly at the start: not covered, prompt raised; starts 1 minute after: covered                                                                                                                                                                                                               | D2 (2027-01-02)       |
| Open break at the start: not covered, prompt raised; the break end later corrected to exactly the start: covered, the obsolete prompt stays OPEN for review                                                                                                                                                                                                                                                                     | D2, D6                |
| Break-end corrections across the start: start − 5 → start + 5 removes coverage and raises the prompt once; start + 5 → start − 5 covers (prompt stays for review), and moving it back after a dismissal raises it once more under a chained key; repeat recomputes add nothing                                                                                                                                                  | D2, D6                |
| Missing clock-out: an earlier duty stays covered, a later one is prompted; a manual clock-out restores coverage and the prompt stays OPEN                                                                                                                                                                                                                                                                                       | D1, D6                |
| Clock-in corrected after the start: prompt raised; corrected back: covered; dismissed by the masjid manager; removed again: chained re-raise                                                                                                                                                                                                                                                                                    | D1, D6, D10           |
| Backdated manual clock-out closes an open (provisionally covering) session before the start: prompt raised once, not duplicated by the job (review H1)                                                                                                                                                                                                                                                                          | D1, D6                |
| Recompute between the job's Person-day commit and its watermark advance raises the prompt; the watermark then moves past the window close and the job never revisits it: still exactly one prompt (review M2)                                                                                                                                                                                                                   | D1, D6                |
| Prompt dismissed while an open session covered it (fixture: raised under the job's key; no API path creates that pre-state), then a backdated clock-out before the start: raised once more under the chained key, once (review H1)                                                                                                                                                                                              | D1, D6                |
| Auto-closed break (kiosk clock-outs corrected to exactly the start): break from 13:00 closed by the clock-out at 13:15: not covered, prompt raised; explicit return at 13:15 with the clock-out at 13:15 or 16:00, or a clock-out at 13:15 with no break: covered, no prompt                                                                                                                                                    | D2 (2027-01-02 final) |
| Supervisor-entered backdated clock-outs: provisional coverage at the window close; a paper break from 13:00 and clock-out at 13:15 removes it and raises the prompt once (repeat recomputes add nothing; after a dismissal, moving the clock-out to 13:20 and back raises nothing); an explicit return at 13:15 (same-instant manual clock-out refused, 409 ATTENDANCE_CHRONOLOGY) or a clock-out at 13:15 alone keeps coverage | D2, D6                |
| Prompt dismissed during an open break; a backdated clock-out at 13:15 or 13:10 closes the break: not covered, not re-raised                                                                                                                                                                                                                                                                                                     | D2, D6                |
| Accepted MISSING_PUNCH clock-out on an UNRESOLVED session before the start: not reachable as a coverage removal (an unresolved session covers only up to its last evidence, and the clock-out may not precede any break); no test                                                                                                                                                                                               | D1                    |
| Unit: a session closed in place after a reviewer's decision is a coverage removal; already closed before the decision is not (review H1)                                                                                                                                                                                                                                                                                        | D6                    |
| Review L6 (not reproducible): the server never reinstates a cancelled slot (read and save skip CANCELLED slots), so a re-added cell is a new slot and takes the chosen location (web unit `cellLocation`)                                                                                                                                                                                                                       | D3                    |
| Voided clock-in: prompt raised                                                                                                                                                                                                                                                                                                                                                                                                  | D1                    |
| Confirming while covered: one live confirmation, counted once, session unchanged                                                                                                                                                                                                                                                                                                                                                | D4                    |
| Masjid manager sees CLIPPED coverage and dismisses; school manager gets 404                                                                                                                                                                                                                                                                                                                                                     | D10                   |
| Kiosk relocation refused after use (409 with the message); same location allowed; unused kiosk movable                                                                                                                                                                                                                                                                                                                          | D3                    |

Browser end-to-end (`apps/web/e2e/imam-presence.e2e.ts`, real API and production web build, with axe checks; fixture policy `PRESENCE_30_10` in `e2e/support/timed-policy.ts`):

| Scenario                                                                                                                                    | Decision |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Kiosk: before the Salah start the duty is offered, not covered; after it, the clock-in at the hall shows "Already covered by your clock-in" | D1, D4   |
| Kiosk: an Imam-only Person sees no indicator and confirms Dhuhr directly; coverage writes no confirmation                                   | D4, D7   |
| Admin day view: "Covered by timed session (clocked in …)", provisional while open, distinct from "Confirmed at kiosk"                       | D1, D6   |
| Kiosk Edit dialog: moving a used kiosk to another location is refused with the message; the location is unchanged                           | D3       |
| Timetable: "Work location for new slots" is sent only for new cells; an existing slot keeps no location                                     | D3       |

The full API integration suite (including every existing attendance, kiosk and scheduling suite) and the affected existing browser suites were rerun locally for regressions.

Known limitation (pre-existing, not changed here): D6 re-raise considers only sessions whose state changed since the prompt was closed (voided, became UNRESOLVED, or closed in place). A backdated paper break over the start entered while the session is still OPEN, after a dismissal, removes coverage without re-raising until the session is closed or corrected. The case where a dismissal is made while an OPEN session covers could not be reached through the current kiosk, manual and correction APIs in integration tests (an open session cannot be corrected, and kiosk events are stamped in real time); it is covered by unit tests.

## 5. Activation runbook (each step needs Owner authorization; none performed)

1. Privacy and security re-review of the Imam data flows: presence confirmations, the kiosk presence screen, coverage display.
2. Merge the coverage PR, and deploy by exact SHA (the Owner runs the deploy).
3. In the policy admin UI, create a PRESENCE policy with method KIOSK, window 30 before and 10 after, and the not-confirmed prompt on. Bind it at POSITION (Imam), or at ASSIGNMENT for individuals, **effective from tomorrow or later**.
   - The missed-confirmation job is already running and acts as soon as a PRESENCE binding takes effect. Timetables must be published before then.
4. Enable the Presence action on the kiosk devices that serve the prayer locations.
5. Enter and publish the Salah timetables (series, location, holders).
6. Check the `attendance.kiosk.updated` audit history of every kiosk for earlier work-location changes, because coverage uses the clock-in device's current location. A moved kiosk must be replaced by a new registration before activation.
7. For mixed Persons, create STANDING overlap authorizations between the TIMED duty and the Salah duty. Otherwise publication refuses the overlap.
8. Run an acceptance test on a kiosk tablet with a synthetic Person: confirm, miss, cover, correct.
9. Monitor the first week: prompts raised, prompts dismissed, coverage shown. Adjust the window in the policy UI if needed (effective-dated).

Limitations of Stage 1:

- The API and web must be deployed together, because `alreadyCovered` is a required field in the strict kiosk contract. Kiosk tablets must reload after the deploy.
- Timesheet and period views do not show coverage yet (day view only).
- The day view computes coverage on each read, which adds a few bounded queries.

Rollback: end the PRESENCE binding (effective-dated) and disable the kiosk Presence action. Recorded confirmations stay in the history.

## 6. Contradictions this exception resolves (recorded for the Owner)

- **P4-D11, ARCHITECTURE §6 and the provisioning worksheet §2.4:** the window after the start changes from 60 to 10 minutes (amended here).
- **ARCHITECTURE §6 and FUTURE-ROADMAP 4.2:** previously, TIMED never satisfied presence. Now (D1–D3, approved 2027-01-01), a covering TIMED session at the same location satisfies it, by evaluation only.
- **Provisioning worksheet §11.4:** Imams were set up as TIMED under the organization default. PRESENCE must instead be bound at POSITION or ASSIGNMENT.
- **FUTURE-ROADMAP:** PRESENCE activation after Phase 4 closure is superseded by this exception.
