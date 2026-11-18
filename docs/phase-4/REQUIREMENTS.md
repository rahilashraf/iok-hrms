# Phase 4 — Requirements and Reconciliation

**Status: architecture APPROVED by the Owner on 2026-11-18 (OPEN-DECISIONS §0). Implementation is not authorized: each batch needs separate authorization (ROADMAP).**

- §1 and §2 list **approved** requirements, with sources.
- §3 describes the IOK operating model the design must serve.
- §4 reconciles what exists, what is approved, what is proposed and what needs a decision.

## 1. Phase 4 scope and gate [Approved]

**Scope and gate:**

- **Scope** (IMPLEMENTATION-PLAN §Phase 4): "versioned policy precedence, registered kiosk PINs, events, timed sessions, explicit presence occurrences, shared allocations, configurable breaks, exceptions/corrections/approvals and idempotency. Frontend: tablet kiosk and admin attendance views."
- **Gate** (IMPLEMENTATION-PLAN): "timed school + Hifdh once; Imam confirms Salah without closing office session; missing punch and duplicates handled."

**Per-phase workflow** (IMPLEMENTATION-PLAN, CLAUDE.md):

- backend and schema, then frontend, then integration, then verification, then explicit approval;
- each batch is separately authorized (Phase 3 ROADMAP pattern).

**Mandatory test cases** (HRMS-SPEC §test cases 1–7 and 15):

1. School 08:30–15:30 plus Hifdh 11:00–13:00 gives 7 h unique physical presence, with no automatic 9 h of payroll.
2. A Fajr confirmation has no clock-out and generates no hours.
3. Dhuhr is confirmed while the office session stays open.
4. An ambiguous Salah confirmation is never silently matched.
5. Concurrent duplicate kiosk submissions produce one event or session.
6. An unpaid break is deducted at most once.
7. A missing clock-out creates an exception, never a synthetic end time.
8. Historical approved policy keeps its revisions (case 15).

## 2. Approved requirements by area

| Area           | Requirement                                                                                                                                                                                                                                                                                            | Source                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Modes          | TIMED (clock in and out), PRESENCE (explicit confirmation of an occurrence; no clock-out), NONE. Supervisor or manual entry is a recording method, not a mode.                                                                                                                                         | CLAUDE.md; DECISIONS §attendance                    |
| Modes          | TIMED requires clock-in and clock-out, including for salaried teachers when configured. NONE is optional. The mode is independent of pay type.                                                                                                                                                         | DECISIONS; HRMS-SPEC §1, §6                         |
| Modes          | The mode is resolved per assignment through policy precedence; it is not stored on schedules.                                                                                                                                                                                                          | Phase 3 ARCHITECTURE §14.1                          |
| One clock-in   | One physical timed session can cover several **authorized** overlapping assignments. One open physical session per Person in the normal kiosk flow.                                                                                                                                                    | CLAUDE.md; HRMS-SPEC §5                             |
| Unique time    | Unique physical duration is the union of verified physical intervals, never a sum across assignments. Presence has no duration. Distinguish presence, net working time, assignment allocations and payable earnings.                                                                                   | HRMS-SPEC §5, §9; CLAUDE.md                         |
| Presence       | A presence confirmation during an active timed session leaves the session untouched. Accepted Person-and-occurrence confirmations are unique; no end time is fabricated.                                                                                                                               | DECISIONS; HRMS-SPEC §5                             |
| Salah          | Each Imam's occurrence is the unit of expected work and of presence confirmation. Slots have no attendance of their own. Jumu'ah congregations are separate slots, never merged.                                                                                                                       | Phase 3 CLARIFICATIONS R13                          |
| Unscheduled    | Unscheduled or ambiguous events are recorded and flagged, never guessed or discarded. Ambiguous occurrence selection needs the user's or a supervisor's resolution.                                                                                                                                    | CLAUDE.md; HRMS-SPEC §5; DECISIONS                  |
| State machines | TIMED: OPEN → CLOSED → PENDING_REVIEW → APPROVED; a missing clock-out stays unresolved and is never invented. PRESENCE: EXPECTED → CONFIRMED, or RECORDED → FLAGGED → CONFIRMED or REJECTED; a correction SUPERSEDES the original. Fulfilment: EXPECTED → EVIDENCED → APPROVED / EXCEPTION / REJECTED. | HRMS-SPEC §8; Phase 3 ARCHITECTURE §14.2            |
| Breaks         | Paid and unpaid breaks are configurable per policy or assignment. Unpaid breaks are deducted exactly once, at employee level, never twice from a shared session.                                                                                                                                       | CLAUDE.md; DECISIONS; HRMS-SPEC §9                  |
| Policies       | An assignment override takes precedence over position, then department, then organization. Equal-specificity conflicts need configuration resolution, never a random choice. Historical versions are preserved. DEPARTMENT applies only if departments are introduced.                                 | CLAUDE.md; HRMS-SPEC §4                             |
| Policies       | Settings still open, with no default to be invented: break durations, overtime, late and early matching windows, holiday rules.                                                                                                                                                                        | DECISIONS §open; HRMS-SPEC "None licenses guessing" |
| Kiosks         | Registered on-site kiosks only, for self-service punches, at first. Administrator or supervisor manual correction and entry are permitted.                                                                                                                                                             | DECISIONS                                           |
| Kiosks         | KioskDevice (location, name, status, credential version) and KioskCredential (Person, PIN hash, effective dates, active). The PIN is not a web login. Hashed PINs, device registration and revocation, rate limits, no profile access through a PIN.                                                   | HRMS-SPEC §3, §10; CLAUDE.md                        |
| Events         | `AttendanceEvent.idempotencyKey` is unique; the original payload is immutable; the device and the event clock are trusted and captured server-side. Transactions and idempotency are required for attendance.                                                                                          | HRMS-SPEC §5; CLAUDE.md                             |
| Time           | Attendance events are `timestamptz`. Attribution uses the local date of the instant in America/Toronto. Overnight duties belong to their start date (S6).                                                                                                                                              | Phase 2 ARCHITECTURE; HRMS-SPEC D5; Phase 3 S6      |
| Access         | Reserved permissions: `attendance.read` (any scope), `attendance.manage` (ORG, DEPT, PROGRAM, ASSIGNED_PEOPLE), `attendance.approve` (sensitive; never one's own), `kiosks.manage` (ORG only, restricted). ADMIN holds all four; EMPLOYEE holds `attendance.read` at SELF.                             | ACCESS-CONTROL; `permissions.ts`                    |
| Payroll Staff  | Holds no attendance permission. Proposes compensation changes but cannot approve them.                                                                                                                                                                                                                 | ACCESS-CONTROL; CLAUDE.md                           |
| Minors         | Age protection: UNKNOWN is protected exactly like KNOWN_MINOR. Store minimal data.                                                                                                                                                                                                                     | DECISIONS P39                                       |
| Volunteers     | Scheduled and walk-in volunteers; kiosk or authorized manual records; a designated supervisor approves; Admin or Owner override with a reason; no self-approval; no double counting; certified unique hours are an interval union. OSSD acceptance is not guaranteed.                                  | DECISIONS; HRMS-SPEC §7                             |
| Compensation   | Attendance makes no payroll calculation. Overlaps do not increase unique, net or overtime hours. Phase 6 receives the segments for reconciliation against approved attendance.                                                                                                                         | HRMS-SPEC; Phase 3 ARCHITECTURE §15                 |
| SA24           | Daily scheduled totals (unique and attributed scheduled time, labelled "scheduled, not worked") were deferred to Phase 4 (D-1).                                                                                                                                                                        | Phase 3 OPEN-DECISIONS §19                          |

## 3. The IOK attendance operating model

**Organization structure** [Existing / Approved]:

- One organization, in America/Toronto.
- **Programs** are the operational units, for example IOK Islamic School, Weekend School, Full-Time Hifdh and Masjid operations. IOK creates them; none are seeded.
- Organization-wide work such as "Administration" is a program IOK defines (DECISIONS P35). **There are no departments**: their introduction is deferred (P35), and the DEPARTMENT scope is inert.
- **Positions** carry a title and an optional free-text category.
- **Work locations** have addresses and no geographic data.

**People** [Existing]:

- A Person may hold several engagements (EMPLOYMENT, TEMPORARY_PAID, VOLUNTEER) and several concurrent assignments (REGULAR or SUPPLY_POOL), each in exactly one program.
- Pay type, salary and rate do not exist yet (Phase 6), and attendance must not infer them.

**Typical attendance patterns:**

| Who                                  | Pattern                                                                   | Mode (by policy)                              |
| ------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------- |
| Islamic School teacher, salaried     | Daily timed duty 08:30–15:30                                              | TIMED                                         |
| The same teacher, also a Hifdh tutor | An authorized overlapping Hifdh duty inside the school day                | TIMED, one physical session, two attributions |
| Weekend School teacher, hourly       | A Saturday or Sunday timed duty                                           | TIMED                                         |
| Supply teacher                       | Published coverage (COVERAGE segments) of another teacher's duty          | TIMED, under the substitute's own assignment  |
| Imam                                 | Individual Salah occurrences (Fajr…Isha, Jumu'ah congregations, Taraweeh) | PRESENCE                                      |
| Imam with administrative work        | Office shift (TIMED) plus Salah confirmations (PRESENCE) the same day     | Both, independent                             |
| Administration staff                 | Office shifts                                                             | TIMED, or NONE where IOK configures it        |
| Volunteers                           | Phase 5                                                                   | Boundary only (ARCHITECTURE §13)              |

**Physical setting:** registered Samsung tablets at designated IOK premises, for example the school entrance, the masjid office and the Hifdh area.

## 4. Reconciliation

### 4.1 Existing capabilities reused (no duplication)

| Capability                                                                                                | Where                                              | Phase 4 use                                                                                               |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Person, User (`users.person_id`), Engagement, Assignment, Program, Position, WorkLocation                 | `schema.prisma`                                    | Attendance subject (Person) and attribution target (assignment). Kiosk location (WorkLocation).           |
| Age protection: `person_age_protected`, `workforce.read_minors`, `minorOkSql`                             | `workforce/age-protection.ts`, `scope-coverage.ts` | Scopes reads of attendance about protected Persons. Kiosk display rules.                                  |
| Scope resolvers (ORGANIZATION, PROGRAM, ASSIGNED_PEOPLE, SELF) and `coverageFor` / `assignmentCoveredSql` | `access/`, `workforce/scope-coverage.ts`           | Attendance read, manage and approve scoping, by assignment program                                        |
| Supervision relationships                                                                                 | `SupervisionRelationship`                          | ASSIGNED_PEOPLE scope for supervisors' approvals (P4-D17)                                                 |
| Published schedule, `ExpectedWorkService.forPerson` (internal, published-only, no access filter)          | `scheduling/expected-work*.ts`                     | The expected-work source for allocation and presence ([`PHASE-3-INTEGRATION.md`](PHASE-3-INTEGRATION.md)) |
| Overlap authorizations and the published overlap classifier (`overlapPairs`)                              | `scheduling/`                                      | Authorized versus unauthorized concurrent attribution                                                     |
| Responsibility slots (series, congregation, SINGLE/JOINT, PROGRAM/ORGANIZATION management)                | `ResponsibilitySlot`                               | Labels Salah presence choices. Each Imam's own occurrence is confirmed.                                   |
| Coverage (RELEASED, CONFIRMED, published state)                                                           | `coverage-projection.ts`                           | ORIGINAL, COVERAGE and UNCOVERED segments                                                                 |
| Clock (`Clock`, `ManualClock`), organization time zone, `localDate`, DST helpers (`wall-time.ts`)         | `common/`, `scheduling/`                           | Server time, attribution date, overnight and DST handling                                                 |
| `AccessMutations.run` (re-reads grants, MFA and session in the transaction; audits refusals)              | `access/access-mutation.ts`                        | All administrative attendance writes                                                                      |
| IdempotencyService (24 h, per user, request hash, replay)                                                 | `common/idempotency/`                              | Administrative writes. The kiosk needs a device-scoped variant (proposal)                                 |
| AuditService (append-only trigger, redaction, transactional)                                              | `audit/`                                           | All mutations. Proposal: a DEVICE actor type                                                              |
| Argon2id hasher with `verifyDummy`                                                                        | `auth/password/password-hasher.ts`                 | The basis of PIN hashing (proposal: plus a pepper)                                                        |
| Redaction of `pin` and `kioskPin`                                                                         | `common/redaction.ts`                              | Already redacts PINs in logs                                                                              |
| Reserved permissions `attendance.*`, `kiosks.manage`                                                      | `packages/contracts/src/permissions.ts`            | Activated in Batch 4.1 (proposal)                                                                         |
| Web placeholders (navigation entry "Phase 4", home card)                                                  | `apps/web`                                         | Replaced by the real pages                                                                                |
| Perf harness (stage 10b smoke, S31)                                                                       | `apps/api/test/*.perf-spec.ts`                     | Extended with attendance workloads; Phase 3 thresholds unchanged                                          |

### 4.2 Gaps that Phase 4 must add (proposed)

- **Attendance:** policies (content, revisions, bindings); devices and their credentials; PIN credentials; append-only events; derived sessions, breaks, presence confirmations and allocations; exceptions, corrections and approvals.
- **Kiosk infrastructure:**
  - device-scoped idempotency;
  - a DEVICE audit actor;
  - **persistent** (database-backed) rate-limit and lockout state for PINs and devices. The current limiter is in-memory and per instance, which is insufficient for brute-force protection across restarts or instances.
- **Background processing:** a minimal scheduled-job mechanism to detect missing clock-outs and unconfirmed presence. Today there is none, and no Redis by design (P4-D22).

### 4.3 Owner decisions

All decisions are recorded in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0 (2026-11-18). The architecture-blocking ones were P4-D1, D3, D6, D7, D8, D17, D20 and D29; all are approved.

### 4.4 Noted inconsistencies and their treatment

| #   | Observation                                                                                                                             | Treatment                                                                                                                                                                                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | IMPLEMENTATION-PLAN places "self-service … timesheets" in Phase 8, while this brief asks for My Attendance in Phase 4.                  | Phase 4 proposes **read-only** My Attendance; Phase 8 keeps leave and wider self-service. **Resolved by P4-D19** (approved).                                                                                                                                                                             |
| N2  | Phase 3 §14.1 says Phase 4 "will add an occurrence lock once evidence exists". A hard lock would block legitimate schedule corrections. | **Resolved by P4-D20 (B)**: acknowledge and reconcile.                                                                                                                                                                                                                                                   |
| N3  | Phase 3 DATA-MODEL:203 and REFINEMENTS R4.1 still state the superseded expected-work formula.                                           | R12.3 governs, as implemented in `expected-work.ts`. Phase 4 consumes the implementation, not the stale text.                                                                                                                                                                                            |
| N4  | HRMS-SPEC's KioskCredential has "effectiveDates". PIN eligibility should follow assignments rather than separate dates.                 | Proposal: no separate PIN dates. The PIN is usable only while the Person has a current assignment whose policy allows kiosk capture (KIOSK-SECURITY §4.6). Adopted in the architecture approved on 2026-11-18 (KIOSK-SECURITY §4.6). It is recorded here because it departs from HRMS-SPEC's field list. |
