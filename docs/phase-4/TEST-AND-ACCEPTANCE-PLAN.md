# Phase 4 — Test and Acceptance Plan

**Status: PROPOSED for Owner review.**

**Verification layers:**

- **U:** unit (pure functions: interval arithmetic, policy resolution, derivation hash);
- **I:** integration (real API and PostgreSQL, scratch databases);
- **C:** concurrency (deterministic lock barriers, as in Phase 3);
- **B:** browser (Playwright, axe);
- **P:** performance;
- **O:** operational (backup and restore rehearsal, review).

**Phase 3 conventions continue:**

- the 15-check local verification;
- the dedicated perf smoke (stage 10b), plus an attendance perf stage;
- a doubled browser pass on the same database;
- mutation checks for new invariants;
- synthetic data only.

## 1. Acceptance matrix

| #     | Scenario                                     | Intended assertion                                                                                                                                                                                                                                 | Layer                       |
| ----- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| AT1   | Registered kiosk enrollment                  | A `kiosks.manage` user with MFA creates a device and gets a one-time code. The tablet enrols with the code and a public key, and the device becomes ACTIVE. The code cannot be reused, expires after 15 min, and 5 bad attempts cancel the device. | I, B                        |
| AT2   | Unregistered kiosk refusal                   | Kiosk routes without a valid device signature return `401 DEVICE_NOT_REGISTERED`. The public kiosk URL alone captures nothing.                                                                                                                     | I                           |
| AT3   | Revoked kiosk refusal                        | After revocation, every request is refused and outstanding interaction tokens fail. The kiosk shows the not-registered screen.                                                                                                                     | I, B                        |
| AT3b  | Signature replay and cloning                 | A replayed nonce or timestamp is refused. A request signed with another key is refused.                                                                                                                                                            | I                           |
| AT4   | Correct employee PIN                         | Number plus PIN gives an interaction token, a display name (KIOSK-SECURITY §4.7) and only the permitted actions                                                                                                                                    | I                           |
| AT5   | Incorrect PIN                                | Generic `401 KIOSK_IDENTIFICATION_FAILED`, identical for an unknown number, wrong PIN, locked and ineligible; constant-time (timing parity test as in Phase 1)                                                                                     | I                           |
| AT6   | PIN brute-force protection                   | 5 failures lock the Person (escalating). 20 per device per 10 min throttle the device. State survives an app restart (database-backed).                                                                                                            | I, C                        |
| AT7   | PIN reset                                    | A new PIN works and the old one fails immediately. Outstanding tokens bound to the old `pin_version` fail. The PIN is shown once and never stored or logged. A replay of the issue request returns no PIN.                                         | I                           |
| AT8   | Normal clock-in                              | One CLOCK_IN event and one OPEN session; the server time is used; success only after commit                                                                                                                                                        | I, B                        |
| AT9   | Normal clock-out                             | The session is CLOSED; durations computed                                                                                                                                                                                                          | I                           |
| AT10  | Duplicate clock-in                           | `409 ALREADY_CLOCKED_IN` with the state; no event                                                                                                                                                                                                  | I                           |
| AT11  | Duplicate clock-out                          | `409 NOT_CLOCKED_IN`; "record anyway" creates an orphan event and a `MISSING_CLOCK_IN` exception                                                                                                                                                   | I                           |
| AT12  | Concurrent kiosk requests                    | Two kiosks clock in for one Person concurrently: one session, one event, one 409 (barrier)                                                                                                                                                         | C                           |
| AT12b | Duplicate network submission                 | The same idempotency key twice concurrently gives one event; the replay header is set; a different body with the same key gives 409                                                                                                                | C                           |
| AT13  | Missing clock-out                            | After the maximum length, the job marks the session UNRESOLVED with a `MISSING_CLOCK_OUT` exception. **No end time is invented.** The next clock-in offers the stale-session choices.                                                              | I, C (job versus clock-out) |
| AT14  | Unscheduled attendance                       | A session with no TIMED segment is recorded. The interval is UNSCHEDULED with an exception and no assignment. No schedule occurrence is created. The employee's declared assignment is stored but not applied.                                     | I                           |
| AT15  | Paid break                                   | Physical and net unique durations do not subtract a paid break; the break evidence is kept                                                                                                                                                         | U, I                        |
| AT16  | Unpaid break                                 | Net unique time subtracts the break exactly once, even with two simultaneous assignments (the approved test case)                                                                                                                                  | U, I                        |
| AT17  | Missing break end                            | Clock-out closes the break at the clock-out instant with `BREAK_END_MISSING`; nothing is double-deducted                                                                                                                                           | I                           |
| AT18  | Overnight attendance                         | 22:00–06:00 belongs to the start date; allocations keep their segments' dates                                                                                                                                                                      | U, I                        |
| AT19  | DST handling                                 | Sessions across spring and autumn changes have duration = instant difference (7 h and 9 h)                                                                                                                                                         | U, I                        |
| AT20  | School and Hifdh simultaneous assignments    | One clock-in; allocations to both assignments; overlap AUTHORIZED                                                                                                                                                                                  | I                           |
| AT21  | No double-counting of unique worked duration | 08:30–15:30 session, School 08:30–15:30 and Hifdh 10:00–12:00: unique 7 h, attributed 7 h + 2 h; no 9 h unique; timesheet totals correct                                                                                                           | U, I, B                     |
| AT21b | SA24 scheduled totals (Phase 3 D-1)          | The day view shows unique scheduled 7 h and attributed scheduled 9 h, labelled "scheduled, not worked", with the authorization ids                                                                                                                 | I, B                        |
| AT22  | Imam presence confirmation                   | Confirms the published Dhuhr occurrence; CONFIRMED; zero duration                                                                                                                                                                                  | I, B                        |
| AT23  | Imam presence during an office shift         | The office session stays OPEN and unchanged (same row and version); no second session; net time unchanged                                                                                                                                          | I                           |
| AT24  | Multiple Jumu'ah congregations               | Two choices; confirming one leaves the other unconfirmed; separate identities                                                                                                                                                                      | I, B                        |
| AT25  | Substitute Imam confirmation                 | A published confirmed coverage lets the substitute confirm under his assignment. The holder is offered nothing for the released interval. Unpublished or EXPLORING coverage changes nothing.                                                       | I                           |
| AT25b | JOINT slot co-Imams                          | Each confirms his own occurrence; neither satisfies the other                                                                                                                                                                                      | I                           |
| AT26  | Cancelled responsibility                     | A cancelled duty is not offered. Cancellation after confirmation keeps the confirmation and raises `SCHEDULE_CHANGED_AFTER_CAPTURE`.                                                                                                               | I                           |
| AT26b | Duplicate and out-of-window presence         | A duplicate gives `409 ALREADY_CONFIRMED`. Outside the window it is FLAGGED with an exception (or refused, per P4-D11).                                                                                                                            | I                           |
| AT27  | Published versus draft schedule isolation    | A draft change to a duty changes no allocation or presence choice until it is published                                                                                                                                                            | I                           |
| AT28  | Coverage attribution                         | ORIGINAL minus RELEASED for the holder; COVERAGE for the substitute; UNCOVERED never allocated; EXPLORING keeps the holder responsible                                                                                                             | I                           |
| AT29  | Authorized overlap allocation                | Both allocations AUTHORIZED with the shared authorization id                                                                                                                                                                                       | I                           |
| AT30  | Unauthorized overlap exception               | Allocations kept, with an `UNAUTHORIZED_OVERLAP` exception that blocks approval of the affected assignments                                                                                                                                        | I                           |
| AT31  | Assignment-date boundaries                   | No kiosk eligibility outside the assignment's dates. Manual entry outside them is refused. A transfer mid-day allocates by segment.                                                                                                                | I                           |
| AT32  | Policy precedence                            | ASSIGNMENT over POSITION over (PROGRAM per P4-D1) over ORGANIZATION; DEPARTMENT skipped; an overlapping binding refused                                                                                                                            | U, I                        |
| AT33  | Historical policy reproducibility            | After a new revision, past days keep their revision ids and hash. Re-derivation with stored inputs reproduces the hash. A retroactive change without recalculation is refused.                                                                     | I                           |
| AT33b | Recalculation                                | Preview, then commit: changed approved days INVALIDATED; evidence untouched; idempotent per Person-day                                                                                                                                             | I, C                        |
| AT34  | Manual correction                            | A CORRECTION event supersedes the original. Both are visible. Derivation recomputed; approval invalidated; reason and audit required.                                                                                                              | I, B                        |
| AT35  | Employee correction request                  | Submit, then accept by another person, which appends the correction as the decider; reject keeps the evidence unchanged; self-decision refused                                                                                                     | I, B                        |
| AT36  | Scope-safe manager approval                  | A PROGRAM approver approves only their program's assignment-days. Another program's details are not disclosed.                                                                                                                                     | I                           |
| AT37  | Unauthorized approval refusal                | Without `attendance.approve` covering: 403; nothing written; audited as a denial                                                                                                                                                                   | I                           |
| AT38  | Self-approval safeguards                     | Approving one's own attendance gives `403 SELF_APPROVAL`. Self manual entry is refused. A correction author cannot approve it (P4-D28).                                                                                                            | I                           |
| AT39  | Approval and correction concurrency          | Barrier, both orders: either `409 ATTENDANCE_CHANGED`, or the approval is INVALIDATED. Never an approval of a stale derivation.                                                                                                                    | C                           |
| AT40  | Audit integrity                              | Every write has an audit row with actor, reason and subject. Evidence and audit are append-only (direct SQL UPDATE or DELETE fails). The DEVICE actor is recorded for device events.                                                               | I                           |
| AT41  | Kiosk privacy                                | The interaction token is refused on all web routes. Kiosk responses contain no other Persons, history, compensation or protected data. The screen clears after 5 s and 20 s. Nothing persists in browser storage.                                  | I, B                        |
| AT42  | Minor-related privacy                        | Attendance about age-protected Persons is visible only with `workforce.read_minors`. Kiosk display follows P4-D10. Device locations are visible only to `kiosks.manage`.                                                                           | I, B                        |
| AT43  | Attendance reporting                         | Daily and timesheet views match the derivation; scheduled and worked are distinct; scope-filtered; exports absent                                                                                                                                  | I, B                        |
| AT44  | Backup and restore                           | Restore rehearsal: the attendance invariant view is empty; derivation hashes recompute equal; append-only triggers present                                                                                                                         | O                           |
| AT45  | Phase 5 and Phase 6 contract compatibility   | `ApprovedAttendanceDay` returns only APPROVED data with hashes. The event model accepts the reserved volunteer source without schema change. Contract tests.                                                                                       | I                           |
| AT46  | Device health                                | Last-seen updates; skew recorded; offline devices listed                                                                                                                                                                                           | I, B                        |
| AT47  | Network allowlist                            | Flag mode records `NETWORK_UNEXPECTED` and accepts; refuse mode refuses (P4-D7)                                                                                                                                                                    | I                           |
| AT48  | Interaction token limits                     | Expires after 60 s; at most 3 actions; bound to device and Person; invalidated by PIN reset or device revocation                                                                                                                                   | I                           |
| AT49  | Eligibility                                  | No current kiosk-eligible assignment gives a generic failure                                                                                                                                                                                       | I                           |
| AT50  | Device revocation race                       | Barrier: a capture before revocation stands; after it, refused                                                                                                                                                                                     | C                           |
| AT51  | PIN reset race                               | Barrier: a token from the old PIN cannot act after the reset                                                                                                                                                                                       | C                           |
| AT52  | Presence versus publication race             | Barrier on the Person lock: deterministic outcome with an exception if the revision changed                                                                                                                                                        | C                           |
| AT53  | Recalculation versus event race              | Barrier: the hash includes the event                                                                                                                                                                                                               | C                           |
| AT54  | Job single leader                            | Two instances run detection; one set of exceptions                                                                                                                                                                                                 | C                           |
| AT55  | Exception lifecycle                          | OPEN → RESOLVED, DISMISSED or SUPERSEDED, with reasons; reopen requires `attendance.reopen`; dedupe                                                                                                                                                | I                           |
| AT56  | Policy-required break                        | Only an exception is produced; no deduction                                                                                                                                                                                                        | I                           |
| AT57  | Long session                                 | `LONG_SESSION` review; the maximum length gives UNRESOLVED                                                                                                                                                                                         | I                           |
| AT58  | Late or early classification                 | Grace changes only the exception, never durations or evidence                                                                                                                                                                                      | U, I                        |
| AT59  | Location mismatch                            | INFO exception only                                                                                                                                                                                                                                | I                           |
| AT60  | Publication warning (P4-D20 B)               | Publishing a change to a duty with evidence needs `ATTENDANCE_EVIDENCE_AFFECTED` acknowledged; afterwards it is recomputed and flagged                                                                                                             | I, B                        |
| AT61  | Assignment impact preview                    | Shows affected attendance days; started-duty protections unchanged                                                                                                                                                                                 | I                           |
| AT62  | Kiosk UX states                              | Every state in FRONTEND §4.3 rendered; success only after a 2xx; network failure retry with the same key; axe clean, portrait and landscape                                                                                                        | B                           |
| AT63  | Admin pages accessibility                    | Daily view, timeline, approvals, policies, kiosks, PINs: axe, keyboard, 320 px                                                                                                                                                                     | B                           |
| AT64  | My Attendance                                | SELF only; neutral exception wording; correction request flow                                                                                                                                                                                      | B                           |
| AT65  | Invariant view                               | Stress (8 workers × N actions, kiosk and manual mix) leaves `attendance_invariant_violations` empty                                                                                                                                                | C                           |
| AT66  | Mutation checks                              | Removing each database invariant (AI2–AI5, AI9, AI10) makes the corresponding test fail                                                                                                                                                            | C                           |
| AT67  | Cross-module lifecycle                       | Browser: schedule and publish, kiosk clock-in, Hifdh overlap, Imam Dhuhr, clock-out, exceptions, correction, approval, timesheet                                                                                                                   | B                           |
| AT68  | Performance                                  | §3 targets met; Phase 3 S31 targets unchanged                                                                                                                                                                                                      | P                           |
| AT69  | Security review                              | An independent review per batch; threat model items mapped to tests                                                                                                                                                                                | O                           |
| AT70  | Phase 3 regression                           | The full Phase 3 suites pass unchanged                                                                                                                                                                                                             | I, B                        |

## 2. Deterministic concurrency tests

Every race in CONCURRENCY §4 is a barrier test.

- **How:** a test connection holds the lock (Person row, device row, identity row or idempotency key); the system under test issues both requests; the test releases the lock and asserts the outcome. Both orders are tested where the race is symmetric.
- **Timeouts:** the test-only `deadlock_timeout` is 100 ms (the Phase 3 precedent).

## 3. Proposed performance targets (for Owner review, P4-D26)

**Workload assumptions,** derived from S31 (400 Persons, 20 programs) with IOK peaks:

- about 200 clock-ins between 07:45 and 08:30, with peak bursts of 10 within 5 seconds across 4–6 kiosks;
- about 200 clock-outs 15:30–16:00;
- up to 8 simultaneous Salah confirmations (Jumu'ah);
- daily views over 20 programs;
- monthly timesheets for 400 Persons;
- 100-item approval batches.

| Operation                                                       | Target p50 / p95                |
| --------------------------------------------------------------- | ------------------------------- |
| `POST /kiosk/identify` (Argon2 verify included)                 | ≤ 250 / 600 ms                  |
| `POST /kiosk/actions` (clock or presence, including derivation) | ≤ 150 / 400 ms                  |
| Burst: 10 concurrent clock-ins (different Persons)              | All complete ≤ 1.5 s; none fail |
| Person lock hold time in capture                                | ≤ 15 ms p95                     |
| Daily view, one program (40 Persons)                            | ≤ 300 / 700 ms                  |
| Person day detail                                               | ≤ 100 / 250 ms                  |
| Timesheet, one Person, 31 days                                  | ≤ 300 / 700 ms                  |
| Program timesheet page (50 Persons × 14 days)                   | ≤ 1 / 2.5 s                     |
| Approval batch of 100                                           | ≤ 3 s                           |
| Recalculation                                                   | ≥ 50 Person-days/s; chunked     |
| Detection job, 400 Persons                                      | ≤ 5 s per run                   |
| Phase 3 publish of a program month                              | Unchanged ≤ 5 s                 |

**Measurement:**

- an attendance perf smoke at about 3× limits (as stage 10b);
- an S31-scale attendance run, with 26 weeks of synthetic attendance for 400 Persons (about 50k sessions, 30k confirmations), as a Phase 4 acceptance gate.

**No Phase 3 threshold changes.**

## 4. Data and privacy in tests

- Synthetic Persons only; PINs are generated in tests and never fixed in source.
- Device keys are generated per test.
- No real names, locations or devices.
