# Imam PRESENCE attendance: urgent cross-phase exception

Status: **draft decision record**. Owner instruction of 2027-01-01. Nothing here activates PRESENCE in production. Activation and deployment need separate Owner authorization (§5).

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

## 3. What is new: the TIMED coverage rule (awaiting Owner decisions)

A pure function decides whether a published PRESENCE occurrence is covered by one of the Person's TIMED sessions. It is used in four places:

1. the missed-confirmation job, which does not raise "presence not confirmed" for a covered occurrence;
2. derivation after a correction, void or recalculation, which re-raises the prompt when coverage is removed;
3. the kiosk choice list, which shows a covered duty as covered;
4. the day view and timesheet, which show "covered by timed session", computed on read.

It creates no events, confirmations, sessions or hours (R4). This amends ARCHITECTURE §6 and FUTURE-ROADMAP 4.2, which said a TIMED session never satisfies presence. A presence _confirmation_ still never touches `timed_sessions`; only the _evaluation_ reads them.

**Decisions needed before it is built** (recommendations in brackets; see the Owner's assessment for detail):

| #   | Question                                                                         | Recommendation                                                                                             |
| --- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | What "covers the scheduled Salah time" means, and whether an open session counts | In progress at the scheduled start instant; open sessions count, re-checked at clock-out and on correction |
| 2   | Does a session on break cover it?                                                | No                                                                                                         |
| 3   | Same location, and what happens if a location is unknown                         | Clock-in kiosk device location equals the occurrence location; unknown means not covered                   |
| 4   | Kiosk display of a covered duty                                                  | Show it as covered; confirming is still allowed and counted once                                           |
| 5   | Missed presence: blocking or not                                                 | Non-blocking (REVIEW)                                                                                      |
| 6   | Prompts raised before coverage appears                                           | Reviewer dismisses them (migration-free), or approve M1                                                    |
| 7   | Dual-role Imams                                                                  | Two assignments (no migration), or approve M3                                                              |
| 8   | Imam-only Persons lose kiosk clock-in on PRESENCE                                | Confirm that this is intended                                                                              |
| 9   | Pay                                                                              | Attendance record only; pay stays in Phase 6                                                               |
| 10  | Who dismisses or approves Imam presence exceptions                               | Owner to name the role                                                                                     |

**Optional migrations** (each needs separate design and rehearsal approval; none is in the minimum release):

- **M1:** a closing reason so that coverage closes stale prompts.
- **M2:** stored coverage counts.
- **M3:** a per-duty mode within one assignment.
- **M4:** a location on timed sessions.

## 4. Test scenarios (synthetic Persons only)

- **Imam-only Person (PRESENCE):** confirmations at −30 min (inside), +10 min (inside), −31 min and +11 min (flagged outside); an unscheduled confirmation (flagged); a missed occurrence (prompt after the window closes).
- **Teacher (TIMED only):** unchanged behaviour; no presence prompts.
- **Mixed Person (teacher TIMED assignment + Imam PRESENCE assignment):**
  - clocked in at the Salah location across the Salah start: covered, no prompt, no extra hours, the session stays open;
  - clocked in at another location: not covered, prompt;
  - on break at the start: not covered (decision 2);
  - clock-in corrected to after the start: coverage removed, prompt re-raised;
  - session voided: prompt re-raised;
  - confirms while covered: one live confirmation, counted once, session unchanged.
- **Window edit:** the Owner changes 30/10 to 20/15 effective from a future date. Confirmations before that date keep 30/10 and their original status; later ones use 20/15. The change is audited.
- **DST days** (Toronto, March and November) for windows and coverage instants.

## 5. Activation runbook (each step needs Owner authorization; none performed)

1. Privacy and security re-review of the Imam data flows: presence confirmations, the kiosk presence screen, coverage display.
2. Merge the coverage PR, and deploy by exact SHA (the Owner runs the deploy).
3. In the policy admin UI, create a PRESENCE policy with method KIOSK, window 30 before and 10 after, and the not-confirmed prompt on. Bind it at POSITION (Imam), or at ASSIGNMENT for individuals, **effective from tomorrow or later**.
   - The missed-confirmation job is already running and acts as soon as a PRESENCE binding takes effect. Timetables must be published before then.
4. Enable the Presence action on the kiosk devices that serve the prayer locations.
5. Enter and publish the Salah timetables (series, location, holders).
6. For mixed Persons, create STANDING overlap authorizations between the TIMED duty and the Salah duty. Otherwise publication refuses the overlap.
7. Run an acceptance test on a kiosk tablet with a synthetic Person: confirm, miss, cover, correct.
8. Monitor the first week: prompts raised, prompts dismissed, coverage shown. Adjust the window in the policy UI if needed (effective-dated).

Rollback: end the PRESENCE binding (effective-dated) and disable the kiosk Presence action. Recorded confirmations stay in the history.

## 6. Contradictions this exception resolves (recorded for the Owner)

- **P4-D11, ARCHITECTURE §6 and the provisioning worksheet §2.4:** the window after the start changes from 60 to 10 minutes (amended here).
- **ARCHITECTURE §6 and FUTURE-ROADMAP 4.2:** previously, TIMED never satisfied presence. Once decisions 1–4 are made, a covering TIMED session satisfies it at the same location.
- **Provisioning worksheet §11.4:** Imams were set up as TIMED under the organization default. PRESENCE must instead be bound at POSITION or ASSIGNMENT.
- **FUTURE-ROADMAP:** PRESENCE activation after Phase 4 closure is superseded by this exception.
