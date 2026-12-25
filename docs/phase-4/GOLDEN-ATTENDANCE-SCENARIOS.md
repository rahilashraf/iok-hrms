# Golden attendance scenarios (hand-calculated worksheet)

**Purpose.** The calculation-correctness check of the initial deployment plan (INITIAL-DEPLOYMENT-PLAN §6.2): synthetic person-days whose expected results are worked out **by hand from the policy documents**, never from the derivation code. The automated test `apps/api/test/golden-attendance.int-spec.ts` builds every scenario through the real API and compares the system's results with the numbers below.

**How the numbers were produced.** Every expected value in §3 was written in this worksheet before the test was run, from the scenario inputs and the documents cited. When the system disagrees with a value here, the value is not changed to match: it is re-derived from the documents, and either reported as a suspected defect or, if the hand calculation was wrong, corrected with an entry in §4.

**Checking it.** Every figure can be rechecked with a calculator: subtract clock times, add and subtract minutes. All people, programs and times are synthetic.

## 1. Rules used (with sources)

| #   | Rule                                                                                                                                                                                                                                                   | Source                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| R1  | A duration is the end instant minus the start instant (real elapsed time). Across a daylight-saving change, a session is 1 h shorter (spring) or longer (autumn) than its wall-clock span.                                                             | ARCHITECTURE §4.4; Phase 3 ARCHITECTURE (duration row)    |
| R2  | **Physical time** = the total length of the day's **closed** sessions. An open or unresolved session has no end: it counts nothing and makes the day PROVISIONAL. A session belongs to the date it starts.                                             | ARCHITECTURE §4.1, §7.2; BATCH-4.5A-NOTES §3              |
| R3  | **Net unique worked time** = physical time minus the break time that is **unpaid under every assignment it overlaps**. Subtracted once, at Person level.                                                                                               | ARCHITECTURE §5, §7.2; BATCH-4.5A-NOTES §3                |
| R4  | A break is paid or unpaid according to the policy of the assignment whose duty it falls in. A break that crosses from one duty into another is split at the boundary.                                                                                  | ARCHITECTURE §5; P4-D14; P4-D29                           |
| R5  | A break inside two overlapping duties with different classifications is **MIXED**: it is not subtracted from net unique time, and it is subtracted only from the attribution under which it is unpaid.                                                 | ARCHITECTURE §5; BATCH-4.5A-NOTES §3                      |
| R6  | **Attributed time** of an assignment = (its published duty ∩ the sessions) minus the break time unpaid under that assignment. Attributions of overlapping assignments may add up to more than unique time.                                             | ARCHITECTURE §7.2 (worked example); BATCH-4.5A-NOTES §3   |
| R7  | **Unscheduled time** = session time outside every published TIMED duty. It is never attributed, gets an `UNSCHEDULED_ATTENDANCE` exception (BLOCKS_APPROVAL), one per unscheduled interval.                                                            | ARCHITECTURE §7.2 item 5, §7.3, §8; P4-D13; P4-D15        |
| R8  | Early arrival and late departure are unscheduled time (R7), never attributed automatically.                                                                                                                                                            | P4-D13; ARCHITECTURE §7.3                                 |
| R9  | `LATE_START` / `EARLY_DEPARTURE` are raised only when lateness / early leaving is **beyond** the policy grace. INFO severity: they never change durations and never block approval.                                                                    | P4-D13; ARCHITECTURE §8; ATTENDANCE-POLICY-ENGINE §2      |
| R10 | No rounding.                                                                                                                                                                                                                                           | P4-D13                                                    |
| R11 | A session open past the maximum length (16 h) becomes UNRESOLVED with `MISSING_CLOCK_OUT` (BLOCKS_APPROVAL). No end time is invented. An administrator's later CLOCK_OUT closes it; the exception stays OPEN.                                          | P4-D12; ARCHITECTURE §4.2, §8; BATCH-4.3B (4.3B-D1, D2)   |
| R12 | A correction or void appends a new event. The original event row is never changed or deleted. Voiding a BREAK_START also voids its BREAK_END.                                                                                                          | ARCHITECTURE §3.2a, §9; API-CONTRACTS §5                  |
| R13 | Overlapping duties of one Person with an overlap authorization in force are `AUTHORIZED`; the overlap is counted once in unique time; each assignment keeps its attribution.                                                                           | ARCHITECTURE §7.2 item 4; CLAUDE.md                       |
| R14 | Policy precedence: ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION; the most specific binding wins entirely. Session-wide rules (maximum length) come from the ORGANIZATION policy.                                                                     | ATTENDANCE-POLICY-ENGINE §3, §4; P4-D1; P4-D29            |
| R15 | A policy change for past dates is a recalculation: a new revision effective on the past date; evidence untouched; a changed day loses its approval (back to PENDING), never silently re-approved.                                                      | ATTENDANCE-POLICY-ENGINE §6; API-CONTRACTS §10.1          |
| R16 | A Person-level blocking exception (for example `UNSCHEDULED_ATTENDANCE`, `MISSING_CLOCK_OUT`) blocks approval of every assignment-day on its date. An author of MANUAL evidence cannot approve the day without an ORGANIZATION override with a reason. | BATCH-4.6B-NOTES (blockers, separation of duties); P4-D28 |

## 2. Common setup

- **Organization time zone:** America/Toronto. In 2027, clocks spring forward on **Sunday 14 March 2027 at 02:00 EST → 03:00 EDT**. Before that instant Toronto is UTC−5 (EST); after it, UTC−4 (EDT).
- **Programs** (both under IOK Foundation as legal employer): **IOK Foundation** and **IOK Islamic School**. Adults only, TIMED only, all employment engagements.
- **Policies** (synthetic values chosen for the test, **not** IOK's policy values, which remain an Owner decision, PENDING):

| Policy                  | Bound to                                     | Breaks | Late grace | Early-departure grace | Session rules                                          |
| ----------------------- | -------------------------------------------- | ------ | ---------- | --------------------- | ------------------------------------------------------ |
| Golden ORG              | ORGANIZATION (so: every IOK Foundation duty) | UNPAID | 5 min      | 5 min                 | max 16 h, no long-session threshold, no required break |
| Golden School           | PROGRAM IOK Islamic School                   | PAID   | 5 min      | 5 min                 | same                                                   |
| Golden School override  | ASSIGNMENT (P7c's School assignment only)    | UNPAID | 5 min      | 5 min                 | same                                                   |
| Golden recalculation v1 | ASSIGNMENT (P9's Foundation assignment only) | UNPAID | 5 min      | 5 min                 | same                                                   |
| Golden recalculation v2 | same; recalculation effective 2027-03-03     | PAID   | 15 min     | 15 min                | same (a recalculation cannot change them)              |

Every policy: kiosk and manual recording, kiosk CLOCK and BREAK, no rounding, approval required. All take effect 2027-03-02 (created 2027-03-01: the earliest allowed date is tomorrow, P4-D34).

- **Evidence:** kiosk punches at the stated wall-clock times (the server clock is set to the exact instant; several people may punch in the same minute), except S6 (manual entry) and the administrator's closing punch in S4.
- **Two installations:** S1–S4 and S6–S10 run in one synthetic installation whose clock follows the 2027 dates above. S5 runs in a second one anchored to the real date (see S5).
- **Notation:** `[09:00, 17:00)` means from 09:00 up to, not including, 17:00. Minutes are elapsed minutes.

## 3. Scenarios

### S1 — Normal day

- **Who / date:** P1, one IOK Foundation assignment; Tuesday 2027-03-02 (EST).
- **Duty:** 09:00–17:00. **Kiosk:** clock in 09:00, break 12:00–12:30, clock out 17:00.

| Step | Calculation                                                        | Result        |
| ---- | ------------------------------------------------------------------ | ------------- |
| 1    | Physical = 17:00 − 09:00 (R1, R2)                                  | 480 min       |
| 2    | Break 12:30 − 12:00, inside the Foundation duty, UNPAID (R4)       | 30 min unpaid |
| 3    | Net unique = 480 − 30 (R3)                                         | 450 min       |
| 4    | Foundation attributed = duty ∩ session [09:00,17:00) 480 − 30 (R6) | 450 min       |
| 5    | Scheduled: unique 480, Foundation 480; unscheduled 0               |               |
| 6    | Late 0 ≤ 5, early 0 ≤ 5: no LATE_START / EARLY_DEPARTURE (R9)      | no exception  |

**Expected:** physical 480, net 450, breaks unpaid 30 / paid 0 / mixed 0, Foundation attributed 450, no exceptions; an approver who is not the employee approves it (APPROVED, settled).

### S2 — Paid and unpaid breaks, no double deduction

- **Who / date:** P2, an IOK Foundation assignment and an IOK Islamic School assignment; Wednesday 2027-03-03.
- **Duties:** Foundation 08:00–12:00; School 12:00–16:00 (adjacent, not overlapping).
- **Kiosk:** clock in 08:00; breaks 09:30–09:45, 11:50–12:10, 14:00–14:15; clock out 16:00.

| Step | Calculation                                                                            | Result              |
| ---- | -------------------------------------------------------------------------------------- | ------------------- |
| 1    | Physical = 16:00 − 08:00                                                               | 480                 |
| 2    | 09:30–09:45 in Foundation duty → UNPAID                                                | 15 unpaid           |
| 3    | 11:50–12:10 crosses 12:00 (R4): 11:50–12:00 Foundation UNPAID; 12:00–12:10 School PAID | 10 unpaid + 10 paid |
| 4    | 14:00–14:15 in School duty → PAID                                                      | 15 paid             |
| 5    | Person: unpaid 15 + 10 = 25; paid 10 + 15 = 25; mixed 0                                |                     |
| 6    | Net unique = 480 − 25 (paid time is not deducted)                                      | 455                 |
| 7    | Foundation attributed = 240 − 25                                                       | 215                 |
| 8    | School attributed = 240 − 0 (its 25 min of breaks are paid)                            | 240                 |
| 9    | Check: 215 + 240 = 455 = net unique (the duties do not overlap)                        |                     |

**Expected:** physical 480, net 455, breaks unpaid 25 / paid 25 / mixed 0; Foundation attributed 215 (unpaid break 25, paid 0); School attributed 240 (paid break 25, unpaid 0); scheduled unique 480 (240 + 240); no exceptions.

### S3a — Early arrival and late departure

- **Who / date:** P3, IOK Foundation; Thursday 2027-03-04. **Duty:** 09:00–17:00. **Kiosk:** in 08:40, out 17:25, no break.

| Step | Calculation                                               | Result |
| ---- | --------------------------------------------------------- | ------ |
| 1    | Physical = 17:25 − 08:40 = 8 h 45 min                     | 525    |
| 2    | Attributed = duty ∩ session = [09:00,17:00)               | 480    |
| 3    | Unscheduled (R7, R8): [08:40,09:00) 20 + [17:00,17:25) 25 | 45     |
| 4    | Check: 480 + 45 = 525                                     |        |
| 5    | Net unique = 525 (no break)                               | 525    |

**Expected:** physical 525, net 525, Foundation attributed 480, unscheduled 45; two OPEN `UNSCHEDULED_ATTENDANCE` (BLOCKS_APPROVAL) for 08:40–09:00 and 17:00–17:25; no LATE_START or EARLY_DEPARTURE; approving the Foundation day is refused `BLOCKING_EXCEPTIONS` (R16).

### S3b — Grace boundaries (late within grace, early beyond grace)

- **Who / date:** P3b, IOK Foundation; 2027-03-04. **Duty:** 09:00–17:00. **Kiosk:** in 09:04, out 16:48.

| Step | Calculation                                                     | Result |
| ---- | --------------------------------------------------------------- | ------ |
| 1    | Physical = 16:48 − 09:04 = 7 h 44 min                           | 464    |
| 2    | Attributed = [09:04,16:48)                                      | 464    |
| 3    | Late 4 min ≤ grace 5 → no LATE_START (R9)                       |        |
| 4    | Early 17:00 − 16:48 = 12 min > grace 5 → EARLY_DEPARTURE (INFO) |        |

**Expected:** physical 464, net 464, attributed 464, scheduled 480, unscheduled 0; exactly one OPEN exception, `EARLY_DEPARTURE` (INFO); approval succeeds (INFO never blocks).

### S4 — Missing clock-out (flagged, not guessed)

- **Who / date:** P4, IOK Foundation; Friday 2027-03-05. **Duty:** 09:00–17:00. **Kiosk:** in 09:00; no clock-out.

| Stage | When                                                  | Expected                                                                                                                                                       |
| ----- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | 2027-03-05 18:00, after the jobs run                  | session OPEN, no end; physical 0 (R2); day PROVISIONAL; no allocation; no exception yet (16 h not reached)                                                     |
| B     | 2027-03-06 01:30 (16 h = 01:00 has passed)            | session UNRESOLVED, end still empty (R11); physical 0; no allocation; one OPEN `MISSING_CLOCK_OUT` (BLOCKS_APPROVAL); no LATE_START / EARLY_DEPARTURE invented |
| C     | An administrator records CLOCK_OUT 17:00 (2027-03-05) | session CLOSED 09:00–17:00; physical 480, net 480, attributed 480; `MISSING_CLOCK_OUT` still OPEN (it is resolved by a reviewer, not by the entry)             |

### S5 — A correction and a void

- **Who / date:** P5, IOK Foundation; a recent date **D**, three days before the test run (see the note below). **Duty:** 09:00–17:00.
- **Why a recent real date:** corrections and voids are stamped by the database clock (ARCHITECTURE §3.3), and the database refuses a corrected time that is not in its past. The automated test therefore runs S5 on its own synthetic installation, three days before the real date of the run, instead of on Monday 2027-03-08 as first written here. The times and every expected value are unchanged (Toronto has no DST change in daytime hours).
- **Kiosk:** in 09:20 (the employee actually arrived 09:00 but punched late); break 12:00–12:30; an accidental break 14:00–14:02; out 17:00.

**Before the changes:**

| Step | Calculation                                | Result |
| ---- | ------------------------------------------ | ------ |
| 1    | Physical = 17:00 − 09:20                   | 460    |
| 2    | Unpaid breaks 30 + 2                       | 32     |
| 3    | Net = 460 − 32; Foundation attributed same | 428    |
| 4    | Late 20 min > 5 → LATE_START (INFO)        |        |

**Changes (administrator, same evening):** correct the CLOCK_IN to 09:00; void the 14:00 BREAK_START (which also voids its 14:02 BREAK_END, R12).

**After the changes:**

| Step | Calculation                                          | Result |
| ---- | ---------------------------------------------------- | ------ |
| 1    | Physical = 17:00 − 09:00                             | 480    |
| 2    | Unpaid break 30 (the 2-minute break is void)         | 30     |
| 3    | Net = 450; Foundation attributed 450                 | 450    |
| 4    | Late 0 → the LATE_START no longer applies (not OPEN) |        |

**Raw evidence (R12):** the six original kiosk rows are unchanged (the CLOCK_IN row still says 09:20; the 14:00 and 14:02 rows still exist); exactly three rows are added: a CORRECTION (pointing at the CLOCK_IN, corrected time 09:00) and one VOID for each event of the voided break pair (one pointing at the 14:00 BREAK_START, one at the 14:02 BREAK_END). The event history shows the CLOCK_IN effective at 09:00 and both break events voided. (Corrected on 2026-12-25, see §4: first written as "two rows".)

### S6 — Manual entry

- **Who / date:** P6, IOK Foundation; Tuesday 2027-03-09. **Duty:** 08:00–16:00. The kiosk was not used; the administrator records the day at 18:00 from the supervisor's confirmation: in 08:00, break 12:00–12:30, out 16:00 (each with a reason).

| Step | Calculation                | Result |
| ---- | -------------------------- | ------ |
| 1    | Physical = 16:00 − 08:00   | 480    |
| 2    | Unpaid break               | 30     |
| 3    | Net, Foundation attributed | 450    |

**Expected:** as computed, no exceptions; the four events have source MANUAL, the administrator as actor, the asserted times as `occurredAt` and 18:00 as `receivedAt`. The administrator who entered them cannot approve the day without the ORGANIZATION override (`SEPARATION_OF_DUTIES`); with the override and a reason it is APPROVED (R16).

### S7 — Overlapping authorized assignments in both Programs

- **Date:** Wednesday 2027-03-10. **Duties for each Person:** IOK Islamic School 08:30–15:30 and IOK Foundation 11:00–13:00, with a STANDING overlap authorization for the pair. **Kiosk:** in 08:30, out 15:30. (This is the approved worked example of ARCHITECTURE §7.2 with Foundation in place of Hifdh.)

| Person | Break       | School policy for this Person     | Physical | Break class (R4, R5)                                  | Net unique     | School attributed   | Foundation attributed           |
| ------ | ----------- | --------------------------------- | -------- | ----------------------------------------------------- | -------------- | ------------------- | ------------------------------- |
| P7a    | none        | PAID (program)                    | 420      | —                                                     | 420            | 420                 | 120                             |
| P7b    | 12:00–12:30 | PAID (program)                    | 420      | MIXED 30 (paid under School, unpaid under Foundation) | 420            | 420 (paid break 30) | 120 − 30 = 90 (unpaid break 30) |
| P7c    | 12:00–12:30 | UNPAID (assignment override, R14) | 420      | UNPAID 30 under both                                  | 420 − 30 = 390 | 420 − 30 = 390      | 120 − 30 = 90                   |

- Physical time is counted once: 08:30–15:30 = 420, although the attributions add up to 540 (P7a).
- Scheduled: unique 420 (the union 08:30–15:30); School 420; Foundation 120.
- P7a allocation pieces: School 08:30–11:00 (no overlap), 11:00–13:00 (AUTHORIZED), 13:00–15:30 (no overlap); Foundation 11:00–13:00 (AUTHORIZED).
- No exceptions for any of the three.
- P7c reproduces the approved example: net unique 6.5 h, School 6.5 h, Foundation 1.5 h; the break is subtracted once from unique time and from each attribution it overlaps.

### S8 — Unscheduled punch (flagged, not guessed)

- **Who / date:** P8, IOK Foundation; Thursday 2027-03-11. **Duty:** 09:00–12:00 only. **Kiosk:** in 09:00, out 12:00; in again 13:00, out 15:00 (no duty in the afternoon).

| Step | Calculation                                                                                                           | Result |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ------ |
| 1    | Physical = 180 + 120                                                                                                  | 300    |
| 2    | Foundation attributed = [09:00,12:00)                                                                                 | 180    |
| 3    | Unscheduled = [13:00,15:00) (R7); not given to the Foundation assignment (only one candidate, but nothing is guessed) | 120    |
| 4    | Net unique = 300 (no break)                                                                                           | 300    |

**Expected:** physical 300, net 300, attributed 180, unscheduled 120; an UNSCHEDULED piece 13:00–15:00 with no assignment; one OPEN `UNSCHEDULED_ATTENDANCE` (BLOCKS_APPROVAL) for 13:00–15:00; approving the Foundation morning is refused `BLOCKING_EXCEPTIONS` until a reviewer acts (R16).

### S9 — Policy-version change followed by recalculation

- **Who / date:** P9, IOK Foundation, policy "Golden recalculation" bound to the assignment; Wednesday 2027-03-03. **Duty:** 09:00–17:00. **Kiosk:** in 09:10, break 12:00–12:30, out 17:00.

**Under v1 (UNPAID, grace 5):**

| Step | Calculation                                         | Result   |
| ---- | --------------------------------------------------- | -------- |
| 1    | Physical = 17:00 − 09:10                            | 470      |
| 2    | Unpaid break                                        | 30       |
| 3    | Net, attributed = 470 − 30                          | 440      |
| 4    | Late 10 > 5 → LATE_START (INFO)                     |          |
| 5    | Approved by the administrator (INFO does not block) | APPROVED |

**Recalculation on 2027-03-15 (EDT):** v2 effective 2027-03-03 — breaks PAID, grace 15/15 (same mode and session rules, R15).

| Step | Calculation                                                 | Result |
| ---- | ----------------------------------------------------------- | ------ |
| 1    | Physical unchanged (evidence untouched)                     | 470    |
| 2    | The break is now PAID: unpaid 0, paid 30                    |        |
| 3    | Net, attributed = 470 − 0                                   | 470    |
| 4    | Late 10 ≤ 15 → the LATE_START no longer applies             |        |
| 5    | The changed day's approval returns to PENDING (not settled) |        |

**Preview counts (estimates, API-CONTRACTS §10.1):** changed Person-days 1, changed assignment-days 1, approvals invalidated 1 approved / 0 rejected, exceptions raised 0, superseded 1 (the LATE_START). The policy keeps both revisions: 2027-03-02 resolves to v1, 2027-03-03 to v2.

### S10 — A day spanning the America/Toronto DST change

- **Who / date:** P10, IOK Foundation; overnight duty Saturday 2027-03-13 22:00 → Sunday 2027-03-14 06:00 (ends the next day).
- **Kiosk:** in 22:00 (EST), break 00:30–01:00 (EST), out 06:00 (EDT).

| Step | Calculation                                                                                | Result |
| ---- | ------------------------------------------------------------------------------------------ | ------ |
| 1    | 22:00 EST = 03:00 UTC (14 Mar); 06:00 EDT = 10:00 UTC (14 Mar)                             |        |
| 2    | Physical = 10:00 − 03:00 UTC (R1). The wall clock shows 8 h, but 02:00–03:00 did not exist | 420    |
| 3    | Break 00:30–01:00 EST = 05:30–06:00 UTC, UNPAID                                            | 30     |
| 4    | Net = 420 − 30; Foundation attributed the same                                             | 390    |
| 5    | Scheduled (the duty is also 7 h on this night, Phase 3 ARCHITECTURE)                       | 420    |

**Expected:** the session and its allocation belong to 2027-03-13 (the date it starts); physical 420, net 390, attributed 390, scheduled 420; no exceptions. A wall-clock calculation would wrongly give 480 − 30 = 450.

## 4. Corrections to this worksheet

Any correction of a hand calculation is recorded here with the reason; an expectation is never changed only because the system disagrees.

| Date       | Scenario | First written                                  | Corrected to                                                                  | Reason (documents)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | -------- | ---------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-25 | S5       | Two appended rows: one CORRECTION and one VOID | Three appended rows: one CORRECTION and two VOIDs (BREAK_START and BREAK_END) | The first run showed a second VOID. Re-derived from the documents: every evidence event is its own chain and a VOID supersedes the head of one chain (ARCHITECTURE §3.2a); voiding a break pair voids "its BREAK_START **and its own BREAK_END**" (BATCH-4.6MIN-B-DESIGN §13.5.2, D-15 a; API-CONTRACTS §5 "also voids its BREAK_END"). One VOID per voided event follows; the worksheet had under-counted. No duration, break or exception value changes. |
| 2026-12-25 | S5       | Run on Monday 2027-03-08                       | Run on a recent real date D (three days before the test run)                  | Not a calculation change. Corrections are stamped by the database clock and must be in its past (ARCHITECTURE §3.3); a 2027 date cannot be corrected while the database clock is in 2026. Same times and values.                                                                                                                                                                                                                                           |

## 5. Not covered here

Required-break rules, the long-session threshold, presence (PRESENCE mode), volunteers, minors, allocation decisions for unscheduled time and IOK's real policy values are outside this set (adults only, TIMED only). IOK's grace, break and session values remain an Owner decision (PENDING); the values above are synthetic and only make the rules visible.

Two attendance risks are also not covered by this golden set, and are tested by other suites: an ambiguous or unauthorized overlap between assignments (`attendance-derivation` and `schedules-overlaps` integration specs) and a replayed kiosk capture (idempotency, `kiosk-authentication` integration spec).
