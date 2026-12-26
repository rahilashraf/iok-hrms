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
   - **Superseded (Owner, later on 2026-12-24):** December 31, 2026 is the hard operational target, subject to the mandatory security and recovery gates. See §11 for the schedule rule.

**2026-12-24, third message (confirmed requirements):**

1. **Organization.** IOK Foundation is the legal employer (Institute of Knowledge Foundation; DECISIONS, Phase 2 organizational clarification). IOK Foundation and IOK Islamic School are Programs.
2. **Initial workforce.** Approximately 10–12 employees.
3. **Tablets.** IOK has two Samsung tablets.
4. **Performance machine.** An existing PC is available for performance testing. On 2026-12-25 the Owner specified it: their M3 MacBook.
   - **Update, 2026-12-25 (Owner decision; DECISIONS.md, "Proportionate, risk-based acceptance"):** the MacBook session ran 10 scheduling smoke runs; all 10 passed. Formal qualification under REFERENCE-MACHINE.md **failed** (`cpuOutsideFivePercent`, 5 of 33 samples outside ±5%). Its disk values came from a defective capture and are not relied on. The session is kept as preliminary evidence and is not repeated. The MacBook is used for the initial-release runs with machine conditions recorded; it is not a qualified reference machine.
5. **Hosting.** Production hosting will use Railway, with minimal recurring costs. Expenditure needs separate authorization; plan, monthly cap and backups remain pending (D-I5).
6. **Monthly exports.** Monthly exports of complete attendance and timesheet records are required for historical retention. An initial manual workflow is proposed in §13; automated exports are deferred. The export format and implementation batch remain pending (D-I15).
7. **Retention.** Monthly exports do not permit early deletion of legally required employment records (§13.4).
8. **B2 authorized.** Implementation of B2 (§9.4) is authorized, on its own branch and PR, without merge authorization. The physical device session requires the Owner (§9.5).

## 2. Required revisions and where each is addressed

| #   | Owner revision                                                                                                                     | Section                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| R1  | Preserve all mandatory functional, privacy, security, integrity and recovery requirements                                          | §4                          |
| R2  | Separate initial-workforce and full-scale performance acceptance; retain full scale; document proposed deferrals and justification | §5                          |
| R3  | Initial performance verification covers simultaneous kiosks, historical recalculation and sustained workloads                      | §5.1 (IP-1 to IP-5)         |
| R4  | Accuracy: raw-event preservation, calculations against independently verified expected results, investigated paper discrepancies   | §6                          |
| R5  | Bidirectional linking before go-live                                                                                               | §7 (B4 deferred 2026-12-24) |
| R6  | Reassess the 28–40 h deletion estimate; detailed breakdown; simpler compliant design; preserve history and database protections    | §8                          |
| R7  | Chrome; evaluate native Android screen pinning before paid device management                                                       | §9.2                        |
| R8  | Expansion conditions matched to the risks each expansion introduces                                                                | §5.4                        |
| R9  | PR #50 untouched, subject to successful initial-workforce performance acceptance                                                   | §5.5                        |
| R10 | No Railway or other paid infrastructure; hosting pending until deployment-ready                                                    | §10                         |

## 3. Initial scope (proposed limits)

| Item                                       | Proposed limit                                                                                                                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active Persons with an attendance identity | ≤ 15                                                                                                                                                                          |
| Kiosk tablets                              | ≤ 3 (proposed limit). IOK has two Samsung tablets. At IOK work locations, Chrome on Android                                                                                   |
| Programs                                   | IOK Foundation and IOK Islamic School (confirmed), under the legal employer IOK Foundation (confirmed). Program record names: "IOK Foundation", "IOK Islamic School" (D-I12). |
| Attendance mode                            | TIMED only. PRESENCE (Salah) is not in the initial scope (Owner decision 2026-12-25).                                                                                         |
| Age-protected persons (minors)             | None                                                                                                                                                                          |
| Volunteers                                 | None                                                                                                                                                                          |
| Program-scoped managers                    | None beyond those needed for the two Programs. Sole Owner and administrator: Rahil Ashraf (D-I11, decided 2026-12-25).                                                        |
| Payroll                                    | Not produced. Timesheets remain "not payroll figures".                                                                                                                        |
| Parallel record                            | IOK's current paper attendance continues until the Owner retires it (§6.3, decision E7)                                                                                       |

Leaving any limit triggers the matching expansion condition in §5.4.

## 4. Mandatory requirements (not reduced for the initial deployment)

**Functional and integrity**

- Every functional, integrity, concurrency, idempotency, security and privacy assertion in the automated suites. These are always enforced (PERF-TIMING-POLICY §2).
- All four CI checks must be green on the release commit. No test is skipped or weakened.
- Raw attendance events are append-only. Corrections and voids are separate audited records, enforced by database triggers.
- Self-approval and self-entry prevention, the reopen and override rules, and the audit trails.
- One Person per human being, with a clean duplicate review.

**Security**

- MFA for the Owner and Admins. Sole Owner (item 18); single-Owner recovery per BACKUP-RECOVERY §6a: prevention (a) and the break-glass procedure (d), documented and rehearsed locally on synthetic data (docs/phase-4/BREAK-GLASS-REHEARSAL.md); production confirmation at the first recovery drill, before go-live (O-SA1).
- PIN protection: peppered hashes and lockout. A kiosk PIN is never a user session.
- **TF3 / B13-5:** separate migration and runtime database roles. The runtime role cannot run DDL, bypass triggers or truncate.
- **TF1 and TF2:** code merged in PR #74; closed by Owner decision 2026-12-25 (item 1).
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
- The timing-policy rule that a production release needs a reference run (PERF-TIMING-POLICY §4.1(5)) applies to the initial-workforce workload (§5.1, IP-5). Since 2026-12-25 a reference run for the initial release means enforce mode on the Owner's MacBook, machine conditions recorded, and three consecutive passing runs (PERF-TIMING-POLICY §4.1, "Initial release").

**Physical devices:** the tablet verification in §9.3 runs on each tablet model, first locally and then against the deployment.

**Formal acceptance:** Phases 1 and 2 were formally accepted by the Owner on 2026-12-25 (D-I9, decision package item 20), on their acceptance records and the Owner's UAT. Untested functionality is not classified as passed, and the employee ID requirement remains mandatory before the initial production deployment.

**Rulings with no code (APPROVED 2026-12-25, D-I9):**

- TF4: deferred; the database-level reopen guard is a recorded residual risk and deferred improvement; the API enforcement stays (item 3).
- TF5: the remediation procedure is approved; not applicable to the fresh production database (E11, item 4).
- TF6: option A for the initial deployment; the full rehearsal on a restored backup is required for every later migration on real data; production migration verification and the recovery drill are not waived (E8, item 5).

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

- **Workload:** one continuous 30-minute run (Owner decision 2026-12-25; it replaces the two runs of at least 2 hours proposed earlier, now deferred full-scale work), at three times the expected initial peak, with background jobs enabled at the minimum interval (60 s). It includes:
  - captures from 3 devices;
  - daily-list and timesheet reads by 2 supervisors;
  - one recalculation;
  - an approval cycle.
- **Pass criteria:**
  - day-read p95 ≤ 300 ms (existing);
  - kiosk thresholds as in IP-1;
  - the p95 of the last quarter of the run is no more than 20% above that of the first quarter (7.5 minutes each at 30 minutes) _(new, proposed; the window was 15 minutes for the 2-hour run; the quarter reading is pending Owner confirmation)_;
  - database connections and API memory stay flat, with no monotonic growth;
  - 0 failed jobs, 0 errors and 0 lock waits above the lock-hold threshold.

**IP-5: Run protocol**

- **Machine:** the Owner's MacBook (D-I6), with machine conditions recorded as in REFERENCE-MACHINE.md §0: hardware, OS, Docker allocation, power state, other load, the CPU benchmark values and the `pg_test_fsync` disk measurement. CPU calibration is not a pass/fail gate; an fsync above 1 ms, or another meaningful anomaly, is investigated and reported.
- **Runs (Owner decision 2026-12-25):**
  - IP-1 to IP-3: three consecutive passing runs each, in enforce mode;
  - IP-4: one 30-minute run;
  - on the release candidate commit.
- **Records:** every run is recorded, failed runs included. A failure is investigated and explained before acceptance; rerunning until a run passes is not acceptance. Results are reported as local runs, never as CI.
- **Blocker:** none for machine qualification at the initial release. Qualification on a reference machine and 10 of 10 runs belong to full-scale benchmark qualification (§5.2), which is deferred and non-blocking.

### 5.2 Full-scale performance acceptance (retained unchanged)

Since 2026-12-25 this is **full-scale benchmark qualification**: deferred and non-blocking for the initial release, still **Open**, not passed (DECISIONS.md, "Proportionate, risk-based acceptance").

**P4-R4 gates** (enforce mode, 10 of 10 runs, on a qualified reference machine; full-scale, deferred):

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
- no reference machine is qualified (the Owner's MacBook did not qualify on 2026-12-25: `cpuOutsideFivePercent`).

These gates remain **Open**.

### 5.3 Proposed deferrals to expansion (pending, D-I2)

Each deferral would be recorded as **"deferred to expansion"**, never as waived or closed, with the matching condition in §5.4.

**Decided 2026-12-25 (Owner; DECISIONS.md, "Proportionate, risk-based acceptance"):** the four P4-R4 gates at their existing workloads (the first two rows), the S31 scale run, 10 of 10 on a qualified machine and the 120-minute sustained sessions are deferred, non-blocking full-scale work. They stay **Open**, not waived or passed. D-7 was deferred earlier (§11, approved planning decisions). The other rows (capture and kiosk-performance specs at their 10-device workloads; Phase 4.9 parts for features outside the initial scope) remain pending D-I2.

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
- **For full scale (deferred, non-blocking):** necessary but not sufficient. Closing P4-R4's full-scale part also needs O3, a derivation query reduction, and 10 of 10 runs on a qualified machine.
- **After go-live:** an "expansion performance" batch (24–48 h, outcome uncertain until measured) is proposed. It requires separate authorization.

## 6. Attendance accuracy acceptance (requirements APPROVED 2026-12-25, D-I1; not yet evidenced)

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

**Window:** at least 2 weeks (approved, D-I1).

## 7. Go-live gate and operational acceptance (criteria APPROVED 2026-12-25, D-I1; no gate passed)

**Owner decision 2026-12-25 (decision package item 21):** G1–G10, O1–O7 and the §6 accuracy requirements are approved **as criteria**, with G9 including the manually entered employee ID and the December 30 attendance-policy deadline. Approving a criterion does not pass it: each gate still needs its documented evidence or an explicitly authorized disposition, recorded with its date.

### 7.1 Go-live gate (all before the first real clock-in)

| #   | Criterion                                                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | **Release quality.** 4 CI checks green on the release commit. Local integration and browser suites pass on 2 consecutive runs. gitleaks is clean. No open Critical or High finding.                                                                                                                              |
| G2  | **Initial-workforce performance.** IP-1 to IP-5 (§5.1) pass.                                                                                                                                                                                                                                                     |
| G3  | **Accuracy.** §6.1 preservation verified on the deployed database; §6.2 golden set at 100%.                                                                                                                                                                                                                      |
| G4  | **Physical tablets.** §9.3 passes, locally and against the deployment.                                                                                                                                                                                                                                           |
| G5  | **Network.** Check D-4. IOK Wi-Fi captures are not flagged; a hotspot capture is flagged `NETWORK_UNEXPECTED`; IOK egress IPs are recorded (P4-R2).                                                                                                                                                              |
| G6  | **Security.** D-1 to D-16; the TF3 role split verified; D-5 and P38C-L2 implemented; MFA for the Owner and all Admins; sole Owner (second Owner optional, deferred, item 18) with BACKUP-RECOVERY §6a (a) prevention done and the §6a (d) break-glass procedure documented and rehearsed (O-SA1); secret escrow. |
| G7  | **Recovery.** Backups enabled; restore drill within the approved RPO/RTO; the restored database passes D-15/D-16.                                                                                                                                                                                                |
| G8  | **Privacy.** P4-R1 and P4-R3 recorded; no minors' data.                                                                                                                                                                                                                                                          |
| G9  | **Setup data.** Each employee is entered once with the correct Program, assignment, published schedule, manually entered employee ID (which is also the kiosk ID) and private PIN, linked where applicable. Policy and binding are saved by Dec 30, at least one day before go-live (P4-D34).                    |
| G10 | **Functional walkthrough.** All initial-scope capabilities on the release build, using the existing linking, deactivation and reactivation (B4 and B5 deferred, approved 2026-12-24).                                                                                                                            |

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

**Revised 2026-12-25 (Owner direction):** both tablets will be verified directly against the Railway HTTPS deployment during synthetic-data acceptance; there is no USB, ADB or local-HTTPS session. The procedure is KIOSK-TABLET-VERIFICATION.md (B2 PR). T2 is shown by T3 and T4 (the key survives reboots and sleep). The table below is kept as the summary.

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
- Usage is metered per minute: $10 per GB of RAM per month, $20 per vCPU per month, $0.15 per GB of volume per month, $0.05 per GB of egress.

**Hobby limits:**

- at most 48 GB of RAM and 48 vCPU per service;
- volumes up to 5 GB;
- 2 custom domains.

**Spending controls (all plans):**

- an email alert, plus an optional hard limit with a $10 minimum;
- **reaching the hard limit takes every service offline** (inferred: including the database, so production attendance stops until the limit is raised). The hard limit applies to the whole workspace. Options and the decision are in §10.3 (amended 2026-12-26: no hard limit is set).

**Backups:**

- Volume backups are available on all plans. On Pro, database templates start with daily, weekly and monthly schedules. **On Hobby they must be turned on manually.**
- Daily backups are kept 6 days, weekly 27 days, monthly 89 days.
- Restore is in place or into a new service. Backups are priced like volumes.
- Wiping a volume deletes its backups. A deleted volume is permanently deleted within 48 hours, and can be restored from an emailed link until then. Whether deleting a standalone database service also deletes its volume is not documented (§11.1). Only the high-availability revert is documented as keeping volumes.
- Point-in-time recovery for PostgreSQL is documented with about a 4-week window; no plan restriction is stated.

**PostgreSQL:**

- A one-click service, private by default, with direct connections.
- PgBouncer is optional; if added, migrations must use the unpooled URL. We do not add it: the job leader needs a session connection.
- The major version is chosen by image tag; 14–17 are supported for upgrades. The exact tag for 17 is to be confirmed at provisioning.

**Networking and deployment:**

- Private networking at `<service>.railway.internal`; a public domain is opt-in.
- `railway connect` opens `psql` over an SSH tunnel when the database has no public TCP proxy.
- Sealed variables are write-only.
- Pre-deploy commands run migrations before a deployment, and a failure stops it (not used: migrations run in the separate `migrate` job, DEPLOYMENT §4).
- HTTP health checks.

**Regions:** US West, US East (Virginia), EU West and Southeast Asia. There is no Canada region; US East is closest.

**Not verified in the docs:**

- the default PostgreSQL version and the exact 17 image tag;
- the default replica count (assumed 1);
- the exact railway.app domain format.

### 10.2 Minimum viable configuration and estimate (pending expenditure approval)

**Configuration:**

- **Plan:** Hobby.
- **Region:** US East.
- **Services:**
  - `web`: public, Railway domain, 1 replica;
  - `api`: no public domain, 1 replica, no pre-deploy command, runtime role (`iok_app`) in `DATABASE_URL`, never `MIGRATION_DATABASE_URL`;
  - `migrate`: run-to-completion release job (DEPLOYMENT §4), restart policy Never; its `MIGRATION_DATABASE_URL` (`iok_owner`) exists only during a release window; `iok_owner` is NOLOGIN outside windows;
  - PostgreSQL 17: `pg-acceptance` for the synthetic phase, replaced by `pg-production` (§11.1). Private, no TCP proxy, daily and weekly backup schedules turned on. Point-in-time recovery only on `pg-production`, if the Owner approves it.
- **Spending controls:** Option D APPROVED as targets (Owner, 2026-12-25, item 14): $15 alert, $25 hard limit, on the Owner's existing Hobby subscription with no upgrade; the Owner configures them. **Superseded 2026-12-26 by the Owner's amendment (item 14): no hard spending limit**, because Railway's hard limit covers the whole workspace including the separate SIS project; the existing workspace usage alerts, per-service replica limits, minimal infrastructure, the existing Hobby subscription and regular usage monitoring are retained, and the residual financial risk is recorded. Provisioning and deployment are not authorized (item 16). Details in §10.3.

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
- the Owner;
- restore drill;
- domain.

**Go-live setup (B8):**

- data entry;
- schedule publication;
- policy and binding saved the day before;
- on-site enrollment;
- G4 and G5.

### 10.3 Spending controls (Option D targets APPROVED 2026-12-25, amended 2026-12-26: no hard limit; provisioning not authorized)

<!-- spending-controls: begin (kept word-for-word identical in RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2 and INITIAL-DEPLOYMENT-PLAN.md §10.3) -->

**AMENDED (Owner, 2026-12-26, decision package item 14): Option D without a hard spending limit.** On the existing Hobby plan, with **no plan upgrade**, HRMS runs **without a Railway hard spending limit**. Reason: Railway's hard limit applies to the Owner's entire workspace, including the separate existing SIS project, and the Owner does not want either application automatically interrupted because of combined resource usage. This supersedes the US$25 hard-limit requirement approved on 2026-12-25 (kept below for the record). Retained:

- the existing workspace usage alerts, already configured by the Owner;
- replica limits on each HRMS service (proposed: `api`, `web` and PostgreSQL each 1 vCPU and 1 GB, adjusted from synthetic-phase usage);
- minimal infrastructure: three services, one environment;
- the existing Hobby subscription, with no plan upgrade;
- regular usage monitoring (amended operating conditions below).

This amendment is **not** an authorization to provision, deploy, run paid testing, upgrade the subscription, change Railway settings or modify SIS: provisioning and deployment (item 16) remain open. Development and testing stay at $0. All other mandatory release and acceptance gates are unchanged. The residual financial risk of having no automatic spending cutoff is recorded below.

**Superseded 2026-12-26 (original approval, kept for the record): APPROVED as spending-control targets (Owner, 2026-12-25, decision package item 14).** Option D: on the existing Hobby plan, a **US$15 email alert** and a **US$25 hard limit** on Compute Usage; **no plan upgrade**. The Owner configures the billing controls personally. This approval is **not** an authorization to provision, deploy, run paid testing or add infrastructure: provisioning and deployment (item 16) remain open. Development and testing stay at $0. Any alert or hard limit above Option D, and any later raise of the limit, needs the Owner's explicit approval. Options A, B and C are not approved.

**Verified facts** (Railway pricing and cost-control documentation, retrieved 2026-12-25):

- **Plans:**
  - Hobby: $5/month, including $5 of usage. The bill is the larger of $5 and usage.
  - Pro: $20/month, including $20 of usage.
  - Free: apps sleep when idle. That is unsuitable for kiosks and the attendance jobs.
- **Resource prices:** RAM $10 per GB-month; CPU $20 per vCPU-month; volume storage $0.15 per GB-month; egress $0.05 per GB.
- **What is not charged, or charged incrementally:** builds are free. Backups are billed like volumes, on their incremental size only.
- **Usage limits** (re-read 2026-12-25 for decision item 14: <https://docs.railway.com/pricing/cost-control>, <https://docs.railway.com/pricing/plans>).
  - Set on the Workspace Usage page ("Set Usage Limits"), by a workspace admin, or with `railway usage limit set`. An email alert ("soft limit") and a hard limit are set separately.
  - Limits apply per billing cycle and are tracked **separately for Compute Usage and Agent Usage**. Compute Usage covers CPU, memory, storage and network egress of the services: the original (2026-12-25) Option D figures applied to Compute Usage. Agent Usage (Railway's built-in LLM agent) has its own hard limit, by default $5 on Hobby; reaching it disables only the agent, never the services. IOK does not use the agent.
  - The email alert only notifies: "Your resources will remain unaffected."
  - The hard limit is optional; when set, its minimum is $10. Railway emails at 75%, 90% and 100% of the hard limit.
  - **Subscription versus usage.** The Hobby subscription is $5 a month and "goes towards your usage-costs": the bill is $5 when usage is $5 or less, otherwise $5 plus the usage above $5 (Railway's example: $7 of usage is a $7 bill). The documentation describes the limits as limits on resource usage, not on the invoice. **Not stated:** whether the hard limit is compared with gross usage or with usage after the $5 included amount. **Safe assumption until checked on the usage page:** the worst-case invoice is $25 if the limit counts gross usage, and at most $30 ($5 subscription plus $25) if it counts usage after the included amount; plan for $30 before tax and card fees. Taxes and card fees are not part of either.
- **Reaching the hard limit.**
  - **All workloads are taken offline** ("we will shut down your workloads"). Inferred from that: the database stops too, and so does production attendance. The kiosks cannot record, and administrators cannot sign in.
  - Raising or removing the limit redeploys the services automatically. If that fails, they are redeployed manually from the deployment's menu. Otherwise Railway "will try to automatically restart" them at the next billing cycle.
  - Railway itself calls setting a hard limit "a possibly destructive action".
  - **Not stated:** whether volumes (the PostgreSQL data) and backups are kept while workloads are offline. The documentation speaks only of shutting down workloads, not of deleting data. **Safe assumption:** treat a hard-limit shutdown as an outage, not as data loss, but verify on the deployment that the database comes back with its data after any such event (row counts and the latest attendance record), and use the restore procedure if it does not.

**Superseded 2026-12-26 (no hard limit is set; kept for the record): operational consequences of reaching the US$25 hard limit, and what to do:**

1. The 75% ($18.75) and 90% ($22.50) emails come first: the Owner checks the usage page the same day and looks for the cause (a stuck process, memory growth, an egress spike).
2. If the limit is reached, production attendance is offline: kiosks and the web app stop. Staff use the **paper attendance procedure**; records are entered later through audited manual entry.
3. The limit is raised (or the anomaly removed and the limit kept) **only with the Owner's explicit approval**, and the Owner changes it personally. Services then redeploy automatically; verify that the API, web and database are up and that the latest attendance record is present, then resume kiosk use.
4. The event, its cause and the new limit are recorded in the operations log.

**Residual financial risk of having no hard limit (recorded 2026-12-26):**

- There is **no automatic spending cutoff**. An anomaly is stopped only by a person, the Owner, acting on an alert or a usage check.
- Compute is bounded only by the per-service replica limits: at most about 3 × ($20 + $10) = **US$90 a month** if all three services ran at their caps for a whole billing cycle. Storage and backups add a few dollars.
- **Network egress is not capped** ($0.05 per GB; for example, 1 TB is about US$50).
- Expected usage stays about US$6–12 a month. Taxes and card fees are extra.

**What to do on an alert or unexpected usage:**

1. The Owner checks the HRMS project's usage page the same day and looks for the cause (a stuck process, memory growth, an egress spike). The alerts are workspace-wide and include SIS, so an alert may be caused by SIS usage.
2. Stopping or scaling down an HRMS service is the Owner's manual decision. While a service is down, staff use the **paper attendance procedure**; records are entered later through audited manual entry.
3. SIS is never modified.

- **Replica limits.** These cap the CPU and memory of each service. Railway documents that limits set too low "will cause your service to crash". Expected, but not documented: the service restarts and the other services keep running.

**Owner preference (2026-12-25):** Hobby in US East, subject to the deployment authorization (item 16, open). The Owner already has an active Hobby subscription: no plan is purchased or upgraded. Option D was approved as the spending-control target on 2026-12-25 (item 14) and amended on 2026-12-26 to run without a hard limit (above). Nothing is provisioned.

**Estimated monthly usage** (US dollars; three services, no extras). Railway bills measured usage, not the limits. These are estimates, not a quote.

The memory figures come from local measurement: during the local browser regression, the production builds used about 0.37 GB for the API and about 0.29 GB for the web server. Production load for 15 people is lighter.

| Item            | Assumption                                                                                                                     | Estimate              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| Memory          | `api` 0.25–0.4 GB, `web` 0.2–0.3 GB, PostgreSQL 0.1–0.3 GB: 0.55–1.0 GB in total, at $10 per GB-month                          | $5.50–10.00           |
| CPU             | 0.03–0.08 vCPU average in total (idle most of the time; short bursts at shift changes and nightly jobs), at $20 per vCPU-month | $0.60–1.60            |
| Volume storage  | 0.3–0.7 GB used, including filesystem overhead, at $0.15 per GB-month                                                          | $0.05–0.11            |
| Backups         | Daily (kept 6 days) and weekly (kept 27 days), billed on incremental size: under 1 GB                                          | $0.02–0.15            |
| Network egress  | 1–5 GB a month of pages and API responses to browsers and kiosks; database traffic stays private and unbilled                  | $0.05–0.25            |
| **Usage total** |                                                                                                                                | **about $6.20–12.10** |
| **Hobby bill**  | The larger of $5 and usage                                                                                                     | **about $6–12/month** |

**One-time events in the first billing cycle** (each priced at the rates above):

| Event                                                                | Cost                |
| -------------------------------------------------------------------- | ------------------- |
| Builds and provisioning                                              | Free                |
| Synthetic acceptance                                                 | Normal running cost |
| Restore drill: a restored PostgreSQL copy for about 2–4 hours        | Under $0.05         |
| Reinitialization: old and new database overlapping for about an hour | Under $0.05         |
| **Total**                                                            | **Under $0.50**     |

**Canadian customer: currency and tax** (assumptions; confirm with IOK's accountant):

- **Currency.** Railway prices and charges in US dollars. A Canadian card converts at the issuer's rate, and most add a foreign-transaction fee of about 2.5%.
  - At an assumed USD/CAD of 1.35–1.45 (check on the day), $6–12 is about **CAD 8.30–17.80** before tax.
- **Sales tax.** Railway "may collect applicable sales tax and VAT … based on your billing location", shown on the invoice.
  - In Ontario, HST is 13%. Whether Railway charges it, or IOK self-assesses it, depends on IOK Foundation's GST/HST registration and how the service is used.
  - A registered charity may be able to claim public-service-body rebates.
  - The billing address and any tax ID must be entered correctly in Railway's billing settings.
- **Expected total.** About **CAD 9.50–20.20 per month**, including 13% HST and a 2.5% card fee if both apply.

**Historical option comparison (2026-12-25).** Applies now: **Option D as amended 2026-12-26**, with no hard limit. Its cost bound is the one described for Option A below (replica limits, egress not capped), with the alert amounts the Owner has already configured on the workspace. Options A, B and C were not approved.

| Option                                                                                                                                                                                                    | Cost ceiling                                                                                                                                                                                                                         | Effect on attendance                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A.** $15 email alert, no hard limit, replica limits on each service (proposed: 1 vCPU and 1 GB each, adjusted from synthetic-phase usage)                                                               | Compute bounded by the replica limits: at most about 3 × ($20 + $10) = **$90/month** if all three services ran at their caps all month. Storage and backups add a few dollars. **Egress is not capped**, so there is no hard ceiling | No spending shutdown. Only a service that exceeds its own cap restarts                                                                                                                                           |
| **B.** $15 email alert, replica limits as in A, and a **$100 hard limit** as a backstop (compute is already capped near $90, so the limit mainly catches an egress anomaly)                               | **$100/month**                                                                                                                                                                                                                       | Shutdown only after the 75% ($75) and 90% ($90) emails, at about 8–20 times the expected bill                                                                                                                    |
| **D.** (as approved 2026-12-25; hard limit removed 2026-12-26) Hobby, US East; $15 email alert; **$25 hard limit**; replica limits as in A; daily and weekly backups; one deployment; three services only | **$25/month** in usage. With the 13% HST and a 2.5% card fee, about **CAD 39–42** at USD/CAD 1.35–1.45                                                                                                                               | Warning emails at $15 (alert), $18.75 (75%) and $22.50 (90%). Shutdown at about 2–4 times the expected usage: an anomaly of about $13–19 a month above normal takes attendance offline until the limit is raised |
| **C.** As first proposed: $15 email alert and a $40 hard limit                                                                                                                                            | **$40/month**                                                                                                                                                                                                                        | Shutdown at about 3–8 times the expected bill. An anomaly such as a runaway job or an egress spike can take attendance offline until the limit is raised                                                         |

**Option D: headroom assessment** (written for the 2026-12-25 US$25 hard limit. Since the 2026-12-26 amendment, the points about reaching the limit and about billing timing are historical; the replica-limit points still apply).

- **Sufficient for normal use, with headroom of about 2–4 times:**
  - initial provisioning (builds are free);
  - synthetic acceptance;
  - the restore drill;
  - reinitialization (together under $0.50);
  - production at the expected $6–12.
- **Not sufficient for anomalies.** Each of these would reach $25 within the month:
  - a stuck process holding one vCPU, about $20/month ($0.67 a day);
  - memory growing to the replica caps, up to $10/month per service;
  - an egress flood of about 300 GB, $15.

  The three warning emails come first; a runaway vCPU from the start of the cycle reaches $25 in about 2–3 weeks.

- **Replica limits do not reduce the normal bill.** They only cap anomalies.
  - Proposed caps: `api` 1 vCPU and 1 GB, `web` 1 vCPU and 1 GB, PostgreSQL 1 vCPU and 1 GB.
  - That is about 2.5–4 times the measured memory. Node runs one main thread, so 1 vCPU matches how the API uses CPU.
  - **Before go-live:** record the peak memory during the local IP-2 recalculation runs, and the Railway metrics during synthetic acceptance. Raise any cap that is under 2 times the observed peak.
  - The performance gates themselves run on the Owner's MacBook (conditions recorded) and are not changed.
- **Billing timing.**
  - The limit applies per billing cycle, which starts when the plan is subscribed. Railway restarts workloads at the next cycle.
  - Whether the hard limit is compared with gross usage or with usage after the $5 included amount is **not stated** (see "Subscription versus usage" above); the Owner checks it on the usage page when setting the limits.

**Amended operating conditions (Owner, 2026-12-26):**

1. the existing workspace usage alerts stay configured and go to an inbox the Owner reads daily;
2. replica limits are set on each HRMS service (`api`, `web`, PostgreSQL) as proposed above;
3. HRMS resource usage is checked on the HRMS project's own usage page **daily during the first two weeks of actual production operation, then weekly**. The alerts are workspace-wide and include SIS, so they cannot isolate HRMS and may fire because of SIS usage;
4. the paper procedure, in parallel for at least the first two weeks, covers any outage.

**Superseded 2026-12-26 (kept for the record): Approved (Owner, 2026-12-25): Option D**, operated on these conditions:

1. the alerts go to an inbox an Owner reads daily;
2. an Owner can raise the limit the same day; services then redeploy automatically;
3. usage is reviewed on Railway's usage page daily in the first week. Then the limit is set to at least 2.5 times the observed monthly run-rate if that exceeds $25;
4. the paper procedure, in parallel for at least the first two weeks, covers any outage.

If any condition cannot be met, the Owner decides whether to change the limit; Option B ($100) was the lower-outage-risk alternative and is not approved.

**Under every option:**

- The alerts go to an email address an Owner reads daily.
- The paper attendance procedure covers any outage. Records are entered later through audited manual entry.

<!-- spending-controls: end -->

## 11. December 31 critical path (proposed; revised 2026-12-25)

**Owner direction (2026-12-24):** December 31, 2026 is the hard operational deadline: about 10–12 employees and the two existing Samsung tablets, with paper records in parallel.

**Schedule rule.** December 31, 2026 remains the operational target, subject to the mandatory security, privacy, attendance-integrity and recovery gates (§4, §7.1).

- Initial operational deployment is not moved to January or any other date by default.
- A move needs **a specific, named blocker** that no December 31 option resolves, **and an explicit Owner decision**, both recorded in OPEN-DECISIONS.
- Without both, the plan stays December 31.

**Approved:** B4 (bidirectional linking UI) and B5 (safe permanent deletion) are deferred until after the initial operational deployment. The existing linking, deactivation and reactivation are used meanwhile.

**Proposed, not approved:** the other deferrals the Owner listed:

- monthly exports, as a separate batch before January month-end (§13);
- nonessential kiosk installation and diagnostic enhancements;
- full-scale performance and PR #50;
- nonessential documentation and CI;
- unrelated phases.

| Batch   | Content (minimum)                                                                                                                                                                                                      | Engineering hours                | Status                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------- |
| B2-min  | `storage.persist()` and Screen Wake Lock with re-acquire, plus unit tests and the existing kiosk e2e. Anything else only if the device session shows it is needed. Manifest, status panel and tablet project deferred. | 4–6, plus a 3–4 h device session | Authorized (B2), reduced                                  |
| B3      | TF3/B13-5 runtime-role separation (grants, integration suite run as the runtime role, apply procedure); D-5 BUSY-disclosure audit; P38C-L2 preview limiter. Three parallel PRs.                                        | 14–22                            | Merge authorized (PR #83; D-5 #86 and P38C-L2 #84 merged) |
| B6-min  | Initial-workforce performance specs IP-1 to IP-4, the §6.2 golden set and IP-5 runs (machine qualification dropped, 2026-12-25)                                                                                        | 11–16                            | Merge authorized (PR #85; performance fix PR #89)         |
| Release | Full local regression twice, plus CI, on the release commit                                                                                                                                                            | 3–4                              | —                                                         |
| B7      | Railway deployment (§10)                                                                                                                                                                                               | 6–8                              | Needs hosting authorization                               |
| B8      | Go-live setup support, on-site checks, day-one support                                                                                                                                                                 | 6–8                              | —                                                         |
|         | **Total before go-live**                                                                                                                                                                                               | **about 48–69**                  |                                                           |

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

- **Tablets.** Both tablets will be verified directly against the Railway HTTPS deployment, with no USB debugging, ADB or local HTTPS (KIOSK-TABLET-VERIFICATION.md).
- **Performance machine.** The IP-5 runs use the Owner's M3 MacBook, with machine conditions recorded. Its 2026-12-25 qualification session is done: formal qualification failed (`cpuOutsideFivePercent`); its 10 passing smoke runs are preliminary evidence; it is not repeated (Owner decision 2026-12-25).
- **One Railway deployment.** It is used first for synthetic-data acceptance, then for production; there is no separate paid test environment. Before real onboarding, the synthetic data and test credentials are removed by reinitializing the database (below).
- **Real data.** No real employee data until every applicable production acceptance requirement passes.
- **Spending.** Railway expenditure needs the Owner's explicit approval before provisioning.

| Date             | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Owner involvement                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dec 25–26        | B3 (three parallel PRs), B2-min, B6 performance and golden tests built and verified locally; Railway preparation (§10.1); Draft PRs                                                                                                                                                                                                                                                                                                                                                     | Review                                                                                                                                                  |
| Dec 27           | Fixes from review (MacBook qualification dropped: the 2026-12-25 session is preliminary evidence)                                                                                                                                                                                                                                                                                                                                                                                       | Review                                                                                                                                                  |
| Dec 28           | Merge authorizations; release commit on `main`; full local regression twice plus CI; IP-1 to IP-4 initial-release runs on the release commit (three consecutive passing runs per IP-1 to IP-3 spec; one 30-minute IP-4 run; three consecutive scheduling smoke runs; conditions recorded)                                                                                                                                                                                               | Merge and Railway expenditure approval; MacBook about 2.5 h (estimate: IP-1 to IP-3 about 1 h, IP-4 about 35 min, scheduling smoke about 30 min, setup) |
| Dec 29           | Railway provisioned (after approval) from the release commit. **Synthetic acceptance:** role split, D-1 to D-16, synthetic Owner accounts with MFA, functional walkthrough (G10), restore drill (G7), both tablets T1–T11 against HTTPS. T4 overnight sleep starts.                                                                                                                                                                                                                     | About 4 h with both tablets on site                                                                                                                     |
| Dec 30 (morning) | T4 result. **Reinitialization (§11.1, R1–R14):** replace the synthetic PostgreSQL service and its volume, after deleting its backups and any restored copies; new role passwords and application secrets; run the release through the `migrate` job, with the role script and D-14 before `api`; then D-9, D-15 and D-16; confirm it is empty; remove the synthetic device keys from the tablets. Then bootstrap the Owner (Rahil Ashraf) with MFA and the backup authenticator device. | Owners about 1 h                                                                                                                                        |
| Dec 30 (day)     | Real data entry by IOK; schedules published; PINs issued; policy and binding saved (effective Dec 31, P4-D34); tablets re-enrolled (T1, T6, T12); a manual backup taken and listed; go/no-go                                                                                                                                                                                                                                                                                            | About 6 h of IOK staff time                                                                                                                             |
| **Dec 31**       | **First real clock-ins**, paper in parallel; day-one support; end-of-day reconciliation (§6.1, §6.3)                                                                                                                                                                                                                                                                                                                                                                                    | Supervisors                                                                                                                                             |

**Restore drill.** The Dec 29 drill restores a backup of the synthetic database into a new service and runs the fingerprint checks; that proves the mechanism on the production deployment. Proposed (pending): after go-live, repeat it once on a real-data backup within the first week, then delete the restored copy.

**Fallbacks that keep December 31:**

- **A tablet fails and cannot be fixed by Dec 30:** supervisors record from paper with the existing audited manual entry until it passes.
- **A non-blocking defect:** fixed after go-live through the normal PR process.

**Mandatory; no workaround without an Owner decision:**

- provisioning and deployment authorization (item 16) by Dec 28; Option D spending controls approved (amended 2026-12-26: no hard limit);
- the IP-1 to IP-4 initial-release runs on the MacBook (§5.1, IP-5);
- the approved "before production" controls (TF3, D-5, P38C-L2);
- the restore drill and the reinitialization (§11.1).

If one of these cannot be met, it is reported at once as a named blocker, with the options that still keep December 31. The date changes only by an explicit Owner decision under the schedule rule above.

### 11.1 Reinitialization before real onboarding

<!-- reinit-procedure: begin (kept word-for-word identical in RAILWAY-DEPLOYMENT-CHECKLIST.md §5 and INITIAL-DEPLOYMENT-PLAN.md §11.1) -->

**Status:** documentation only. Nothing here has been carried out. Every deletion below is performed only on the day, with the Owner's explicit go at that moment.

**Goal:** no synthetic row, account, device key, credential, backup, restored copy or archive remains, and production starts from an empty, freshly migrated database.

**Accepted residue**, synthetic only:

- Railway service logs, kept up to 7 days on Hobby;
- the deleted volume, restorable for 48 hours. Its expiry time is recorded in R14.

**Method: complete replacement of the synthetic PostgreSQL service and its volume.** This is preferred over dropping and recreating the database inside the same service, because that would leave behind:

- the old volume's backups;
- the cluster-wide roles;
- any restored copies.

Clearing tables is not possible either: the audit and append-only tables refuse deletion by design.

**Railway behaviour this relies on** (Railway documentation, retrieved 2026-12-25):

| Behaviour                                                                                                                                                                                                   | Status                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A deleted volume is queued and permanently deleted within 48 hours. Until then it can be restored from a link Railway sends by email                                                                        | Documented                                                                                                                                                                                                          |
| Wiping a volume deletes all its backups                                                                                                                                                                     | Documented                                                                                                                                                                                                          |
| Deleting a standalone database service also deletes its volume and that volume's backups                                                                                                                    | **Not documented.** Railway documents only that reverting a high-availability cluster to standalone keeps the node volumes. Handled by deleting the backups (R4) and the volume (R5) explicitly, then checking (R6) |
| **Restore into new service** creates a separate service and volume, with the original's variables and credentials. Deleting the copy does not affect the original                                           | Documented                                                                                                                                                                                                          |
| An in-place restore keeps the previous volume, unmounted, together with backups newer than the restore point                                                                                                | Documented. In-place restore is therefore not used in the synthetic phase                                                                                                                                           |
| Point-in-time recovery archives to a separate bucket. Turning it off on a standalone database stages the bucket's deletion; a high-availability cluster keeps it. The window starts only when it is enabled | Documented. Point-in-time recovery is therefore not enabled in the synthetic phase                                                                                                                                  |
| `railway connect` opens `psql` through an SSH tunnel when the database has no public TCP proxy                                                                                                              | Documented                                                                                                                                                                                                          |
| Sealed variables are write-only: not shown in the dashboard, API or CLI                                                                                                                                     | Documented                                                                                                                                                                                                          |
| Exact PostgreSQL 17 image tag                                                                                                                                                                               | Verify at provisioning                                                                                                                                                                                              |
| Region choice is available on Hobby                                                                                                                                                                         | Documented                                                                                                                                                                                                          |

**Synthetic-phase conditions that keep the replacement clean** (set at provisioning):

- **Service names.** The synthetic database service is named `pg-acceptance` and the production one `pg-production`.
  - The `api` variables reference the database **by service name**.
  - After the replacement, any reference left to `pg-acceptance` therefore fails visibly instead of reaching synthetic data.
- **No PITR, TCP proxy or in-place restore** in the synthetic phase.
- **The restore drill** uses **Restore into new service** only. The restored copy and its volume are deleted the same day.
- **Escrow.** Synthetic-phase secrets are labelled "SYNTHETIC" in the escrow.

**Steps** (Dec 30 morning, with an Owner present):

1. **R1 Evidence first.**
   - Record the synthetic acceptance results outside Railway: check outputs, screenshots, T1–T11 and T4, and the restore-drill timings.
   - After R5 they cannot be regenerated.
   - No real data exists yet, so nothing needs a backup.
2. **R2 Inventory.**
   - Record every service, volume, bucket and backup, both manual and scheduled.
   - Record the **names** of the `api` and `web` variables and of the environment's shared variables, and mark each one that references `pg-acceptance`.
3. **R3 Restored copies and archives.**
   - Delete every `pg-acceptance-restored-*` service together with its volume.
   - Delete any point-in-time-recovery bucket.
   - Confirm that `DOCUMENT_STORAGE` was unset or `none` during the synthetic phase, so no document files exist outside the database.
   - Expected: none, under the conditions above.
4. **R4 Synthetic backups.**
   - In `pg-acceptance` → **Backups**, turn off every schedule. Unlock any locked backup, then delete every listed backup, manual and scheduled.
   - The list must end empty.
5. **R5 Service and volume.**
   - Delete `pg-acceptance`. Before deploying the staged change, confirm that it lists **only** `pg-acceptance` and its volume: no `api`, no `web`, no other volume.
   - If the volume remains in the project unattached, delete it too.
   - Never use the 48-hour restoration link from Railway's email.
6. **R6 Check.**
   - The project shows no `pg-acceptance` service, no unattached volume, no bucket and no restored copy.
   - Record this.
7. **R7 New database.**
   - Create `pg-production` on PostgreSQL 17:
     - private, with no public access;
     - daily and weekly backup schedules on;
     - monthly backups and point-in-time recovery only as the Owner approves.
   - Set `jit = off` (DEPLOYMENT.md §2).
   - The new service has its own administrator credentials (**verify**: not stated in the documentation).
8. **R8 Roles and migration credentials.**
   - Through `railway connect pg-production`, as the administrator, apply `apps/api/prisma/roles/database-roles.sql`.
   - Set a **new** `iok_app` password interactively. `iok_owner` stays `NOLOGIN` without a password until R11 opens a window with a new password.
   - Never reuse a synthetic-phase password.
9. **R9 Application secrets and environment references.** On `api`:
   - `DATABASE_URL` (`iok_app`) points at `pg-production` with the new password; `api` has no `MIGRATION_DATABASE_URL`, and `migrate`'s is set only in the R11 window;
   - new `MFA_ENCRYPTION_KEY` and `KIOSK_PIN_PEPPER`;
   - `MFA_ENCRYPTION_PREVIOUS_KEYS` and `KIOSK_PIN_PREVIOUS_PEPPERS` stay **empty**, so no synthetic key survives as a "previous" key;
   - every secret variable is sealed.

   Then check again every variable name recorded in R2, shared variables included: none references `pg-acceptance`.

10. **R10 Escrow.** Destroy the SYNTHETIC escrow copies, and escrow the new keys.
    - The role passwords are not escrowed: sealed variables cannot be read back. In a recovery they are reset with `\password` as the administrator, and the sealed variables are updated to match.
11. **R11 Redeploy.**
    - Run the release as in RAILWAY-DEPLOYMENT-CHECKLIST.md §2 step 6, against `pg-production`: open the owner window with a new password, set `migrate`'s `MIGRATION_DATABASE_URL`, deploy `migrate` and wait for **Completed**; close the window and remove `migrate`'s variable; re-apply the role script and pass D-14; only then deploy `api`, then `web`.
    - The role-script re-run (DEPLOYMENT.md, "After every migration") is required in particular because the employee ID migration recreates the `attendance_invariant_violations` view as the owner role, which leaves the runtime role with default write grants on it until the script converges them (harmless, the view is not updatable; EMPLOYEE-ID.md §9). If the role script's closing checks ran without its convergence step, they would report `role separation check failed (nothing applied): attendance_invariant_violations: has INSERT; … UPDATE; … DELETE`.
    - Run D-9, D-14, D-15 and D-16 before deploying `api`. All must pass.
    - Complete the release record (RAILWAY-DEPLOYMENT-CHECKLIST.md §6a), including the owner-login closure check.
12. **R12 Empty check.** With count queries through `railway connect`, confirm that no user, person, kiosk device, PIN or attendance event exists before the bootstrap.
13. **R13 People and devices.**
    - Delete the synthetic Owners' authenticator entries, and destroy the synthetic recovery codes and test-PIN notes.
    - On each tablet, choose "Set up with a new code", then "Remove and set up again". This removes the synthetic device key; the tablets are enrolled again during the bootstrap.
    - Synthetic-phase browser sessions cannot be used: their database is gone.
14. **R14 Record.** Record R1–R13 with the time and the operator for each step, and the deleted volume's 48-hour expiry time.

**Recovery implications:**

- **Synthetic data.** After R5 it is unrecoverable by design, apart from Railway's 48-hour volume restoration, which is not used. What remains is the R1 evidence.
- **Production recovery** starts with `pg-production`.
  - Its first manual backup is taken after the Dec 30 data entry, and the daily schedule follows.
  - Until then, the paper records and the data-entry sources are the recovery path.
  - Point-in-time recovery, if approved, covers only the time after it is enabled.
- **Restore mechanism.** The Dec 29 drill proves it in the same project. A drill on real data in the first week remains proposed.
- **If R7–R12 fail,** nothing real is lost: repeat them on a fresh `pg-production`. If they cannot pass by Dec 30 midday, the go/no-go is the Owner's decision.

**Fallback** (only if the replacement cannot be done as documented, and only by the Owner's decision):

- Drop and recreate the application database and the `iok_owner` and `iok_app` roles inside the same service, then delete every backup of that volume.
- The volume's history remains, so this is recorded as an exception.

<!-- reinit-procedure: end -->

## 12. Outstanding Owner decisions (PENDING unless marked APPROVED)

Items are pending except where a row says APPROVED. Recommendations are proposals.

| ID    | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Proposal                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| D-I1  | Initial scope and acceptance. APPROVED 2026-12-25: 15/3 workload, at least 2 weeks of paper parallel, adults only; and (item 21) the go-live gate (§7.1), operational criteria (§7.2) and accuracy requirements (§6) as criteria. No gate is passed by this approval                                                                                                                                                                                                                                                                                                                                                                                 | APPROVED as criteria                      |
| D-I2  | Performance. APPROVED 2026-12-25: IP-5 run protocol (3 consecutive runs, one 30-minute IP-4), deferral of the full-scale gates (§5.3), the IP-1 to IP-4 thresholds (DECISIONS item 10) and (item 11) the IP-4 drift rule option A: last-window p95 ≤ 1.2 × first-window p95 over 7.5-minute windows, not changed after results are seen. Pending: the release-commit runs (item 10); the other §5.3 rows; expansion conditions; optional 15-identity warning                                                                                                                                                                                         | As written                                |
| D-I3  | Safe deletion after go-live (deferral APPROVED 2026-12-24). Pending: the amendment, Option A, `records.purge`, backups note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Option A, after go-live                   |
| D-I4  | Linking UI (B4) after go-live (deferral APPROVED 2026-12-24). Pending: its scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | As written, after go-live                 |
| D-I5  | Hosting at deployment-ready (E4). Provider confirmed: Railway, minimal recurring cost; Hobby, US East, on the Owner's existing subscription (no purchase or upgrade). APPROVED 2026-12-25 (item 14): Option D spending-control targets, US$15 alert and US$25 hard limit, configured by the Owner; superseded 2026-12-26: AMENDED (item 14), no hard spending limit (workspace-wide, includes SIS); existing workspace usage alerts, per-service replica limits and usage monitoring retained; residual financial risk recorded (§10.3). APPROVED (item 15): RPO 24 h, RTO 4 h. Pending: provisioning and deployment authorization (item 16); domain | Requested only at deployment-ready        |
| D-I6  | Performance machine: the Owner's M3 MacBook (confirmed 2026-12-25), with machine conditions recorded; not a qualified reference machine. Its 2026-12-25 qualification failed (`cpuOutsideFivePercent`); kept as preliminary evidence, not repeated (Owner decision 2026-12-25)                                                                                                                                                                                                                                                                                                                                                                       | APPROVED 2026-12-25                       |
| D-I7  | Tablets: two Samsung tablets, to be verified against the Railway HTTPS deployment (approach confirmed 2026-12-25); model and versions to record; pinning first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Chrome plus pinning                       |
| D-I8  | IOK public egress IPs (P4-R2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Owner to supply                           |
| D-I9  | Gate rulings. APPROVED 2026-12-25: TF1/TF2 closed (item 1); TF3 residuals accepted, TF3 still needs D-14 on the deployment (PR #83 merged) (item 2); TF4 deferred with API enforcement retained (item 3); TF5 procedure approved, not applicable at launch (item 4); TF6 option A for the initial deployment (item 5); F3 (4) sign-off for the initial scope (item 7); formal Phase 1 and 2 acceptance (item 20)                                                                                                                                                                                                                                     | APPROVED (gates stay Open until evidence) |
| D-I10 | Privacy. APPROVED 2026-12-25: preserve all attendance records, no automatic deletion; adults only, no volunteers; the interim P4-R1 statement (item 6, interim, not permanent indefinite retention); the P4-R3 sign-off for adults, TIMED only, no minors or volunteers in attendance, employee IDs granting no eligibility (item 7); re-review before any expansion                                                                                                                                                                                                                                                                                 | APPROVED                                  |
| D-I11 | People. DECIDED 2026-12-25 (item 18): Rahil Ashraf is the sole HRMS Owner and IT administrator; a second Owner and a second schedule publisher are optional and deferred; the system keeps supporting more administrators. Linking accounts and editing protected details: Owners only (E6), so the sole Owner. Single-administrator controls: §12a                                                                                                                                                                                                                                                                                                  | DECIDED 2026-12-25                        |
| D-I12 | Organization. APPROVED 2026-12-25: two Programs under IOK Foundation as legal employer; attendance number as employee number (E9, ID-1). DECIDED 2026-12-25 (item 19): exact Program record names "IOK Foundation" and "IOK Islamic School"                                                                                                                                                                                                                                                                                                                                                                                                          | DECIDED 2026-12-25                        |
| D-I13 | B2 implementation: authorized 2026-12-24; merged 2026-12-25 (PR #82). Kiosk runbook APPROVED 2026-12-25 (item 9), aligned by PR #90 (merged 2026-12-25, `c4f4cc7`). Pending: the physical device session (item 22)                                                                                                                                                                                                                                                                                                                                                                                                                                   | Session on Dec 29 and Dec 30              |
| D-I14 | PR #50 stays untouched; the expansion performance batch only after initial acceptance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | As written                                |
| D-I15 | Monthly export. APPROVED 2026-12-25: a separate batch, completed before January 31, 2027. Pending: format and batch scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | §13.2 workflow as interim                 |
| D-I16 | D-7. APPROVED 2026-12-25: deferred, provided initial-scale performance is verified; requirement stays recorded for expansion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                         |
| D-I17 | Other proposed deferrals. APPROVED 2026-12-25: nonessential kiosk enhancements. Pending: full-scale performance and PR #50 (D-I14), documentation and CI, unrelated phases                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Approve                                   |
| D-I18 | Pilot status. APPROVED 2026-12-25: the pilot is production and meets all applicable safeguards; paper in parallel; RPO 24 h and RTO 4 h (E10, item 15), verified by the recovery drill and reassessed before paper stops                                                                                                                                                                                                                                                                                                                                                                                                                             | APPROVED                                  |

The earlier MVP decisions E1–E11 (OPEN-DECISIONS §0ak): E8 (TF6 option A), E10 (RPO 24 h, RTO 4 h) and E11 (TF5 procedure) were decided 2026-12-25 (OPEN-DECISIONS §0ao); E1–E5, E7 and E9 were settled by later decisions (OWNER-DECISION-PACKAGE.md Part G); E6 decided by item 18 (§0ap).

## 12a. Single-administrator operating model (Owner decision 2026-12-25)

Recorded in DECISIONS.md, "Single-administrator operating model", and OPEN-DECISIONS §0ap. Rahil Ashraf is the sole HRMS Owner, IT administrator, release administrator and migration-window administrator (item 17). A second Owner and a second schedule publisher are optional and deferred (item 18). Program record names: "IOK Foundation" and "IOK Islamic School" (item 19).

**Unchanged technical controls:** role separation, restricted runtime permissions, temporary owner-login windows with a new password each time, migration credential isolation and rotation, the post-release check that migration access is disabled (close step and D-14), documented release and recovery procedures, MFA, and the in-code self-action prohibitions. PR #83 needs no change; D-14 remains mandatory.

| Residual risk                                                               | Compensating control                                                                                                                                                               |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-SA1 Releases, migrations and windows done and checked by one person       | C-SA1 written release record per release (date, commit, migrations, window opened/closed, D-14 result, owner login closed); C-SA2 window closed and closure verified every release |
| R-SA2 No second reviewer of Owner actions                                   | C-SA3 logs retained; C-SA4 monthly audit-log self-review with a fixed checklist, export kept; quarterly attestation by an IOK officer (no system access)                           |
| R-SA3 Self-checks cannot recognise the sole Owner's own Person (unlinkable) | C-SA5 binding rule: the Owner does not take part in attendance and has no workforce profile (O-SA2); never creates or acts on a record of their own; C-SA4 detects                 |
| R-SA4 Single point of failure (absence, lockout, lost authenticator)        | C-SA6 recovery prevention mandatory before go-live (BACKUP-RECOVERY §6a (a)), including a backup copy of the authenticator; kiosk attendance does not depend on the Owner account  |
| R-SA5 Insider risk without a second person                                  | C-SA3, C-SA4; C-SA7 add a second Owner when staffing allows                                                                                                                        |

**Employee ID self-correction:** the prohibition stays in code. Under O-SA2 no Owner Person exists, so the case does not arise. If one is ever created: entered correctly at creation (checked twice against the HR record); any later correction without a second Owner is an exceptional action with a written reason, recorded in the release record and the next monthly review. The system will not technically block it (the Owner's account cannot be linked to their Person), so the rule is procedural. No additional implementation is needed before launch.

**O-SA1 (decided 2026-12-25):** a documented, rehearsed minimum viable break-glass database procedure (BACKUP-RECOVERY §6a (d)) is required before go-live; scripting and automation deferred to January 15, 2027. **O-SA2 (resolved 2026-12-25):** the Owner does not clock in or out; no workforce profile, enrollment, PIN, schedule or timesheet approval arrangement for the administrative account; prohibitions retained; no new approval workflow.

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

## 14. Manual exploratory UAT (Owner, MacBook, 2026-12-25) and post-launch backlog

**Scope and result.** The Owner ran exploratory UAT on the local synthetic stack (`tools/manual-uat-stack`, commit `8a9a134`, `main` `f677c0d`) and concluded it: the application meets the initial operational needs. No further comprehensive manual UAT cycle before launch (Owner direction).

| Workflow                                                         | Manual UAT status                            |
| ---------------------------------------------------------------- | -------------------------------------------- |
| Owner authentication and MFA                                     | Functional (Owner)                           |
| Workforce directory, search and filters                          | Functional (Owner)                           |
| Employee creation and editing                                    | Functional (Owner)                           |
| Engagements, Program assignments and supervisors                 | Functional (Owner)                           |
| Work contacts                                                    | Functional (Owner)                           |
| User account creation and linking                                | Functional (Owner)                           |
| Attendance credential issuance                                   | Functional (Owner)                           |
| Employee history                                                 | Functional (Owner)                           |
| Deactivation and reactivation                                    | Functional (Owner)                           |
| Organization management                                          | Functional (Owner)                           |
| Scheduling                                                       | Partially reviewed; **not** passed manually  |
| Attendance, kiosk, timesheets, approvals, role-based permissions | **Not manually tested**; not passed manually |

The untested workflows rely on their automated suites and on the deployment acceptance (synthetic walkthrough, D-1 to D-16, physical tablet checks T1–T12). They are not recorded as manually passed.

**Finding requiring a change before production:** employee ID requirement (permanent, manually assigned, 5–10 digits, used with the PIN at the kiosk). Tracked separately; proposal pending Owner approval.

**Post-launch backlog (deferred; not discarded):**

| #   | Item                                                                                                                                  | Source                 | Class                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | -------------------------- |
| BL1 | Dashboard wording                                                                                                                     | Owner UAT              | Usability                  |
| BL2 | Employee profile layout                                                                                                               | Owner UAT              | Usability                  |
| BL3 | Employee history descriptions                                                                                                         | Owner UAT              | Usability                  |
| BL4 | Direct account invitation from the employee profile                                                                                   | Owner UAT              | Usability                  |
| BL5 | `uat.sh stop` on macOS left processes running; a second stop was needed                                                               | Owner UAT              | UAT tooling (non-blocking) |
| BL6 | The web app treats any failed `/auth/me` (including 429 and 5xx) as signed out and shows the sign-in page instead of an error         | UAT stack verification | Minor bug                  |
| BL7 | Punches a few minutes outside a duty are flagged unscheduled (and ambiguous for multi-assignment staff); flags do not block           | UAT stack verification | Usability                  |
| BL8 | The global API limit is 300 requests/minute per client IP; staff and both tablets behind one IOK IP share it. Check on the deployment | UAT stack verification | Deployment check           |
