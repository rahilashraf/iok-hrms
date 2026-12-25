# Initial operational deployment plan (up to 15 employees)

**Status: PROPOSED.**

- The Owner approved the initial-deployment proposal **in principle** on 2026-12-24, subject to the revisions recorded here (OPEN-DECISIONS §0an).
- Nothing in this document is an approved decision unless §1 says so.
- Every acceptance criterion, deferral, design choice and threshold below is a **proposal awaiting Owner approval**. The pending-decision register is §12.
- No deployment, hosting, paid infrastructure, real data or tablet enrollment is authorized by this document.

**Baseline:** `main` at `09386271` (after PR #77).

**Related documents:**

- MVP-ACCEPTANCE-AND-GATE-PLAN.md (gate register, rollout stages);
- [`../DEPLOYMENT.md`](../DEPLOYMENT.md) (runbook and checklist D-1 to D-16);
- [`../perf/PERF-TIMING-POLICY.md`](../perf/PERF-TIMING-POLICY.md) and [`../perf/REFERENCE-MACHINE.md`](../perf/REFERENCE-MACHINE.md);
- OPEN-DECISIONS.md.

## 1. Owner decisions this plan builds on (recorded facts)

**2026-12-24, first message:**

1. **Initial workforce.** About 10–12 employees across IOK Foundation and IOK Islamic School.
2. **Permanent deletion.** It is required only for mistakenly created or unused user accounts and employee profiles with no historical dependencies. Records with employment, attendance, payroll or other historical dependencies are preserved and archived.
3. **Hosting.** The previous Railway deployment was intentionally removed because of recurring costs; none is active. Production hosting requires separate explicit approval. No paid infrastructure solely for synthetic-data demonstrations.
4. **Budget.** Development, testing and verification remain at $0 (permanent).
5. **Performance.** The full-scale performance requirements are retained. They are not removed, weakened or silently waived.
6. **Objective.** Actual operational attendance tracking as soon as safely possible, preferably by December 31, 2026.

**2026-12-24, second message:**

1. **Approval in principle**, subject to revisions R1–R10 (§2).
2. **Proposed initial capacity:** 15 employees and 3 kiosks.
3. **Initial scope:**
   - user account and employee profile lifecycle;
   - bidirectional account–profile linking (UI deferred until after go-live, approved 2026-12-24);
   - safe deletion of mistakenly created or unused records (deferred until after go-live, approved 2026-12-24);
   - organization assignments and scheduling;
   - kiosk registration, configuration and PIN management;
   - employee clock-in/out, attendance administration and timesheets.
4. **Authorized work:** B1 (this documentation) and B2 preparation (§9). Hosting authorization remains pending until the application is deployment-ready.
5. **Target:** complete as much implementation as possible by December 31, with operational deployment in early January once the applicable requirements are satisfied.

**2026-12-24, third message (confirmed requirements):**

1. **Organization.** IOK Foundation is the legal employer (Institute of Knowledge Foundation; DECISIONS, Phase 2 organizational clarification). IOK Foundation and IOK Islamic School are Programs.
2. **Initial workforce.** Approximately 10–12 employees.
3. **Tablets.** IOK has two Samsung tablets.
4. **Performance machine.** An existing PC is available for performance testing. It has not yet been qualified (REFERENCE-MACHINE.md). On 2026-12-25 the Owner specified it: their M3 MacBook.
5. **Hosting.** Production hosting will use Railway, with minimal recurring costs. Expenditure needs separate authorization; plan, monthly cap and backups remain pending (D-I5).
6. **Monthly exports.** Monthly exports of complete attendance and timesheet records are required for historical retention. An initial manual workflow is proposed in §13; automated exports are deferred. The export format and implementation batch remain pending (D-I15).
7. **Retention.** Monthly exports do not permit early deletion of legally required employment records (§13.4).
8. **B2 authorized.** Implementation of B2 (§9.4) is authorized, on its own branch and PR, without merge authorization. The physical device session requires the Owner (§9.5).

## 2. Required revisions and where each is addressed

| #   | Owner revision                                                                                                                     | Section                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| R1  | Preserve all mandatory functional, privacy, security, integrity and recovery requirements                                          | §4                     |
| R2  | Separate initial-workforce and full-scale performance acceptance; retain full scale; document proposed deferrals and justification | §5                     |
| R3  | Initial performance verification covers simultaneous kiosks, historical recalculation and sustained workloads                      | §5.1 (IP-1 to IP-5)    |
| R4  | Accuracy: raw-event preservation, calculations against independently verified expected results, investigated paper discrepancies   | §6                     |
| R5  | Bidirectional linking before go-live                                                                                               | §7 (B4 before go-live) |
| R6  | Reassess the 28–40 h deletion estimate; detailed breakdown; simpler compliant design; preserve history and database protections    | §8                     |
| R7  | Chrome; evaluate native Android screen pinning before paid device management                                                       | §9.2                   |
| R8  | Expansion conditions matched to the risks each expansion introduces                                                                | §5.4                   |
| R9  | PR #50 untouched, subject to successful initial-workforce performance acceptance                                                   | §5.5                   |
| R10 | No Railway or other paid infrastructure; hosting pending until deployment-ready                                                    | §10                    |

## 3. Initial scope (proposed limits)

| Item                                       | Proposed limit                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Active Persons with an attendance identity | ≤ 15                                                                                                                                       |
| Kiosk tablets                              | ≤ 3 (proposed limit). IOK has two Samsung tablets. At IOK work locations, Chrome on Android                                                |
| Programs                                   | IOK Foundation and IOK Islamic School (confirmed), under the legal employer IOK Foundation (confirmed). Exact Program record names: D-I12. |
| Attendance mode                            | TIMED only. PRESENCE (Salah) is not in the initial scope.                                                                                  |
| Age-protected persons (minors)             | None                                                                                                                                       |
| Volunteers                                 | None                                                                                                                                       |
| Program-scoped managers                    | None beyond those needed for the two Programs. Confirmation is pending (D-I11).                                                            |
| Payroll                                    | Not produced. Timesheets remain "not payroll figures".                                                                                     |
| Parallel record                            | IOK's current paper attendance continues until the Owner retires it (§6.3, decision E7)                                                    |

Leaving any limit triggers the matching expansion condition in §5.4.

## 4. Mandatory requirements (not reduced for the initial deployment)

**Functional and integrity**

- Every functional, integrity, concurrency, idempotency, security and privacy assertion in the automated suites. These are always enforced (PERF-TIMING-POLICY §2).
- All four CI checks must be green on the release commit. No test is skipped or weakened.
- Raw attendance events are append-only. Corrections and voids are separate audited records, enforced by database triggers.
- Self-approval and self-entry prevention, the reopen and override rules, and the audit trails.
- One Person per human being, with a clean duplicate review.

**Security**

- MFA for Owners and Admins. Two Owners and an approved emergency recovery procedure.
- PIN protection: peppered hashes and lockout. A kiosk PIN is never a user session.
- **TF3 / B13-5:** separate migration and runtime database roles. The runtime role cannot run DDL, bypass triggers or truncate.
- **TF1 and TF2:** code merged in PR #74; the Owner's closure ruling is pending.
- **Phase 3 production controls:**
  - D-5: audit of cross-Program BUSY disclosures. Approved "before production"; both Programs make it relevant.
  - P38C-L2: per-route rate limit on schedule-move previews.
  - F3 (4): Owner sign-off.
  - D-10 (Next.js 16.4.6) is done.
  - D-8 and D-G13 apply only before safeguarding activation, which stays inactive.
- Deployment checks D-1 to D-16, recorded with date and operator.

**Privacy**

- P4-R1: interim retention statement.
- P4-R3: privacy sign-off for attendance and kiosk data.
- P4-R2: the kiosk network and device runbook.
- No minors' data in the initial scope.

**Recovery**

- Provider backups.
- A restore drill within the approved RPO and RTO (E10). The restored database passes D-15 and D-16.
- `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER` escrowed offline, separately from backups.

**Performance**

- The user-facing latency thresholds keep their existing values (§5.1).
- The timing-policy rule that a production release needs a reference run (PERF-TIMING-POLICY §4.1(5)) applies to the initial-workforce workload (§5.1, IP-5).

**Physical devices:** the tablet verification in §9.3 runs on each tablet model, first locally and then against the deployment.

**Formal acceptance:** Phases 1 and 2 are formally accepted by the Owner before go-live (D-I9).

**Rulings with no code (pending, D-I9):**

- TF4: defer the database-level reopen guard, since the API enforces it.
- TF5: not applicable on a fresh database (E11).
- TF6: accept the fresh-database form for a first deployment (E8).

## 5. Performance acceptance: initial workforce and full scale

The two sets are separate. Passing the initial-workforce set authorizes nothing beyond the §3 limits. The full-scale set is unchanged, stays **Open** in the gate tables, and is required before the expansion conditions in §5.4.

### 5.1 Initial-workforce performance acceptance (proposed; IP-1 to IP-5)

**Common rules**

- Thresholds are the existing values wherever an existing threshold applies; none is relaxed. New thresholds are marked _(new, proposed)_.
- Runs use enforce mode.
- Each workload is seeded synthetically at **at least** the initial limits: 15 Persons with attendance identities across 2 Programs, 3 enrolled devices, published schedules, an organization policy, 2 supervisors, and 62 days of history.
- The workloads are new perf specs in B6. The existing full-scale specs are not edited.

**IP-1: Simultaneous kiosk use (shift start)**

- **Workload:**
  - 3 devices; 15 identities.
  - Shift-start burst: all 15 identify and clock in within one window, 5 per device, back to back on each device and concurrent across devices.
  - Then the same at shift end.
  - Plus adversarial cases:
    - the same Person at two devices at once;
    - a double tap;
    - a Retry after "Not confirmed".
- **Pass criteria (existing thresholds unless marked):**
  - identify p50 ≤ 250 ms, p95 ≤ 600 ms;
  - action p50 ≤ 150 ms, p95 ≤ 400 ms;
  - capture Person-lock hold p95 ≤ 15 ms;
  - the whole 15-capture burst completes within 1.5 s _(the existing burst bound, applied to 15 captures over 3 devices)_;
  - each capture is recorded exactly once; no 5xx response; no lock or serialization timeout;
  - adversarial cases produce exactly one recorded event per intended action.

**IP-2: Historical recalculation**

- **Workload:** a policy-version change covering all 15 Persons over the maximum recalculation window. That is 62 days × 15 = 930 Person-days, run as two committed recalculations within the existing 500-Person-day limit (`ATTENDANCE_RECALCULATION_MAX_DAYS_BACK = 62`, `MAX_PERSON_DAYS = 500`). Kiosk captures run concurrently, as in IP-1.
- **Pass criteria:**
  - Every recalculated Person-day equals a fresh derivation of the same raw events under the new policy (the §6.2 oracle comparison).
  - Preview p95 ≤ 10 s and commit p95 ≤ 30 s per 500-Person-day recalculation _(new, proposed)_.
  - Concurrent captures still meet the IP-1 thresholds.
  - No approved day changes without the existing invalidation and reopen rules.

**IP-3: Derivation backlog and daily cycle**

- **Workload:**
  - a backlog of 15 × 31 = 465 Person-days;
  - one operating day: 15 Persons, 4 captures each.
- **Pass criteria:**
  - the backlog is derived correctly in ≤ 60 s _(new, proposed)_;
  - one day's captures are derived within one job interval (15 minutes, the default);
  - no job run fails;
  - the leader lock is held by exactly one instance.

**IP-4: Sustained operational workload**

- **Workload:** a continuous run of at least 2 hours, at three times the expected initial peak, with background jobs enabled at the minimum interval (60 s). It includes:
  - captures from 3 devices;
  - daily-list and timesheet reads by 2 supervisors;
  - one recalculation;
  - an approval cycle.
- **Pass criteria:**
  - day-read p95 ≤ 300 ms (existing);
  - kiosk thresholds as in IP-1;
  - the p95 of the last 15 minutes is no more than 20% above that of the first 15 minutes _(new, proposed)_;
  - database connections and API memory stay flat, with no monotonic growth;
  - 0 failed jobs, 0 errors and 0 lock waits above the lock-hold threshold.

**IP-5: Run protocol**

- **Machine:** a qualified existing machine nominated by the Owner, as in REFERENCE-MACHINE.md: dedicated CPU and storage, no competing load.
- **Runs:**
  - IP-1 to IP-3: 10 of 10 runs;
  - IP-4: 2 runs;
  - on the release candidate commit.
- **Records:** every miss is recorded. Results are reported as local reference runs, never as CI.
- **Blocker:** if no qualified $0 machine is available, this is a named blocker for the Owner (D-I6). A shared or noisy machine does not substitute.

### 5.2 Full-scale performance acceptance (retained unchanged)

**P4-R4 gates** (enforce mode, 10 of 10 runs, on a reference machine):

- presence consumer ≥ 50 Person-days/s;
- presence lock hold p95 ≤ 15 ms;
- derivation ≥ 50 Person-days/s;
- backlog recovery ≥ 50 Person-days/s.

**The existing perf specs at their existing workloads:**

- presence: 400 Persons;
- derivation: 200 + 30 kiosk Persons;
- jobs: 400;
- capture: burst of 10 devices;
- kiosk performance: peak burst;
- day read;
- the S31 scale run: 400 Persons, 800 assignments.

**D-7:** the overlaps-page query fix, approved "before production". §5.3 proposes deferring it to expansion.

**Measured state:**

- lock hold passes 4 of 10 runs;
- derivation is 33–40 Person-days/s;
- no reference machine is qualified.

These gates remain **Open**.

### 5.3 Proposed deferrals to expansion (pending, D-I2)

Each deferral would be recorded as **"deferred to expansion"**, never as waived or closed, with the matching condition in §5.4.

| Requirement                                                                                                                                           | Justification at ≤ 15 Persons and ≤ 3 kiosks                                                                                                                                        | Initial-workforce replacement           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| P4-R4 throughput gates: presence consumer, derivation, backlog recovery                                                                               | 15 Persons produce about 15–45 Person-days a day. At the measured 33–40 Person-days/s that is about 1 s of work per 15-minute cycle. The gates size a workforce 15–25 times larger. | IP-2, IP-3, IP-4                        |
| P4-R4 presence lock hold at the 400-Person workload                                                                                                   | Presence mode is out of the initial scope (§3)                                                                                                                                      | IP-1 lock hold, same 15 ms threshold    |
| Capture and kiosk-performance specs at their 10-device workloads                                                                                      | 3 devices                                                                                                                                                                           | IP-1, same latency thresholds           |
| S31 scale run                                                                                                                                         | A scale test by definition                                                                                                                                                          | None; required before expansion         |
| D-7 overlaps query at worst-case density                                                                                                              | Correct results; a management page only; worst-case density needs many concurrent overlapping assignments                                                                           | None; required before expansion         |
| Phase 4.9 parts for features outside the initial scope: presence/Salah, minors and age protection, volunteers, third Program, Program-scoped managers | These features are not enabled                                                                                                                                                      | Required before each feature is enabled |

### 5.4 Expansion conditions, by the risk each introduces (proposed, pending D-I2)

| Expansion                                                                 | Risk introduced                                                   | Required before expanding                                                                                           |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| More than 15 active attendance identities, or growth in daily Person-days | Derivation, backlog and job throughput                            | P4-R4 derivation and backlog-recovery gates; IP-3 rerun at the new size                                             |
| More than 3 kiosks, or larger shift-start bursts                          | Capture contention and lock hold                                  | Capture and kiosk-performance specs at their full workloads; lock-hold gate; IP-1 at the new device count           |
| Denser schedules or more than 15 scheduled Persons                        | Overlaps-page query cost                                          | D-7 fix                                                                                                             |
| Approaching full organization size                                        | Overall scale                                                     | S31 run; all four P4-R4 gates                                                                                       |
| PRESENCE mode (Salah)                                                     | Presence consumer throughput and presence lock hold               | P4-R4 presence gates; Phase 4.9 presence parts                                                                      |
| Any minor (age-protected Person)                                          | Minors' privacy                                                   | Phase 4.9 minors and age-protection acceptance; safeguarding activation prerequisites (D-8, D-G13) where applicable |
| Any volunteer                                                             | Volunteer service rules (supervisor approval, no double counting) | Phase 4.9 volunteer acceptance                                                                                      |
| A third Program, or Program-scoped managers beyond the initial set        | Scoping and disclosure across Programs                            | Phase 4.9 scoping parts; D-5 evidence reviewed at the new scope                                                     |
| Phase 5 or 6 (payroll)                                                    | Payroll correctness                                               | Their own phase gates (not started)                                                                                 |
| The Owner declares "full production"                                      | All                                                               | Every deferred item                                                                                                 |

**Optional safeguard (Owner's choice, D-I2):** a code-level warning when more than 15 attendance identities are active (about 2–3 h). Otherwise a monthly runbook check.

### 5.5 PR #50

- **State:** PR #50 stays **untouched** (R9).
- **Before go-live:** not needed. If IP-1 lock hold fails, PR #50's O1/O2 are the first candidate fix. Bringing it forward needs separate Owner authorization.
- **For full scale:** necessary but not sufficient. Closing P4-R4 also needs O3, a derivation query reduction, and 10 of 10 runs on a qualified machine.
- **After go-live:** an "expansion performance" batch (24–48 h, outcome uncertain until measured) is proposed. It requires separate authorization.

## 6. Attendance accuracy acceptance (revised; pending D-I1)

The earlier "±5 minutes on 98% of days" tolerance is withdrawn. Accuracy is accepted on three separate bases.

### 6.1 Raw-event preservation (go-live and operational)

**Before go-live:**

- On the deployed database, the no-update/no-delete triggers on attendance events are verified by D-15/D-16 and a probe on a synthetic row before real use.
- A capture records:
  - the device's original timestamp;
  - the server receive time;
  - the device;
  - the method (kiosk or manual);
  - the actor.
- Corrections and voids never alter the original row.

**Daily (operational):**

- Every capture the tablet confirmed as "Recorded" exists as exactly one event.
- No event exists without a capture or an audited manual entry.
- Events are checked against the daily list and the audit log.

**Pass:** 0 missing, 0 duplicate and 0 altered raw events.

### 6.2 Calculation correctness against independently verified results

**Golden scenario set (before go-live)**

- A set of synthetic person-days whose expected results are computed **independently of the derivation code**:
  - by hand, by the HR officer or Owner, on a worksheet;
  - and by a small separate oracle written from the policy documents, not from the derivation implementation.
- **Minimum coverage:**
  - a normal day;
  - paid and unpaid breaks, with no double deduction;
  - an early arrival and a late departure under the configured policy;
  - a missing clock-out;
  - a correction and a void;
  - a manual entry;
  - overlapping authorized assignments in both Programs, with physical time counted once;
  - an unscheduled punch, which is flagged and not guessed;
  - a policy-version change followed by recalculation;
  - a day spanning the America/Toronto DST boundary.
- **Pass:** 100% match on the release build, including on IP-2 recalculated days.

**Operational sampling**

- Each week, the HR officer recomputes a sample of real person-days from the raw events and the policy, at least 3 per Program.
- **Pass:** every mismatch is investigated. A system defect stops the parallel-record retirement until it is fixed and re-verified.

### 6.3 Reconciliation with the paper record (operational window)

**Comparison**

- For every person-day in the window, the system's raw events and net working time are compared with the paper record.
- Paper is **not** presumed correct.

**Classification:** every discrepancy larger than the clock's display granularity (1 minute) is investigated and classified as one of:

- paper error;
- usage error (forgotten punch, wrong action, wrong person);
- configuration error (schedule, policy, assignment);
- system defect.

**Handling**

- Usage and configuration errors are corrected through audited corrections and configuration changes, and the cause is addressed (training or setup).
- System defects are fixed and re-verified through §6.2.

**Pass, to retire the paper record (Owner sign-off):**

- 0 unexplained discrepancies;
- 0 open system defects;
- every day approved or carrying a recorded reason.

**Window:** at least 2 weeks (proposed; pending D-I1).

## 7. Go-live gate and operational acceptance (proposed; pending D-I1)

### 7.1 Go-live gate (all before the first real clock-in)

| #   | Criterion                                                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | **Release quality.** 4 CI checks green on the release commit. Local integration and browser suites pass on 2 consecutive runs. gitleaks is clean. No open Critical or High finding.                                                |
| G2  | **Initial-workforce performance.** IP-1 to IP-5 (§5.1) pass.                                                                                                                                                                       |
| G3  | **Accuracy.** §6.1 preservation verified on the deployed database; §6.2 golden set at 100%.                                                                                                                                        |
| G4  | **Physical tablets.** §9.3 passes, locally and against the deployment.                                                                                                                                                             |
| G5  | **Network.** Check D-4. IOK Wi-Fi captures are not flagged; a hotspot capture is flagged `NETWORK_UNEXPECTED`; IOK egress IPs are recorded (P4-R2).                                                                                |
| G6  | **Security.** D-1 to D-16; the TF3 role split verified; D-5 and P38C-L2 implemented; MFA for all Owners and Admins; 2 Owners; emergency recovery; secret escrow.                                                                   |
| G7  | **Recovery.** Backups enabled; restore drill within the approved RPO/RTO; the restored database passes D-15/D-16.                                                                                                                  |
| G8  | **Privacy.** P4-R1 and P4-R3 recorded; no minors' data.                                                                                                                                                                            |
| G9  | **Setup data.** Each employee is entered once with the correct Program, assignment, published schedule, attendance number and PIN, linked where applicable. Policy and binding are saved at least one day before go-live (P4-D34). |
| G10 | **Functional walkthrough.** All initial-scope capabilities on the release build, using the existing linking, deactivation and reactivation (B4 and B5 deferred, approved 2026-12-24).                                              |

### 7.2 Operational acceptance (parallel window)

| #   | Criterion                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------- |
| O1  | §6.1: 0 lost, duplicate or altered raw events                                                           |
| O2  | §6.2 weekly sampling and §6.3 reconciliation pass                                                       |
| O3  | Every captured day is derived within 20 minutes, checked daily against the jobs status                  |
| O4  | Live latency: identify → confirm → "Recorded" p95 ≤ 2 s over 20 sampled punches per tablet _(proposed)_ |
| O5  | Tablets: 0 unplanned re-enrollments; no unexplained outage over 15 minutes                              |
| O6  | 0 self-approvals; weekly audit review; 0 integrity-check failures                                       |
| O7  | Every day approved or carrying a recorded reason. The paper record is retired only by Owner sign-off.   |

## 8. Safe deletion: reassessment (R6)

### 8.1 Current protections (must be preserved)

**Database protections**

- About 31 foreign keys point to `users` and about 34 to `persons`, almost all `RESTRICT`.
- `users` has no delete trigger, but the `RESTRICT` keys protect it.
- No-delete triggers:
  - `identity_no_delete`: invitations, invitation roles, MFA challenges, reset tokens, recovery codes, TOTP credentials;
  - `workforce_no_delete`: persons, contact points, emergency contacts, protected details, engagements, assignments, supervision, Program oversight;
  - `user_role_grants_no_delete`;
  - the attendance, schedule, kiosk, organization and document no-delete functions.
- Append-only:
  - `workforce_append_only`: workforce revisions, duplicate reviews;
  - link history;
  - audit events, also protected by `REVOKE UPDATE, DELETE, TRUNCATE`.
- D-16 expects `security_definer_count = 0`.

**Approved documents that forbid deletion**

- USER-ADMINISTRATION "No deletion";
- PEOPLE "Nothing is ever deleted";
- the phase-2 API contract §10.

Permanent deletion therefore **amends** approved decisions. That amendment is the Owner's decision D-I3. The 2026-12-24 decision states the principle only.

**Facts that make a narrow purge possible**

- `audit_events.actor_user_id` is not a foreign key, and audit details hold identifiers only. Audit history survives a purge unchanged, with no personal data in it.
- An invited, never-activated account has an invitation and invitation roles but **no** role grants: grants are created only on activation (`invitation.service.ts`).
- Workforce revisions hold names, so a purged profile's revisions are removed with it.

### 8.2 Is a simpler compliant design possible? Yes: Option A (recommended)

The 28–40 h estimate assumed broad eligibility, including profiles whose engagements were cancelled as entered in error. Tightening eligibility to records that **never had any history** removes most of the risk and the work.

**Option A eligibility (computed by the API under row locks and re-checked in the database):**

**User account:**

- status `INVITED`; never activated; no credential, session, MFA or role grant;
- no audit event with it as actor;
- never linked to a Person, with no link history.

Removed with it: its invitations and invitation roles. The email becomes reusable.

**Employee profile:** none of the following, current or historical:

- engagement or assignment;
- attendance identity, number reservation or PIN;
- schedule or coverage;
- supervision or Program oversight;
- document;
- notification;
- link or link history;
- role as merge target, or as candidate in another Person's duplicate review.

Removed with it: its contact points, emergency contacts, protected details, workforce revisions and its own duplicate reviews.

**Anything else is not eligible:** it is deactivated and archived as today.

**Mechanism**

- The existing trigger functions are kept and narrowly amended. A DELETE is allowed only when:
  - a transaction-local marker (`set_config('iok.purge_*', <id>, true)`) names the row's owning user or Person; **and**
  - the database eligibility re-check for that user or Person passes.
- Every other DELETE is refused exactly as today.
- No SECURITY DEFINER function is added (D-16 stays at 0); function pins are updated.
- It works for the runtime role under the TF3 split. The audit-event protections are unchanged.

**Authorization**

- A new `records.purge` permission, held by the Owner only.
- MFA session, a reason, and a typed confirmation of the name.

**Audit**

- One `identity.user.purged` or `workforce.person.purged` event, holding identifiers and the reason only.

**User interface**

- "Delete permanently" is shown only when the eligibility endpoint allows it.
- Otherwise the blocking history is listed and "Deactivate" is offered.

**Backups:** purged data remains in backups until they expire. This is stated in the P4-R1 privacy note.

### 8.3 Option A implementation breakdown (estimate)

| Step | Work                                                                                                                                                           | Hours     |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 1    | Design checkpoint: eligibility rules, trigger amendment, documentation amendments (USER-ADMINISTRATION, PEOPLE, API contract) for Owner approval               | 2         |
| 2    | Migration: marker-gated trigger amendments, database eligibility functions, permission seed; function-pin and check updates (D-16, `rehearsal-guard-pins.tsv`) | 4–6       |
| 3    | Database tests: ineligible refusals; direct SQL without marker refused; marker for a different id refused; audit protections unchanged; runtime-role behaviour | 2–3       |
| 4    | API: eligibility endpoints (user, Person) listing blocking history; purge endpoints with row locks, MFA, reason, confirmation, audit, idempotency              | 4–6       |
| 5    | Integration and race tests: an engagement, link or identity created concurrently blocks the purge; replay; permissions; no personal data in audit              | 3–4       |
| 6    | Web: action, eligibility explanation, confirmation dialog; e2e and accessibility                                                                               | 3–4       |
| 7    | Documentation; independent review; full regression                                                                                                             | 2–3       |
|      | **Total**                                                                                                                                                      | **20–28** |

**Comparison**

- **Option B** (also profiles whose engagements were cancelled as entered in error): about 30–42 h. It reaches into engagement, assignment and revision history, and it is the riskier design. It is not recommended for the initial deployment.
- **Deactivation only (no deletion):** 0 h, but it does not meet the 2026-12-24 decision.

**B5 is deferred until after the initial operational deployment (Owner approval, 2026-12-24).** The Option A design and estimate above stand for that later batch.

## 9. Kiosk tablets: Chrome, screen pinning, and B2

### 9.1 What the kiosk needs today (facts)

- **Platform requirements:** a secure context (https, or `localhost`), WebCrypto and IndexedDB. The device key lives in IndexedDB for the site address.
- **No offline queue** (P4-D8). With no connection, the kiosk shows "Not recorded".
- **Not yet built:**
  - a web app manifest;
  - `navigator.storage.persist()`;
  - Screen Wake Lock;
  - a device-status panel.

### 9.2 Device management order (R7)

1. **Chrome on Android** is the only supported kiosk browser for the initial deployment.
2. **Native Android screen pinning** (app pinning) is evaluated first.
   - It is built into Android, $0. On Samsung tablets it is usually under Settings → Security and privacy → Other security settings → Pin app/windows; the exact path is verified on the device.
   - "Ask for PIN before unpinning" is enabled.
   - **Evaluate:**
     - whether navigation away, notifications and the status bar are contained;
     - behaviour after reboot (pinning does not survive a reboot, so the re-pin step goes in the runbook);
     - behaviour after screen sleep;
     - whether the installed kiosk (B2 manifest) can be pinned.
3. **Paid device management** (for example a Knox or MDM licence) is considered **only** if pinning fails a §9.3 criterion that matters operationally. It requires Owner approval of the cost (D-I7).

### 9.3 Physical tablet verification protocol

**Revised 2026-12-25 (Owner direction):** both tablets are verified directly against the Railway HTTPS deployment during synthetic-data acceptance; there is no USB, ADB or local-HTTPS session. The procedure is KIOSK-TABLET-VERIFICATION.md (B2 PR). T2 is shown by T3 and T4 (the key survives reboots and sleep). The table below is kept as the summary.

| #   | Check                              | Pass                                                                                                |
| --- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| T1  | Enrollment and device key          | Enrolls; key is non-extractable; identity is shown on the status panel                              |
| T2  | Persistent storage                 | `storage.persist()` granted, shown on the status panel                                              |
| T3  | Reboots                            | The device key survives 3 reboots; no re-enrollment                                                 |
| T4  | Sleep                              | The key survives a 12-hour sleep; the kiosk resumes ready                                           |
| T5  | Screen awake                       | Wake lock held in operating hours; re-acquired after visibility changes                             |
| T6  | Pinning                            | Navigation away is blocked; unpinning needs the device PIN; the re-pin procedure after reboot works |
| T7  | Wi-Fi off                          | Shows "Not recorded"; nothing is recorded                                                           |
| T8  | Uncertain outcome                  | "Not confirmed" then Retry records exactly one event                                                |
| T9  | Lost-device revoke                 | Takes effect on the tablet in ≤ 5 minutes                                                           |
| T10 | Time zone and clock                | America/Toronto; automatic time on                                                                  |
| T11 | PIN pad                            | Usable at the mounted angle; screen-reader basics; no PIN echoed or stored                          |
| T12 | Network flagging (deployment only) | IOK Wi-Fi not flagged; hotspot flagged                                                              |

### 9.4 B2 implementation specification (implementation authorized 2026-12-24; merge not authorized)

**Reduced 2026-12-24 (§11, B2-min):** only items 2 and 3, with their unit tests and the existing kiosk e2e, before go-live. Items 1, 4, the tablet test project and 6 beyond the §9.3 protocol are deferred unless the device session shows they are needed.

**Scope:** `apps/web` only. No API, contract, schema or migration change.

1. **Web app manifest for the kiosk.**
   - `start_url` and `scope` are `/kiosk`; `display` is standalone or fullscreen; orientation is set by the Owner's mounting.
   - Icons: a neutral placeholder until the IOK logo is supplied.
   - It is served without changing the CSP or the `proxy.ts` matcher semantics, verified by test.
   - **No service worker** (P4-D8, no offline queue).
   - Whether Chrome on the tablet offers installation without a service worker is **an assumption to verify on the device**. Pinning a normal Chrome tab is the fallback.
2. **Persistent storage.**
   - Request `navigator.storage.persist()` after enrollment and at kiosk load.
   - Report `persisted()` as granted, not granted or unsupported.
   - Not granted is a visible warning, not a block.
3. **Screen Wake Lock.**
   - Acquire while the kiosk is ready.
   - Re-acquire on `visibilitychange`.
   - Report the status.
   - Unsupported falls back to the device's screen-timeout setting in the runbook.
4. **Device status panel.**
   - A small panel on the kiosk, reachable without a PIN, showing:
     - enrolled or not;
     - the device label already shown to the kiosk;
     - storage persistence;
     - wake lock;
     - secure context;
     - online state;
     - app version.
   - No Person data, PIN or key material.
5. **Tests.**
   - Unit tests for the persistence and wake-lock helpers, with the browser APIs mocked, including the unsupported and denied paths.
   - A Playwright project with an Android tablet descriptor (a Galaxy Tab profile, Chromium) running the existing kiosk e2e and an accessibility scan.
   - All $0, local, plus automatic CI.
6. **Documentation.** The §9.3 protocol as a runbook page (P4-R2 kiosk runbook structure).

**Estimate:** 10–14 h of code and tests, plus 4–6 h on the physical device.

### 9.5 Physical testing that requires the Owner

- both tablets on site with IOK Wi-Fi and a phone hotspot, on Dec 29 (synthetic acceptance) and Dec 30 (re-enrollment);
- the tablet screen-lock PIN, pinning settings and mounting position;
- an overnight sleep (T4) and 3 reboots (T3);
- an administrator on a laptop or phone for enrollment codes, suspend and revoke.

Synthetic people and PINs only until the database is reinitialized.

## 10. Deployment planning ($0 until hosting is approved)

**Before hosting approval:**

- Development and verification stay local:
  - Docker PostgreSQL 17;
  - local suites, Playwright and gitleaks;
  - free automatic CI on the public repository;
  - initial-workforce performance runs on a nominated existing machine.
- No hosting, Railway project, domain, database or paid service is created (R10).

**Deployment-ready** means:

- B2–B6 are merged;
- the go-live criteria that can be met locally (G1–G3, local G4, G10) pass;
- the deployment runbook is current.

Only then is the hosting decision (D-I5, E4) requested.

### 10.1 Railway facts (Railway documentation, retrieved 2026-12-25)

**Pricing:**

- Hobby is $5/month with $5 of usage included; the bill is the larger of $5 and usage.
- Pro is $20/month per workspace with $20 of usage included; seats are included.
- Usage is billed per second: $10 per GB of RAM per month, $20 per vCPU per month, $0.15 per GB of volume per month, $0.05 per GB of egress.

**Hobby limits:**

- at most 48 GB of RAM and 48 vCPU per service;
- volumes up to 5 GB;
- 2 custom domains.

**Spending controls (all plans):**

- an email alert, plus a hard limit with a $10 minimum;
- **reaching the hard limit takes every service offline**, so set it well above the expected bill.

**Backups:**

- Volume backups are available beyond Pro. On Pro, database templates start with daily, weekly and monthly schedules. **On Hobby they must be turned on manually.**
- Daily backups are kept 6 days, weekly 27 days, monthly 89 days.
- Restore is in place or into a new service. Backups are priced like volumes.
- Point-in-time recovery for PostgreSQL is documented with about a 4-week window; no plan restriction is stated.

**PostgreSQL:**

- A one-click service, private by default, with direct connections.
- PgBouncer is optional; if added, migrations must use the unpooled URL. We do not add it: the job leader needs a session connection.
- The major version is chosen by image tag; 14–17 are supported for upgrades. The exact tag for 17 is to be confirmed at provisioning.

**Networking and deployment:**

- Private networking at `<service>.railway.internal`; a public domain is opt-in.
- Pre-deploy commands run migrations before a deployment, and a failure stops it.
- HTTP health checks.

**Regions:** US West, US East (Virginia), EU West and Southeast Asia. There is no Canada region; US East is closest.

**Not verified in the docs:**

- the default PostgreSQL version;
- the default replica count (assumed 1);
- region choice on Hobby;
- the exact railway.app domain format.

### 10.2 Minimum viable configuration and estimate (pending expenditure approval)

**Configuration:**

- **Plan:** Hobby.
- **Region:** US East.
- **Services:**
  - `web`: public, Railway domain, 1 replica;
  - `api`: no public domain, 1 replica, pre-deploy migration as the owner role, runtime role in `DATABASE_URL`;
  - PostgreSQL 17: private, no TCP proxy, daily and weekly backup schedules turned on, point-in-time recovery evaluated at provisioning.
- **Spending alert:** $15.
- **Hard limit:** proposed $40, to avoid an outage from a low cap (Owner decision).

**Estimate:**

- usage about $5–12/month, so a Hobby bill of about **$5–12/month**;
- Pro would be about $20/month;
- the restore drill adds a few cents for a short-lived restored service.

These are estimates from documented unit prices and assumed average usage, not a quote.

**Runtime constraints** (DEPLOYMENT.md §1–§2):

- **One API instance.** The rate limiter is in-memory, and the attendance job leader uses a session-level advisory lock.
- **A direct, session-mode database connection.** It cannot go through a transaction pooler.
- The `ATTENDANCE_JOBS_*` settings are documented in DEPLOYMENT.md §2.

**After approval (B7):**

- create the services;
- secrets and escrow;
- role split;
- D-1 to D-16;
- the Owners;
- restore drill;
- domain.

**Go-live setup (B8):**

- data entry;
- schedule publication;
- policy and binding saved the day before;
- on-site enrollment;
- G4 and G5.

## 11. December 31 critical path (proposed; revised 2026-12-25)

**Owner direction (2026-12-24):** December 31, 2026 is the hard operational deadline: about 10–12 employees and the two existing Samsung tablets, with paper records in parallel.

**Approved:** B4 (bidirectional linking UI) and B5 (safe permanent deletion) are deferred until after the initial operational deployment. The existing linking, deactivation and reactivation are used meanwhile.

**Proposed, not approved:** the other deferrals the Owner listed:

- monthly exports, as a separate batch before January month-end (§13);
- nonessential kiosk installation and diagnostic enhancements;
- full-scale performance and PR #50;
- nonessential documentation and CI;
- unrelated phases.

| Batch   | Content (minimum)                                                                                                                                                                                                      | Engineering hours                | Status                      |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------------------- |
| B2-min  | `storage.persist()` and Screen Wake Lock with re-acquire, plus unit tests and the existing kiosk e2e. Anything else only if the device session shows it is needed. Manifest, status panel and tablet project deferred. | 4–6, plus a 3–4 h device session | Authorized (B2), reduced    |
| B3      | TF3/B13-5 runtime-role separation (grants, integration suite run as the runtime role, apply procedure); D-5 BUSY-disclosure audit; P38C-L2 preview limiter. Three parallel PRs.                                        | 14–22                            | Needs authorization         |
| B6-min  | Initial-workforce performance specs IP-1 to IP-4, the §6.2 golden set, PC qualification and IP-5 runs                                                                                                                  | 11–16                            | Needs authorization         |
| Release | Full local regression twice, plus CI, on the release commit                                                                                                                                                            | 3–4                              | —                           |
| B7      | Railway deployment (§10)                                                                                                                                                                                               | 6–8                              | Needs hosting authorization |
| B8      | Go-live setup support, on-site checks, day-one support                                                                                                                                                                 | 6–8                              | —                           |
|         | **Total before go-live**                                                                                                                                                                                               | **about 48–69**                  |                             |

**Approved planning decisions (Owner, 2026-12-25):**

- initial acceptance workload of 15 employees and 3 kiosks, with the full-scale requirements retained for expansion;
- a parallel paper attendance period of at least two weeks;
- D-7 deferred, provided initial-scale performance is verified; the original requirement stays recorded for expansion;
- nonessential kiosk enhancements deferred;
- monthly attendance exports as a separate batch, completed before January 31, 2027;
- all attendance records preserved; no automatic attendance deletion;
- adults only, no volunteers;
- the initial pilot is production and meets every applicable production safeguard;
- attendance numbers are used as employee numbers;
- IOK Foundation and IOK Islamic School are the two Programs, under IOK Foundation as legal employer.

**Owner direction on testing and hosting (2026-12-25):**

- **Tablets.** Both tablets are verified directly against the Railway HTTPS deployment, with no USB debugging, ADB or local HTTPS (KIOSK-TABLET-VERIFICATION.md).
- **Reference machine.** Qualification and the IP-5 runs use the Owner's M3 MacBook.
- **One Railway deployment.** It is used first for synthetic-data acceptance, then for production; there is no separate paid test environment. Before real onboarding, the synthetic data and test credentials are removed by reinitializing the database (below).
- **Real data.** No real employee data until every applicable production acceptance requirement passes.
- **Spending.** Railway expenditure needs the Owner's explicit approval before provisioning.

| Date             | Work                                                                                                                                                                                                                                                                                                                                                | Owner involvement                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Dec 25–26        | B3 (three parallel PRs), B2-min, B6 performance and golden tests built and verified locally; Railway preparation (§10.1); Draft PRs                                                                                                                                                                                                                 | Review                                                    |
| Dec 27           | Qualify the M3 MacBook (REFERENCE-MACHINE.md); fixes from review                                                                                                                                                                                                                                                                                    | MacBook about 2 h                                         |
| Dec 28           | Merge authorizations; release commit on `main`; full local regression twice plus CI; IP-1 to IP-4 reference runs on the release commit (into the night)                                                                                                                                                                                             | Merge and Railway expenditure approval; MacBook about 6 h |
| Dec 29           | Railway provisioned (after approval) from the release commit. **Synthetic acceptance:** role split, D-1 to D-16, synthetic Owner accounts with MFA, functional walkthrough (G10), restore drill (G7), both tablets T1–T11 against HTTPS. T4 overnight sleep starts.                                                                                 | About 4 h with both tablets on site                       |
| Dec 30 (morning) | T4 result. **Reinitialization:** drop the synthetic database and create a fresh one in the same PostgreSQL service; migrate as the owner role; re-apply the roles; generate new `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER` and escrow them; delete the synthetic manual backups; re-run D-9, D-14, D-15, D-16. Bootstrap the real Owners with MFA. | Owners about 1 h                                          |
| Dec 30 (day)     | Real data entry by IOK; schedules published; PINs issued; policy and binding saved (effective Dec 31, P4-D34); tablets re-enrolled (T1, T6, T12); a manual backup taken and listed; go/no-go                                                                                                                                                        | About 6 h of IOK staff time                               |
| **Dec 31**       | **First real clock-ins**, paper in parallel; day-one support; end-of-day reconciliation (§6.1, §6.3)                                                                                                                                                                                                                                                | Supervisors                                               |

**Restore drill.** The Dec 29 drill restores a backup of the synthetic database into a new service and runs the fingerprint checks; that proves the mechanism on the production deployment. Proposed (pending): after go-live, repeat it once on a real-data backup within the first week, then delete the restored copy.

**Fallbacks that keep December 31:**

- **A tablet fails and cannot be fixed by Dec 30:** supervisors record from paper with the existing audited manual entry until it passes.
- **A non-blocking defect:** fixed after go-live through the normal PR process.

**No fallback without an Owner decision:**

- Railway expenditure approval by Dec 28;
- the MacBook qualification and reference runs;
- the approved "before production" controls (TF3, D-5, P38C-L2).

## 12. Outstanding Owner decisions (PENDING unless marked APPROVED)

Items are pending except where a row says APPROVED. Recommendations are proposals.

| ID    | Decision                                                                                                                                                                                              | Proposal                           |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| D-I1  | Initial scope and acceptance. APPROVED 2026-12-25: 15/3 workload, at least 2 weeks of paper parallel, adults only. Pending: the go-live gate (§7.1), operational criteria (§7.2), accuracy bases (§6) | As written                         |
| D-I2  | Performance: IP-1 to IP-5 and their new (proposed) thresholds; the §5.3 deferrals other than D-7; expansion conditions; optional 15-identity warning                                                  | As written                         |
| D-I3  | Safe deletion after go-live (deferral APPROVED 2026-12-24). Pending: the amendment, Option A, `records.purge`, backups note                                                                           | Option A, after go-live            |
| D-I4  | Linking UI (B4) after go-live (deferral APPROVED 2026-12-24). Pending: its scope                                                                                                                      | As written, after go-live          |
| D-I5  | Hosting at deployment-ready (E4). Provider confirmed: Railway, minimal recurring cost. Pending: plan, monthly cap, backups, expenditure authorization; RPO and RTO (E10); domain                      | Requested only at deployment-ready |
| D-I6  | Reference machine: the Owner's M3 MacBook (confirmed 2026-12-25), after qualification under REFERENCE-MACHINE.md                                                                                      | Qualify Dec 27                     |
| D-I7  | Tablets: two Samsung tablets, verified against the Railway HTTPS deployment (confirmed 2026-12-25); model and versions to record; pinning first                                                       | Chrome plus pinning                |
| D-I8  | IOK public egress IPs (P4-R2)                                                                                                                                                                         | Owner to supply                    |
| D-I9  | Gate rulings: close TF1/TF2; defer TF4; TF5 not applicable (E11); TF6 fresh-database form (E8); F3 (4) sign-off; formal Phase 1 and 2 acceptance                                                      | As proposed                        |
| D-I10 | Privacy. APPROVED 2026-12-25: preserve all attendance records, no automatic deletion; adults only, no volunteers. Pending: P4-R1 statement text, P4-R3 sign-off                                       | As proposed                        |
| D-I11 | People: the two Owners; who links accounts and edits protected details (E6); a second schedule publisher                                                                                              | Owner to name                      |
| D-I12 | Organization. APPROVED 2026-12-25: two Programs under IOK Foundation as legal employer; attendance number as employee number (E9). Pending: exact Program record names                                | Owner to confirm                   |
| D-I13 | B2 implementation: authorized 2026-12-24. Pending: the device-session date and B2 merge authorization                                                                                                 | Session after the B2 PR is ready   |
| D-I14 | PR #50 stays untouched; the expansion performance batch only after initial acceptance                                                                                                                 | As written                         |
| D-I15 | Monthly export. APPROVED 2026-12-25: a separate batch, completed before January 31, 2027. Pending: format and batch scope                                                                             | §13.2 workflow as interim          |
| D-I16 | D-7. APPROVED 2026-12-25: deferred, provided initial-scale performance is verified; requirement stays recorded for expansion                                                                          | —                                  |
| D-I17 | Other proposed deferrals. APPROVED 2026-12-25: nonessential kiosk enhancements. Pending: full-scale performance and PR #50 (D-I14), documentation and CI, unrelated phases                            | Approve                            |
| D-I18 | Pilot status. APPROVED 2026-12-25: the pilot is production and meets all applicable safeguards; paper in parallel. Pending: RPO 24 h and RTO 4 h (E10)                                                | Approve                            |

The earlier MVP decisions E1–E11 (OPEN-DECISIONS §0ak) also remain pending. D-I items reference them where they overlap.

## 13. Monthly attendance export for historical retention (proposed; pending D-I15)

The Owner requires monthly exports of complete attendance and timesheet records for historical retention (§1). The format and the implementation batch are pending.

### 13.1 What exists today (facts)

- No export, download or print feature exists in the web app. Timesheet export was planned for Phase 6.
- The timesheet reads cover up to 31 days (`ATTENDANCE_TIMESHEET_DAYS_MAX`), so one calendar month fits one request. Program timesheets are paged at 10 Persons per page.
- The complete record (raw events, corrections, voids, approvals, policy versions, audit) is only available as a whole in the database. The backup and restore rehearsal tooling (BACKUP-RECOVERY.md; PR-2) can fingerprint and verify a restored copy.

### 13.2 Proposed initial manual workflow (no code)

Monthly, after the month is closed:

1. **Close the month.** Every person-day in the month is approved or has a recorded reason, and known corrections are made.
2. **Complete record (machine-readable).** An authorized operator takes an on-demand logical backup of the production database (`pg_dump` custom format), encrypts it, records its SHA-256, and stores it in two IOK-controlled locations under the same access rules as backups.
   - This is the only complete export available without new code. It holds every HRMS record, not only attendance, so it is protected like a backup.
   - Holding it on any local machine requires explicit Owner approval.
   - The first export is verified with a restore on a disposable database and the existing fingerprint checks.
3. **Human-readable summary.** For each Program, the program timesheet for the month, and each Person timesheet, are saved with the browser's "Print → Save as PDF". Without a print stylesheet the page navigation is printed too. That is acceptable for a first version; a print stylesheet is a small optional item for the export batch.
4. **Export register.** One line per month: month, date, operator, files, SHA-256 and storage locations.

**Effort:** about 1–2 hours a month for IOK; about 2–3 h of engineering to write the runbook page before the first month-end after go-live. It does not block go-live.

### 13.3 Deferred automated export (pending D-I15)

This is a later batch, with the format to be approved. It would be:

- a monthly CSV (or spreadsheet) export of person-day totals and raw events per Program;
- permission-scoped and audited;
- free of protected details.

Its estimate is to be produced when the format is decided.

### 13.4 Retention

- Exports are copies. They do not allow any record in the system to be deleted early, and they do not shorten any legally required retention period for employment records.
- This plan does not assume specific legal retention periods. IOK confirms them, for P4-R1 (D-I10).
- Permanent deletion stays limited to never-used records (§8).
