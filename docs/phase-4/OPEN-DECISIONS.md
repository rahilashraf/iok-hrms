# Phase 4 — Owner Decision Register

**Status: decisions requested. None is decided.**

Previously approved requirements are **not** re-asked (REQUIREMENTS §2). For each decision:

- "**Blocks**" says whether it blocks **architecture approval** (A) or only a **future batch** (the batch number);
- the recommendation is this package's proposal only.

**Priority** follows the brief: attendance safety, physical kiosk operations, unique duration, presence tracking and future payroll correctness come first.

## 1. Decisions

### P4-D1 — Is there a program level in policy precedence? (Blocks: A)

- **Evidence:**
  - the approved precedence is assignment, then position, then department, then organization;
  - departments do not exist (P35), so the department level is skipped;
  - the brief asks for program-level configuration.
- **Options:**
  - **(a)** no program level;
  - **(b)** assignment, then position, then **program**, then organization;
  - **(c)** assignment, then program, then position, then organization.
- **Recommended:** (b). Positions such as Teacher or Imam decide the mode wherever they work, and programs give broader defaults.
- **Operational:** a few bindings cover IOK (Teacher, Imam, Administrator and the program defaults).
- **Security:** none.
- **Database and API:** a PROGRAM level enum value and its resolution order (ATTENDANCE-POLICY-ENGINE §3).

### P4-D2 — Who manages policies and bindings? (Blocks: 4.1)

- **Options:**
  - **(a)** the organization only (`attendance.policies.manage` at ORG);
  - **(b)** organization for policies, with program managers allowed to bind existing policies to positions and assignments within their program.
- **Recommended:** (a) at first. Policies affect pay-relevant evidence across programs.
- **Database and API:** the permission scopes.

### P4-D3 — How do employees identify themselves at the kiosk? (Blocks: A)

- **Evidence:** the approved method is a "PIN"; identification is unspecified.
- **Options:**
  - **(A)** attendance number plus PIN;
  - **(B)** a unique PIN only;
  - **(C)** a name list plus PIN;
  - **(D)** a badge or NFC card plus PIN.
- **Recommended:** (A). See KIOSK-SECURITY §4.1:
  - (B) multiplies guessing success by the workforce size and leaks PINs on creation;
  - (C) exposes the directory;
  - (D) needs hardware.
- **Operational:** employees remember a short number. It can be printed on a staff card.
- **Database and API:** `attendance_identities.attendance_number`.

### P4-D4 — How are PINs issued and reset, and how long are they? (Blocks: 4.2)

- **Options:**
  - **(a)** an administrator issues a random 6-digit PIN, shown once;
  - **(b)** employees set their own PIN through a web account;
  - **(c)** both.
- **Recommended:** (c): (a) for everyone, (b) for Persons with linked accounts after re-authentication and MFA.
- **Length:** 6 digits, with trivial patterns refused.
- **Security:** never emailed or logged; replay-safe issuance.

### P4-D5 — What are the lockout and throttle values? (Blocks: 4.2)

- **Recommended:**
  - 5 failures per Person lock 15 minutes, doubling up to 4 h;
  - 20 failures per device in 10 minutes throttle the device;
  - more than 100 failures an hour organization-wide trigger an alert.
- **Operational:** a locked employee asks a PIN manager to unlock.
- **Security:** database-backed limits. The current in-memory limiter is insufficient.

### P4-D6 — What is the device credential mechanism? (Blocks: A)

- **Options:**
  - **(A)** a WebCrypto non-extractable key with signed requests;
  - **(B)** an HttpOnly device cookie secret;
  - **(C)** mutual-TLS client certificates.
- **Recommended:** (A), with a kiosk-mode or MDM lock of the tablets (Samsung Knox if available, otherwise screen pinning).
- **Operational:** re-enrol a device if its browser storage is cleared.
- **Security:** resists cloning of exported data; replay protection.
- **Database and API:** public key, nonce table, signature headers.

### P4-D7 — How is on-site use enforced? (Blocks: A)

- **Options:**
  - **(a)** device possession only;
  - **(b)** possession plus an IOK network allowlist in **flag** mode;
  - **(c)** possession plus an allowlist in **refuse** mode.
- **Recommended:** (b) at first, then (c) once IOK's egress IPs are confirmed stable.
- **Operational:** IOK provides its public IPs, and must update them when the ISP changes.
- **Security:** nothing proves physical presence. Geolocation and IP addresses are not proof.

### P4-D8 — What happens to offline or delayed kiosk submissions? (Blocks: A)

- **Options:**
  - **(a)** refuse while offline (show "not recorded") and rely on manual entry;
  - **(b)** queue on the device and submit later with the client time, flagged `DELAYED_SUBMISSION` for review.
- **Recommended:** (a). It is simpler, involves no untrusted timestamps, and needs no local personal data.
- **Operational:** network outages need supervisors to enter punches manually.

### P4-D9 — Should identity be confirmed before an action commits? (Blocks: 4.7)

- **Recommended:** yes. Show the first name and last initial, and require "Yes, it's me".
- **Trade-off:** about one second per interaction; fewer mistakes and less casual buddy-punching.

### P4-D10 — How should the kiosk display age-protected Persons, and how do safeguarding restrictions apply? (Blocks: 4.2, 4.7)

- **Options for the display:** (a) first name and initial; (b) first name only; (c) initials only.
- **Recommended:** (b) for protected Persons, (a) for others.
- **Restrictions:** safeguarding restrictions are expressed through policy and device actions, and the kiosk never displays reasons.

### P4-D11 — What are the presence windows, and what happens outside them? (Blocks: 4.4)

- **Recommended:**
  - the window opens 30 minutes before the start and closes 60 minutes after it, configurable per policy;
  - outside the window, the confirmation is **flagged**, not refused;
  - unscheduled presence is allowed and flagged.
- **Alternative:** refuse outside the window, which risks lost evidence.

### P4-D12 — How long can a session last, and what happens at the next clock-in after a stale one? (Blocks: 4.3)

- **Recommended:**
  - a maximum length of 16 h. Over it, the session is UNRESOLVED with an exception, and no end time is invented;
  - at the next clock-in, the kiosk offers "Clock out now" (only within the maximum length) or "Start new session".

### P4-D13 — Grace periods, rounding and early arrival (Blocks: 4.5)

- **Recommended:**
  - grace periods affect exception classification only;
  - **no rounding** in Phase 4; any rounding would be a Phase 6 compensation rule;
  - early arrival is unscheduled time, never attributed automatically.

### P4-D14 — How should breaks work? (Blocks: 4.3)

- **Recommended:**
  - kiosk breaks are a single "Start break" / "End break" action, classified as paid or unpaid by policy;
  - a policy-required break produces an exception only, with **no automatic deduction**;
  - a presence confirmation does not end a break.
- **Alternative:** automatic deduction of an unpaid break when none is recorded. This is a new policy and needs explicit Owner approval.

### P4-D15 — May employees declare which assignment unscheduled time belongs to? (Blocks: 4.5)

- **Recommended:**
  - the kiosk may ask "Which work is this for?" when the time is ambiguous or unscheduled;
  - the answer is stored as a declaration that pre-fills the reviewer's choice;
  - it is never applied without review (the approved rule: do not guess).

### P4-D16 — What severities should exceptions have, and which block approval? (Blocks: 4.6)

- **Recommended:** the defaults in ARCHITECTURE §8.
- **Device and security events** are never placed on an employee's record.

### P4-D17 — What is the approval unit, who approves, and what do they see? (Blocks: A)

- **Approval unit:** recommended (Person, assignment, date). Alternatives: (Person, date) for all assignments; or a period.
- **Approvers:**
  - `attendance.approve` covering the assignment, or ASSIGNED_PEOPLE supervisors;
  - for supervisors, use the relationship **current on the duty's date** (Phase 3 left this "to be confirmed in Phase 4"; recommended for auditability).
- **Visibility across programs:** a reviewer sees only the Person-level totals of other programs, without names. Alternative: nothing about other programs.

### P4-D18 — Who may reopen approved records? (Blocks: 4.6)

- **Recommended:** `attendance.reopen` at ORGANIZATION only, not part of ADMIN by default, and always with a reason.
- **Automatic invalidation** after any change to the derivation is not a decision; it is required for correctness.

### P4-D19 — How much employee self-service is in Phase 4? (Blocks: 4.6, 4.8)

- **Evidence:** IMPLEMENTATION-PLAN places self-service timesheets in Phase 8 (REQUIREMENTS N1).
- **Recommended:**
  - Phase 4 delivers **read-only My Attendance** plus correction requests for Persons with web accounts;
  - reviewers are shown by role ("your supervisor"), not by name;
  - Phase 8 keeps leave and wider self-service.

### P4-D20 — Should occurrences be locked once attendance evidence exists? (Blocks: A)

- **Evidence:** Phase 3 §14.1 says Phase 4 "will add an occurrence lock once evidence exists".
- **Options:**
  - **(A)** a hard lock;
  - **(B)** acknowledge and reconcile: a publication warning `ATTENDANCE_EVIDENCE_AFFECTED`, recomputation and approval invalidation;
  - **(C)** silent recomputation.
- **Recommended:** (B). See PHASE-3-INTEGRATION §4.
- **Database and API:** one additive warning code in Phase 3 publication.

### P4-D21 — Do Payroll Staff get attendance access in Phase 4? (Blocks: 4.1)

- **Recommended:** none in Phase 4. Read access to approved attendance is decided in Phase 6, together with P25 (minors).

### P4-D22 — How do background jobs run? (Blocks: 4.3)

- **Options:**
  - **(a)** an in-process scheduler with a database leader lock;
  - **(b)** a Railway cron calling an authenticated internal endpoint;
  - **(c)** no jobs: detection only when data is read.
- **Recommended:** (a). No Redis, consistent with CLAUDE.md. Detection runs every 15 minutes and is idempotent.

### P4-D23 — What periods do timesheets use? (Blocks: 4.8)

- **Recommended:** a calendar week (Monday to Sunday) and custom ranges of up to 31 days. Pay periods come with Phase 6 pay groups.

### P4-D24 — How long is attendance data kept? (Blocks: 4.2, 4.3)

- **Recommended:**
  - attendance evidence and audit: indefinitely, or per the IOK records policy;
  - kiosk authentication attempts: 90 days;
  - nonces: 5 minutes;
  - interaction tokens: until expiry.

### P4-D25 — Should direct time corrections of slot duties (SM5, "revisit before Phase 4") be built? (Blocks: 4.4)

- **Recommended:**
  - keep direct edits refused. Corrections use cancel-and-create, handled by P4-D20 (B);
  - no new slot-correction workflow in Phase 4.

### P4-D26 — Are the performance targets acceptable? (Blocks: 4.9)

- See TEST-AND-ACCEPTANCE-PLAN §3. No Phase 3 threshold changes.

### P4-D27 — What happens when a device's location differs from the assignment's work location? (Blocks: 4.5)

- **Recommended:** an INFO exception only. Work locations are informational, and IOK staff move between buildings.

### P4-D28 — Must the author of a correction be different from the approver? (Blocks: 4.6)

- **Recommended:** yes. The author of a manual entry or correction cannot approve the affected day, with an Owner or organization-level override that requires a reason.

## 2. Carried-forward Phase 3 restrictions (deadlines unchanged)

The Phase 3 restrictions are preserved: F8, F3, D-5, D-7, D-8, D-10, D-G13, P38C-L2 and D-4, together with the accepted residuals and the operational restrictions. Their deadlines are unchanged.

How each applies to Phase 4 is mapped in [`ROADMAP.md`](ROADMAP.md) §3:

- **before Phase 4 development:** none;
- **before attendance production:** F8, F3, D-5, D-7, D-10, P38C-L2 and the operational restrictions, plus the kiosk secrets;
- **before safeguarding activation:** D-G13, D-8 and D-4.

Safeguarding enforcement stays inactive. Phase 4 does not activate it.

## 3. Requirements not re-asked

These are already decided and are not re-asked:

- the attendance modes;
- the single clock-in;
- presence independence;
- interval-union durations;
- breaks never deducted twice;
- assignment-level precedence;
- record and flag, never guess;
- kiosk-only self-service punches;
- the PIN is not a web login;
- Payroll Staff without attendance-edit authority;
- age protection;
- the volunteer and payroll boundaries.
