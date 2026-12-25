# Phase 4 — Frontend and UX

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).** No UI is implemented.

**Existing conventions** (`docs/FRONTEND.md`):

- Next.js app router;
- the SIS-inspired shell with the IOK logo;
- the existing component set: Card, Alert, FormDialog, Select, ActionChoice, StatusBadge, tables;
- accessibility (WCAG 2.2 AA, axe in browser tests), keyboard and focus management;
- responsive layouts down to 320 px;
- no client-side authorization decisions.

## 1. Navigation

| Area                                                                 | Pages                                                                                                                                                                            | Visible with                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Me → My Attendance**                                               | Today; History (calendar or timesheet); Day detail (sessions, breaks, confirmations, exceptions, approval state); Correction requests (P4-D19); Kiosk PIN (set or change, P4-D4) | SELF `attendance.read`                                                                 |
| **Attendance** (replaces the Phase 4 placeholder in `navigation.ts`) | Dashboard; Daily attendance; Timesheets; Exceptions; Correction requests; Approvals                                                                                              | `attendance.read` (non-SELF)                                                           |
| **Attendance → Settings**                                            | Policies (with revisions and bindings, effective-resolution viewer); Recalculations                                                                                              | `attendance.policies.manage` (changes); read-only for ORG `attendance.read`, see below |
| **Attendance → Kiosks**                                              | Devices (list, health, enrol, revoke); Networks                                                                                                                                  | `kiosks.manage`                                                                        |
| **Attendance → PINs**                                                | PIN status per Person, with the employee ID shown read-only (search by name or exact employee ID, within scope)                                                                  | `attendance.manage_pins`                                                               |
| **Person profile**                                                   | An "Attendance" section with the last 14 days, the same pattern as the Phase 3 Schedule section                                                                                  | `attendance.read` covering                                                             |
| **Kiosk app** (`/kiosk`)                                             | Separate layout, no shell, no session                                                                                                                                            | Enrolled device                                                                        |

**Attendance → Settings read access (Owner decision, APPROVED 2026-12-20; approval record: PR #68; OPEN-DECISIONS §0ah).** Organization-wide `attendance.read` holders may access the read-only policy and recalculation views when the backend authorizes them. Creating and revising policies, changing bindings and recalculating stay restricted to ORGANIZATION `attendance.policies.manage` with MFA. Program-scoped and unauthorized readers must not gain access to protected policy information through navigation, filters, route handling or response differences.

## 2. Administration pages

1. **Dashboard:** today's counts per program in scope: expected, clocked in, on break, finished, unresolved; exceptions by type; pending approvals; offline kiosks (for `kiosks.manage`). Each count links to its list.
2. **Daily attendance:**
   - filter by program and date; one row per Person in scope;
   - columns: expected duties, status, sessions (as times), net unique worked against unique scheduled, exceptions, approval chips per in-scope assignment;
   - a row expands to the day detail.
3. **Day detail** (Person, date):
   - a horizontal timeline with three lanes: published expected segments by assignment, physical sessions with breaks, and presence markers. Overlaps are shaded; unscheduled intervals are hatched.
   - Totals table with "scheduled, not worked" (TIMED only) and "worked" in separate, labelled columns (SA24, P4-D33), and PRESENCE responsibilities as a separate count.
   - Evidence list, with superseding chains and a "Correct" action.
   - Exceptions; approval per assignment.
4. **Timesheets:** Person × period grid (Monday–Sunday weeks, or a custom range up to 31 days, P4-D23) with per-assignment columns and unique totals. Export is **not** in Phase 4 (Phase 6).
5. **Exceptions:** a queue by program, type and date; resolve, dismiss or link; bulk dismiss of INFO items with a reason.
6. **Approvals:** a queue of PENDING Person-assignment-days in scope, with blocking exceptions shown inline. Approve with a hash check: on `409 ATTENDANCE_CHANGED` the row refreshes with an explanation, and nothing is approved silently.
7. **Policies:**
   - list, policy detail with a revision timeline, and an edit form that creates a new revision with an effective date;
   - bindings table by level;
   - the "Effective policy" tool: pick an assignment and a date, and see the policy, level and revision.
8. **Kiosks:**
   - device list with status, location, last seen and app version;
   - "Enrol device" shows the one-time code in large type with a countdown;
   - revoke or suspend with a reason;
   - network CIDRs per location.
9. **PINs:** search a Person within scope, assign a number, issue a PIN (only with coverage of all the Person's current assignments, or ORG; otherwise the action is disabled with an explanation, KIOSK-SECURITY §4.2) (shown once in a dialog with a "I have handed this over" confirmation), unlock.

## 3. Employee pages

- **My Attendance → Today:** current status ("Clocked in since 08:31", "On break since 12:02"), today's published duties, and confirmations.
  - The web never captures attendance (approved: kiosk only for self-service punches).
- **History:** a week view with daily totals (scheduled versus worked, clearly labelled), exceptions phrased neutrally ("Clock-out not recorded"), and approval state.
- **Correction request** (P4-D19): from a day, "Something's wrong" opens a form (kind, proposed time or assignment, reason).
- **Kiosk PIN** (P4-D4): set or change with the current password and an authenticator code in the same form. The PIN rules are shown in plain language.

## 4. Kiosk application

### 4.1 Principles

- Touch-first: targets at least 64 px, high contrast, large type (minimum 20 px body, 32 px headings).
- No personal data stored on the device (memory only).
- Every success message appears only after the server confirms persistence.
- Automatic return to the PIN pad: 5 s after a confirmation, 20 s after inactivity.
- Clear, short wording in English. Arabic labels are possible later through the existing i18n approach (not proposed now).
- Works in portrait and landscape; no scrolling on the main screens.

### 4.2 Flow

```mermaid
flowchart TD
  A[Idle: keypad<br/>employee ID, 5–10 digits, not all zeros, Next] --> B[Enter PIN]
  B -->|server: identified| C[Confirm identity:<br/>'Aisha M.' — Yes, it's me / Not me]
  B -->|generic failure| A1[Number or PIN not recognised]
  A1 --> A
  C -->|Not me| A
  C --> D{State}
  D -->|not clocked in| E[Clock in / Confirm a responsibility]
  D -->|clocked in| F[Clock out / Start break / Confirm a responsibility]
  D -->|on break| G[End break / Confirm a responsibility]
  D -->|stale open session| H[Still clocked in since Tue 08:30:<br/>Clock out now / Start new session]
  E & F & G & H --> I[Sending… no success shown yet]
  I -->|server confirmed| J[Done ✓ 'Clocked in at 08:31' → auto-return]
  I -->|409 state changed| K[Show current state, offer valid actions]
  I -->|no answer| L[Not confirmed — try again]
  L -->|retry same key: stored result or new attempt| I
  I -->|refused or unreachable| L2[Not recorded]
```

**Identity confirmation** (P4-D9, approved, required before every attendance action): one tap on "Yes, it's me", showing first name and last initial, or first name only for age-protected Persons (P4-D10; KIOSK-SECURITY §4.7). It costs about one second, and it limits mistakes and casual buddy-punching.

### 4.3 States and messages

| State                                  | Screen                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not clocked in                         | Primary button "Clock in"; secondary "Confirm a responsibility" (if PRESENCE choices exist)                                                                                                                                                                                                                                                                          |
| Already clocked in                     | "You're clocked in since 08:31." Buttons: Clock out, Start break, Confirm a responsibility                                                                                                                                                                                                                                                                           |
| On break                               | "On break since 12:02." End break, Confirm a responsibility                                                                                                                                                                                                                                                                                                          |
| Multiple eligible responsibilities     | A list of large cards: "Dhuhr — 13:15", "Jumu'ah (congregation 2) — 13:30". Select one; each needs its own confirmation.                                                                                                                                                                                                                                             |
| No scheduled duty                      | Clock in is still allowed; the confirmation says "Recorded. No scheduled duty was found; a supervisor will review it."                                                                                                                                                                                                                                               |
| Missing prior punch (stale session)    | As in flow H. "Clock out now" appears only within the maximum length.                                                                                                                                                                                                                                                                                                |
| Revoked or suspended device            | Full screen: "This device is not registered for attendance." No PIN pad.                                                                                                                                                                                                                                                                                             |
| Invalid PIN or number                  | "Number or PIN not recognised." The same for every cause.                                                                                                                                                                                                                                                                                                            |
| Throttled device                       | "Please wait a moment and try again." (with no count)                                                                                                                                                                                                                                                                                                                |
| Network interruption                   | No answer from the server: "Not confirmed — please tap Try again." The retry reuses the idempotency key and shows the stored result if the first attempt committed. A definite refusal or an unreachable server before sending shows "Not recorded" (P4-D8). Supervisors check the day view before entering a manual punch, so a committed punch is never duplicated |
| Duplicate request (replay)             | Shows the original result: "Already recorded at 08:31."                                                                                                                                                                                                                                                                                                              |
| Presence outside window (flag mode)    | "Recorded for review: this is outside the usual time."                                                                                                                                                                                                                                                                                                               |
| No longer eligible, session still open | Only "Clock out" (and "End break") are offered, so an open session can always be closed (KIOSK-SECURITY §4.6)                                                                                                                                                                                                                                                        |

### 4.4 Wireframes

Portrait (800 × 1280):

```
┌──────────────────────────────┐
│ IOK  School entrance   10:42 │  ← device name, server time
├──────────────────────────────┤
│                              │
│   Enter your attendance no.  │
│        [ 1 2 3 4 ]           │
│                              │
│   ┌─────┬─────┬─────┐        │
│   │  1  │  2  │  3  │        │
│   ├─────┼─────┼─────┤        │
│   │  4  │  5  │  6  │        │
│   ├─────┼─────┼─────┤        │
│   │  7  │  8  │  9  │        │
│   ├─────┼─────┼─────┤        │
│   │  ⌫  │  0  │  →  │        │
│   └─────┴─────┴─────┘        │
│                              │
└──────────────────────────────┘
```

Landscape (1280 × 800), the action screen after identification:

```
┌───────────────────────────────────────────────────────────────┐
│ IOK  Masjid office                                      13:12 │
├──────────────────────────────┬────────────────────────────────┤
│  Aisha M.                    │  Confirm a responsibility      │
│  Clocked in since 08:31      │  ┌──────────────────────────┐  │
│                              │  │ Dhuhr            13:15   │  │
│  ┌────────────────────────┐  │  └──────────────────────────┘  │
│  │      Clock out         │  │  ┌──────────────────────────┐  │
│  └────────────────────────┘  │  │ Jumu'ah (2)      13:30   │  │
│  ┌────────────────────────┐  │  └──────────────────────────┘  │
│  │      Start break       │  │                                │
│  └────────────────────────┘  │  [ Not me / Cancel ]           │
└──────────────────────────────┴────────────────────────────────┘
```

Confirmation screen (both orientations):

```
┌──────────────────────────────┐
│            ✓                 │
│   Dhuhr confirmed  13:13     │
│   Your office session is     │
│   still open.                │
│                              │
│   Returning in 5…            │
└──────────────────────────────┘
```

### 4.5 Kiosk accessibility

- Screen-reader labels on the keypad (`aria-label="digit 1"`). PIN digits are masked and never announced.
- Focus is trapped within the kiosk app; there is a visible focus ring.
- Error messages use `role="alert"`; the confirmation uses `role="status"`.
- Colour is never the only signal. Contrast is 7:1 for the primary text.
- Timeouts announce "Returning to start" and can be extended by any touch.

## 5. Component responsibilities

| Component                                | Responsibility                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `KioskShell`                             | Device state, signing (WebCrypto), nonce and heartbeat, idle timers, the offline banner                         |
| `PinPad`                                 | Number and PIN entry; masks the PIN; never persists                                                             |
| `KioskActionPanel`                       | Renders only the server-provided actions; sends one action with an idempotency key; shows success only on a 2xx |
| `PresenceChoiceList`                     | The server-provided occurrences, with labels                                                                    |
| `AttendanceTimeline`                     | The three-lane day view (expected, sessions, presence), reused by admin and My Attendance                       |
| `AttendanceTotals`                       | Scheduled versus worked, unique versus attributed, with clear labels                                            |
| `ExceptionBadge` / `ExceptionList`       | Neutral wording, severity, owner                                                                                |
| `ApprovalQueue`                          | Batch approve with per-item results and hash refresh                                                            |
| `PolicyEditor` / `EffectivePolicyViewer` | Revisions, bindings, resolution                                                                                 |
| `DeviceEnrollmentDialog`                 | One-time code with a countdown                                                                                  |
| `PinIssueDialog`                         | Shows the PIN once, with a confirmation                                                                         |
