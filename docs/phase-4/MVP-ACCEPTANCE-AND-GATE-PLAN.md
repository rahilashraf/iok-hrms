# MVP acceptance assessment and gate remediation plan

**Status:** investigation and planning only. Owner authorization of 2026-12-21 (OPEN-DECISIONS §0ak). Baseline `main` `e7cde81`, after PR #71 (F6-MVP). PRs #64–#71 are merged. Draft PR #50 is open, unmerged and untouched at `2d0ca3b`.

**What was and was not done:**

- No application code changed, nothing was deployed, and no tablet was enrolled.
- No live record was read, no shared database was reset, and no workflow was run manually.
- No gate was closed, lowered or waived. TF1–TF6, P4-R1–P4-R5, B13-5 and the four attendance performance gates **stay open**.
- This is **not** a pilot-readiness or production-readiness decision.

**Evidence:**

- the governing documents;
- the code on `main`;
- the existing automated tests, with their results as recorded in the merged batch notes and in the CI runs of PRs #64–#71.

No test was re-run for this report, because the recorded evidence covers unchanged code.

It builds on [MVP-READINESS-AUDIT.md](MVP-READINESS-AUDIT.md) (the "audit") and does not repeat its tables.

## 1. Overall assessment

1. **Software: complete for the eight MVP requirements.** Every step exists in the UI and is enforced by the API, with automated evidence. The largest gap found by the audit was the missing daily list and timesheets. It is closed by F6 (PR #71, `attendance-lists.e2e.ts`, 14 tests).
2. **Cross-feature evidence: one gap.** No single automated test walks the whole chain:
   - Person → account → work → policy → PIN → kiosk → capture → derivation → daily list → timesheet.

   Each link is tested separately, with API fixtures for set-up. One browser fixture is a database row: policies take effect only from tomorrow (P4-D34), and the API process uses the real clock. §4 proposes one deterministic API-level test. That is the smallest addition that closes this gap.

   **Update (PR-1, Draft):** `mvp-acceptance.int-spec.ts` now walks the chain once at API level with synthetic data (§4.1). It closes the API-level evidence gap only. It does not replace the browser walkthrough, the Samsung tablet acceptance or deployment readiness, and it closes no gate.

3. **Real-data use: blocked by approved gates, not by code.**
   - The four performance gates and P4-R4 are required "before any real-data pilot or production use" (§0y; §0n items 4 and 6). They fail on the development container.
   - **Amended 2026-12-25** (DECISIONS.md, "Proportionate, risk-based acceptance"): the initial operational release needs only P4-R4's initial-release part (realistic workloads, three consecutive passing runs, one 30-minute sustained run). The four gates at their existing workloads and the S31-scale run are deferred, non-blocking full-scale work. Classification of every gate: §5.6.
   - Nothing is deployed, so checklist D-1 to D-16 is unverified.
   - The kiosk network control depends on D-4 and P4-R2, which are not done.
4. **Hardware and network acceptance: outstanding, and possible only on IOK's tablets and network.** This covers:
   - the Samsung tablet and kiosk-mode MDM;
   - IOK egress IPs;
   - the back/forward-cache check;
   - a screen-reader pass;
   - a presence capture at the kiosk.

**Readiness by stage** (stages defined in §8):

| Stage | Name                        | Readiness                                                                                                                             |
| ----- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Synthetic-data testing      | Can proceed now.                                                                                                                      |
| 2     | Infrastructure deployment   | Needs a deployment authorization and a hosting budget.                                                                                |
| 3     | Real-device acceptance      | Needs stage 2, IOK tablets and the IOK network.                                                                                       |
| 4     | Limited real-employee pilot | Blocked by the initial-release gates in §5.6, including P4-R4's initial-release part, and by the Owner dispositions in §9.            |
| 5     | Full operational use        | Blocked by P4-R1 to P4-R5 and by Phase 4.9 acceptance. Operation beyond the initial limits also needs P4-R4's full-scale part (§5.6). |

## 2. MVP acceptance matrix (deliverable A)

Classifications:

- **VERIFIED**: verified by existing automated tests, against synthetic data.
- **NEW TEST**: requires a new integration test.
- **HW/NET**: requires validation on real hardware or the real network.
- **GATE**: blocked by a security or operational gate.

One workflow can carry several classifications. GATE applies to **every** row for real data, through the performance gates and the undeployed system (§5). The column below names only gates specific to the row.

| #   | MVP requirement                                    | Classification                    | Evidence (existing)                                                                                                                                                                                                                  | Remaining                                                                                                                                                           |
| --- | -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Create employees and user accounts                 | VERIFIED per step; NEW TEST chain | `workforce.e2e.ts` add Person; `admin.e2e.ts` invitations; `auth.e2e.ts` MFA enrolment; `workforce.e2e.ts` "A8: link through a suggestion"; `first-run.int-spec.ts` bootstrap → second Owner → first Employee                        | The chain from Person to a working kiosk PIN (§4). First Owner bootstrap on the deployment (D-11)                                                                   |
| 2   | Edit employee profiles                             | VERIFIED                          | `workforce.e2e.ts` profile edit, stale edit, "protected details: hidden by default, audited reveal"; `scoped-access.int-spec.ts`                                                                                                     | None in software. Protected details, emergency contacts and account links need the Owner or a custom role (§3 B)                                                    |
| 3   | Assign employees to programs and schedules         | VERIFIED                          | `organization.e2e.ts`; `workforce.e2e.ts` "A1–A3 … two programs"; `scheduling.e2e.ts`; `phase3-lifecycle.e2e.ts`; `work.int-spec.ts`                                                                                                 | None                                                                                                                                                                |
| 4   | Enroll Samsung kiosk tablets                       | VERIFIED (Chromium); HW/NET       | `kiosk-admin.e2e.ts` "register a device: the enrollment code is shown once…"; `kiosk.e2e.ts` "enrollment stores only the non-extractable device key"; `kiosk-authentication.int-spec.ts`                                             | Real tablet, MDM kiosk mode, storage retention across sleep and reboot, time zone, IOK network (§3 C)                                                               |
| 5   | Issue and manage employee PINs                     | VERIFIED; HW/NET (one item)       | `kiosk-admin.e2e.ts` issue, reset, replay, self-issuance refusal, MFA; `attendance.e2e.ts` employee sets own PIN                                                                                                                     | Back/forward-cache restoration of a one-time dialog on real browsers (§5.5)                                                                                         |
| 6   | Clock employees in and out                         | VERIFIED (simulated); HW/NET      | `kiosk.e2e.ts` identify, confirm, clock in, breaks, "Not confirmed" / "Not recorded"; `attendance-capture.int-spec.ts` AT8–AT11, AT17, network flag mode; `attendance-capture-concurrency.int-spec.ts`                               | On the tablet over IOK's network: no `NETWORK_UNEXPECTED` (D-4, P4-R2). Presence (Salah) at the kiosk is tested in the API only (`attendance-presence.int-spec.ts`) |
| 7   | View daily attendance and employee timesheets      | VERIFIED                          | `attendance-lists.e2e.ts` (14: FULL and CLIPPED rows, supervision history, minors, pending, paging, keyboard, a11y); `attendance-day-read.int-spec.ts`; A1 timesheet contract tests                                                  | Response times of the 100-row list and of 10-Person × 31-day program timesheets are not performance-validated (BATCH-4.8-A1-NOTES). Part of the perf work           |
| 8   | Resolve missing punches and attendance corrections | VERIFIED                          | `attendance-review.e2e.ts` manual entry, correct and undo; `attendance.e2e.ts` correction request; `attendance-administration.int-spec.ts` 4.3B-D1/D2; `attendance-correction-acceptance.int-spec.ts`; `attendance-approvals.e2e.ts` | TF1 and TF2 (manual entry) are open security follow-ups (§5.1)                                                                                                      |
| X   | Whole chain, one deterministic run                 | VERIFIED (synthetic, API level)   | `mvp-acceptance.int-spec.ts` (PR-1, Draft; §4.1)                                                                                                                                                                                     | A UI walkthrough of the chain (§8 stage 3); Samsung tablet and IOK network acceptance; deployment and operations (§5)                                               |

## 3. Workflow findings (§3 A–D of the authorization)

### A. Organization setup

- **Model.** IOK Foundation is the single Organization and LegalEmployer. "IOK Islamic School" is a Program created in the UI. Work locations and positions are created in the UI, and assignments join a Person's engagement to a position and program.
  - Verified by `organization.e2e.ts` and `workforce.e2e.ts`.
  - If the school is a separate payroll employer, that is a Phase 6 question.
- **Attendance policy and bindings.** Policies, revisions and bindings are created at `/attendance/policies` (`attendance-policies.e2e.ts`, `attendance-policies.int-spec.ts`).
  - They need ORGANIZATION `attendance.policies.manage` with MFA. The built-in Owner and Admin both have it.
  - **Timing constraint (P4-D34):** a policy and a binding take effect from **tomorrow** at the earliest, in the organization time zone. An ORGANIZATION binding must therefore exist before the first punch. Without one, capture fails closed with `NO_ORGANIZATION_BINDING`.
  - **Operational rule:** finish set-up at least one full day before go-live, and check the effective policy for each assignment on the Person page.
- **Scheduling.** Schedules are optional for capture.
  - Unscheduled TIMED time is recorded and flagged `UNSCHEDULED_ATTENDANCE`.
  - With two TIMED assignments it is AMBIGUOUS, and needs an allocation decision (4.6C).
  - **Rule:** pilot staff with more than one TIMED assignment should have published schedules.

### B. Employee onboarding (synthetic identities)

| Step                                    | Who                                                             | Owner or database intervention?                                                                                                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First Owner                             | Operator                                                        | **Yes, once.** CLI `bootstrap-owner` in a Railway shell (by design; no HTTP endpoint). This is not SQL. A second Owner can be invited through the UI (decision Q4); optional and deferred under the single-administrator model (2026-12-25) |
| Create the Person                       | Admin or Owner                                                  | No                                                                                                                                                                                                                                          |
| Invite, activate, enrol MFA             | Admin or Owner issues the invitation; the employee activates it | No. The link is handed over manually (no email delivery). Privileged accounts must enrol TOTP                                                                                                                                               |
| Link the account to the Person          | **Owner** or a custom role with `workforce.read_protected`      | Owner intervention unless a custom HR role is created (§9 E6)                                                                                                                                                                               |
| Engagement, program, position, location | Admin or Owner                                                  | No                                                                                                                                                                                                                                          |
| Permissions                             | Admin or Owner                                                  | No. Invitations grant only ORGANIZATION or SELF roles; PROGRAM and supervisor grants are added after activation                                                                                                                             |
| Attendance number and PIN               | Admin or Owner (`attendance.manage_pins`)                       | No. The PIN is shown once. The employee can also set their own PIN with password and TOTP. There is no separate HR employee number (§9 E9)                                                                                                  |
| Ordinary profile edits                  | Admin or Owner                                                  | No                                                                                                                                                                                                                                          |
| Protected details, minors' records      | **Owner** or a custom role                                      | Owner intervention. The built-in Admin lacks `read_protected` and `read_minors`                                                                                                                                                             |

**No step after the first Owner bootstrap needs database access.**

### C. Kiosk enrollment

| Step                                     | Simulated in automated tests                                                   | Needs a real Samsung tablet or IOK's network                                                                                                                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register; one-time enrollment code       | Yes (`kiosk-admin.e2e.ts`)                                                     | No                                                                                                                                                                                                                                                                  |
| Enrol the kiosk app; non-extractable key | Yes, desktop Chromium (`kiosk.e2e.ts`)                                         | **Yes.** WebCrypto key persistence in Samsung Internet or Chrome on Android under MDM, across sleep, reboot and app updates. Behaviour if MDM clears site data. Kiosk pinning, no browser chrome or zoom, screen awake, time zone `America/Toronto`                 |
| Assign the work location                 | Yes                                                                            | No                                                                                                                                                                                                                                                                  |
| Authorized networks (FLAG mode)          | Yes, by injected addresses (`attendance-capture.int-spec.ts`)                  | **Yes.** IOK egress IPs (P4-R2). The client address must survive the Railway edge, the web forwarder and the API (`WEB_TRUSTED_PROXY_HOPS`, `TRUST_PROXY_HOPS`; D-4). Until D-4 passes, every capture may be flagged. FLAG mode records and flags; it never refuses |
| Signed requests, nonces, replay          | Yes (`kiosk-authentication.int-spec.ts`; forwarder boundary in `kiosk.e2e.ts`) | Clock skew of the real tablet against the server (nonce expiry)                                                                                                                                                                                                     |
| Suspend, resume, revoke                  | Yes (`kiosk-admin.e2e.ts`, `kiosk.e2e.ts`)                                     | A lost-device drill on the real tablet                                                                                                                                                                                                                              |

### D. Attendance operations

Each of these is VERIFIED in software (audit §2 D):

- capture, breaks, duplicates and invalid sequences;
- unscheduled time;
- missing clock-out;
- derivation;
- the daily list and timesheets;
- exceptions and corrections;
- approvals and settlement;
- historical scope and protected-Person privacy.

Operational notes:

- **Derivation lag.** Totals lag by up to `ATTENDANCE_JOBS_INTERVAL_MS` (15 min by default). The daily list and timesheets show pending derivation; they do not invent figures.
- **Monitoring.** The job status (`GET /attendance/jobs/status`) is visible only on the recalculation pages. There is no alert for a stalled backlog.
- **Missing clock-out.** The job closes the session as UNRESOLVED and raises `MISSING_CLOCK_OUT`.

**Normal workday (administrator):**

1. Morning: open `/attendance/daily` for today. Check that expected staff appear and that no row says "derivation pending" for long. The job status on the recalculation page shows the last tick.
2. During the day: answer kiosk problems (§7 procedures). Never record your own time: manual self-entry is refused.
3. Next morning:
   - open `/attendance/exceptions` and resolve `MISSING_CLOCK_OUT`, `UNSCHEDULED_ATTENDANCE` or `AMBIGUOUS` items, and `NETWORK_UNEXPECTED` flags;
   - answer correction requests at `/attendance/correction-requests`.
4. Weekly:
   - review `/attendance/timesheets` per program;
   - approve clean days at `/attendance/approvals`, never your own;
   - reconcile against the parallel record (§7).

**Common failures:**

| Failure                                          | Handling                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forgot to clock out                              | Next day: the `MISSING_CLOCK_OUT` exception. Manual entry of the clock-out, within the horizon, with a reason, or accept the employee's MISSING_PUNCH request |
| Forgot to clock in                               | The employee's correction request, or a manual entry by another administrator                                                                                 |
| Wrong time recorded                              | Correct the event (audited; can be undone), or accept a WRONG_TIME request                                                                                    |
| Punch on the wrong Person                        | Void the event with a reason; record the right Person by manual entry                                                                                         |
| Forgotten or locked PIN                          | Reset or unlock at `/attendance/pins` (shown once), or the employee sets a new one                                                                            |
| Tablet offline, or the kiosk says "Not recorded" | Paper sign-in sheet at the location. Manual entries from the sheet the same or next day (no offline submission, P4-D8)                                        |
| Tablet lost or stolen                            | Revoke at once. Register and enrol a replacement. Rotation is not supported                                                                                   |
| Every capture flagged `NETWORK_UNEXPECTED`       | Suspected D-4 or egress-IP misconfiguration. Captures are still recorded. Escalate to the operator; do not change networks ad hoc                             |
| An administrator's own time                      | Recorded by a second administrator (self-entry refused). Sole Owner (2026-12-25): does not take part in attendance (O-SA2); procedural rule C-SA5             |
| Derivation pending for hours                     | Check the job status; escalate to the operator (§7 worker monitoring)                                                                                         |

## 4. Evidence matrix and the proposed acceptance test

**Cross-feature gaps.** The existing tests share fixtures but never connect these hand-offs in one run:

1. **Account activation and linking → attendance self-service.** Activation is in `first-run.int-spec.ts`, but the account is never linked to a Person who then sets a PIN.
2. **UI-created policy → capture.** The browser suites insert a policy row in force today, because the API accepts only future dates.
3. **Admin-issued PIN on an admin-registered device → capture → job → daily list → timesheet.** `kiosk.e2e.ts` stops at capture, and `attendance-lists.e2e.ts` builds its days through the API, not the kiosk.

**Proposed test: `apps/api/test/mvp-acceptance.int-spec.ts`.** One API integration spec, using the existing integration harness and a `ManualClock`. 51 integration specs already use `ManualClock`; `kiosk-authentication.int-spec.ts` already signs kiosk requests.

**Every step goes through HTTP.** The only exception is the first Owner, created by the bootstrap function that `first-run.int-spec.ts` already uses. There are no SQL fixtures.

1. Bootstrap an Owner with the operator CLI function (`runCli(['bootstrap-owner', …])`, as `first-run.int-spec.ts` does); activate the account; enrol TOTP.
2. Create a program, position and work location. Create an ORGANIZATION policy and binding effective tomorrow.
3. Create a synthetic Person. Invite, activate and enrol. Link the account. Add an engagement and assignment. Grant a PROGRAM supervisor role to a second synthetic account.
4. Issue an attendance number and PIN (Owner). The employee also sets their own PIN through `/me`.
5. Register a kiosk. Enrol it with a generated non-extractable-equivalent test key, as in the existing signing helper. Add a location network.
6. **Advance the clock to tomorrow.** Identify, then clock in. Break start and end. A duplicate clock-in is refused. Clock out. Check the network flag for an allowed and an unexpected address.
7. Run the derivation job once. Read `GET /attendance/day`: FULL for the Owner, CLIPPED for the supervisor. Read the Person timesheet and the program timesheet. Check that the totals agree with the captured times and that nothing is labelled approved.
8. **Second day:** clock in only; run the job; `MISSING_CLOCK_OUT` appears. Make a manual clock-out by the Owner. The supervisor's self-approval of their own time is refused. Approve the day.

**Assertions on outcomes only:** status codes, derived totals and audit rows present. No timing assertion.

**Cost:**

- about 300–450 lines, one file, no production code;
- about 10–20 s added to the existing integration job;
- CI is free for this public repository, so **$0**;
- risk Low.

### 4.1 PR-1 result: synthetic API-level acceptance (Draft)

`apps/api/test/mvp-acceptance.int-spec.ts` implements the proposal above in one file. It runs on a scratch PostgreSQL database that it creates and drops. Its clock is a `ManualClock`, which the operator CLI also uses. Each step depends on the one before; after a failure the later steps are skipped and not reported as follow-on failures. No production code, contract, schema, migration or dependency changed.

| Step | What runs (HTTP unless stated)                                                                                                                                                                                                                                                                                       | Main assertions                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A    | First Owner by `runCli bootstrap-owner` (the documented first-run procedure); activation; MFA. Two programs, a position, a location. A TIMED ORGANIZATION policy and binding effective the next day. Three Persons, invited and linked accounts, work, a custom PROGRAM supervisor role and grant. Published duties. | A same-day policy is refused (`RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`). Linking signs the account out (B13-8). The supervisor enrols MFA on the grant.                                                                                                                                                                                                                           |
| B    | Numbers and PINs (Owner). The employee enrols an authenticator and sets their own PIN. Kiosk registration, one-time enrolment with a non-extractable P-256 key, location network.                                                                                                                                    | The enrolment code works once. The device is ACTIVE. Before the policy's first day a valid PIN is refused (stored attempt `INELIGIBLE`), and nothing is recorded.                                                                                                                                                                                                                    |
| C–D  | The clock moves to day 1. Signed kiosk identification and capture: clock in, break, clock out; a third Person from outside the network.                                                                                                                                                                              | Wrong PIN refused. A replayed nonce is refused before the PIN check, even with the right PIN. `ALREADY_CLOCKED_IN`, `NO_OPEN_BREAK`. Recorded instants equal the punches. `NETWORK_UNEXPECTED` only for the off-network capture.                                                                                                                                                     |
| E    | The attendance jobs (the scheduler's own service) drain the queue. Daily list, Person, own and program timesheets.                                                                                                                                                                                                   | Owner: FULL, 8 h present, 7.5 h net, `PENDING`, not settled. Supervisor: CLIPPED (no status, no Person totals; covered time only); no other program's Person; an ungranted program lists nothing; another program's Person's timesheet is 404, and the employee's is CLIPPED. The undutied Person's time is flagged `UNSCHEDULED_ATTENDANCE`. Totals agree with the captured events. |
| F    | Day 1 approval. Day 2: clock in only; the job marks the session UNRESOLVED. The Owner records the clock-out manually and resolves `MISSING_CLOCK_OUT`.                                                                                                                                                               | The supervisor's own day is `SELF_APPROVAL`. The employee cannot record a manual event (403). The open exception blocks approval until resolved. The corrected derivation and the two-day timesheet agree. Audit rows for every step; the invariant views are empty.                                                                                                                 |

Findings recorded while writing the test (behaviour as designed, no change made):

- **Exact instants.** There is no tolerance at duty edges. A capture 1 ms after a duty's end is unscheduled time and raises `UNSCHEDULED_ATTENDANCE`, which blocks approval. The test places punches on exact instants; it does not resolve or dismiss that exception.
- **Approval states.** Before a decision the day list reports `approvalStatus: 'PENDING'`, not `null`. After a current approval it reports `settled: true` (§0aa decision 5): the decision still matches the derivation, and nothing is pending or blocking. That is eligibility for later consumers. Phase 4 produces no payroll output.
- **Program timesheet.** A supervisor's program timesheet shows their own row FULL (SELF), and other Persons' rows CLIPPED.

**What this is, and what it is not:**

| Evidence                                        | Status                                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Complete synthetic API-level acceptance         | PR-1 (Draft): the chain above, at API level, with synthetic data.                                                               |
| Browser coverage of each workflow               | Existing per-workflow suites only (§2). No browser test walks the whole chain; that stays an operator walkthrough (§8 stage 3). |
| Real Samsung tablet and IOK network acceptance  | **Outstanding** (§8 stage 3; HW/NET rows).                                                                                      |
| Production deployment and operational readiness | **Outstanding** (§5; D-1 to D-16; P4-R1 to P4-R5).                                                                              |

PR-1 does not complete Phase 4.9 and closes no gate. TF1–TF6, P4-R1–P4-R5, B13-5 and the four performance gates stay open.

**Why not a browser test first.** The web and API processes use the real clock, so a browser chain must insert a policy row or wait a day. The API spec proves the hand-offs; the UI pages are already covered one by one. A thin browser walkthrough stays in operator acceptance (§8 stage 3).

## 5. Gate remediation register (deliverable B)

**Pilot column.** "Yes" means the governing documents require the item before a real-data pilot. "Owner ruling" means the documents gate it on attendance **production**, and whether a pilot counts as production is undecided (§9 E1). "Recommended" is this report's advice, not a ruling.

**Type:** C code, D documentation, I infrastructure, H hardware, P IOK policy.

### 5.1 Tracked security follow-ups TF1–TF6 (P4-R5)

| ID  | Exact requirement (§0y)                                                                                    | Status | Existing evidence                                                                                                                                                                                                              | Remaining work                                                                                                                                                                                                                                                                             | Blocks pilot?                                                                    | Type           | Complexity | Minimal remediation                                                                               | $0?                                 |
| --- | ---------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | -------------- | ---------- | ------------------------------------------------------------------------------------------------- | ----------------------------------- |
| TF1 | Manual entry (`POST /attendance/events`): Person-keyed protected-view auditing for an age-protected Person | Open   | The event-keyed `attendance.event.recorded` row exists. The Person-keyed pattern exists for correct, void and accept (BATCH-4.6MIN-B-NOTES item 17)                                                                            | Write the Person-keyed protected-view row on manual entry, as correct and void do                                                                                                                                                                                                          | Owner ruling. Recommended yes if any minor is in the cohort; not otherwise       | C              | Small      | Reuse the existing helper in the manual-entry transaction, plus an integration test               | Yes                                 |
| TF2 | Manual entry: re-authorization of an idempotent replay                                                     | Open   | The replay pattern for correct, void and accept re-authorizes (item 17)                                                                                                                                                        | Apply the same replay re-authorization to manual entry                                                                                                                                                                                                                                     | Owner ruling. Recommended yes: same endpoint and same PR as TF1                  | C              | Small      | Same PR as TF1                                                                                    | Yes                                 |
| TF3 | B13-5 database role separation (design D-10; DEPLOYMENT D-14)                                              | Open   | Approved procedure (SECURITY-OPERATIONS "Database roles"). Never rehearsed                                                                                                                                                     | (a) Rehearse locally: create `iok_owner` and `iok_app` on a disposable database; run the integration suite and the backup rehearsal as `iok_app`; confirm `ALTER TABLE … DISABLE TRIGGER` fails. (b) Apply at the first deployment                                                         | Owner ruling. **Recommended yes:** cheapest at first deployment, before any data | I + D (script) | Medium     | A local rehearsal script plus a written runbook step; production application in the deployment PR | Yes for (a); (b) is part of hosting |
| TF4 | Database-level protection of exception reopening (enforced by the API only)                                | Open   | API guard and tests (`attendance-review.int-spec.ts`)                                                                                                                                                                          | Store the reopening actor and add a guard trigger (migration)                                                                                                                                                                                                                              | Owner ruling. Recommended no: defence in depth that depends on TF3               | C (migration)  | Medium     | Defer to after TF3. Owner disposition                                                             | Yes                                 |
| TF5 | Historical-link remediation for unattributable records                                                     | Open   | Procedure drafted (PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md); fail-closed behaviour tested                                                                                                                                     | The Owner approves the procedure (§0q item 4). A **fresh** pilot database has no pre-history records. New ones arise only from link writes outside the API, which TF3 blocks                                                                                                               | Owner ruling. Recommended no, if the procedure is approved and TF3 applied       | D + P          | Small      | Approve the procedure                                                                             | Yes                                 |
| TF6 | Production-scale migration rehearsal on a restored backup (DEPLOYMENT §4)                                  | Open   | Migrations rehearsed on fresh and test databases. **PR-2 (Draft):** a synthetic S31-scale dump restored, then the 19 attendance migrations timed (local, diagnostic; PR-2-BACKUP-REHEARSAL-NOTES §4). No real backup rehearsed | For a **first** deployment, the migrations run on an empty database, so no production backup exists. Meaningful form now: an S31-scale **synthetic** database, dump and restore, then time `migrate deploy` of the attendance migrations. Repeat before every later migration on real data | Owner ruling on the fresh-database interpretation (§9 E8)                        | I + D          | Medium     | A local synthetic rehearsal recorded in a doc, possibly with the backup-coverage PR               | Yes (local)                         |

**TF1 and TF2: remediation in PR-5 (Draft; OPEN-DECISIONS §0am).** Both stay **Open** until the Owner rules on closure after merge. Writing the code does not close them.

- **TF1.** `POST /attendance/events` for a Person age-protected today writes one minimal Person-keyed `attendance.event.protected_viewed` row (`{view: 'attendance_events', operation: 'record', items: 1}`, actor = caller). It is written in the same transaction, after the event-keyed `attendance.event.recorded` row, which is unchanged. A failed write returns `503` and records nothing. This reuses the correct/void helper pattern. Access is not broadened.
- **TF2.** An idempotent replay re-runs the first attempt's checks, in the same order, before returning the stored response:
  1. the current link and link history (`SELF_ENTRY`);
  2. the Person reachable;
  3. minors access;
  4. coverage of the event date and of every date from the session's start date to the event date.

  An allowed replay of an entry for a protected Person writes the row with `replayed: true`. A refused replay returns the first-attempt refusal, with no stored body and no `Idempotency-Replayed` header. It writes no evidence; a `403` writes only the standard `access.denied` row. The key and fingerprint rules are unchanged: a different body under the same key is still `409 CONFLICT`.

- **Tests** (`attendance-administration.int-spec.ts`, block "manual entry: protected-view audit (TF1) and replay re-authorization (TF2)"):
  - **TF1:** the protected row for Owner and scoped-manager entries; the event rows intact; adults unchanged; refusal without minors access (no evidence, no row); a failed protected-view or event audit write is never an unaudited success, and a retry succeeds; break entries.
  - **TF2:** an authorized replay; a replay refused after:
    - program grant revocation;
    - minors access removed;
    - a scope change on the event date;
    - a scope change on the session's earlier start date (history), for clock-out and for breaks;
    - supervision ended (ASSIGNED_PEOPLE);
    - the caller linked to, then unlinked from, the Person.

    Also: a replay of a clock-out that closed an UNRESOLVED session; a fingerprint mismatch; a failed audit write on replay (`503`, no replayed row); four concurrent same-key requests (one event).

  - **Regressions.** The correct, void and acceptance behaviour is unchanged. In `attendance-corrections.int-spec.ts`, three exact-set assertions on a protected Person's rows now also list the two `record` rows that its manual set-up entries write. The `correct`, `void`, `replayed` and `list` rows they check are unchanged.

- **Limitations:**
  - A caller with no `attendance.manage` anywhere is refused by the route guard (`403 FORBIDDEN`) before the service runs, as before. This was already the case and is not TF2 evidence.
  - A replay is also refused when the Person's assignments on a relied-on date changed, even if the caller's grants did not. This matches correct and void, and fails closed.
  - Each manual entry adds one protection read, and each replay repeats the authorization reads. No paired performance comparison was run (§8 stage 1 expects one before the PR-5 item is ticked).

### 5.2 Production prerequisites P4-R1–P4-R5 (ROADMAP §3)

| ID    | Exact requirement                                                                                                                                                                                                                                                                                                          | Status                                                                 | Evidence                                                               | Remaining work                                                                     | Blocks pilot?                                                                    | Type  | Complexity      | Minimal remediation                                                  | $0?                   |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----- | --------------- | -------------------------------------------------------------------- | --------------------- |
| P4-R1 | Documented, Owner-approved records and privacy policy for attendance-evidence retention; nothing deleted automatically until then                                                                                                                                                                                          | Open                                                                   | No automatic deletion exists (verified in the audit)                   | IOK writes and approves the policy                                                 | Owner ruling. Recommended no for a short adult pilot, because nothing is deleted | P     | Policy work     | A one-page interim statement: "retain everything during the pilot"   | Yes                   |
| P4-R2 | IOK egress IP ranges recorded for the flag-mode allowlist, and the kiosk runbook (enrollment, loss, revocation, pepper, device keys)                                                                                                                                                                                       | Open                                                                   | Location networks UI and FLAG tests                                    | (a) IOK provides egress IPs. (b) Write the kiosk runbook                           | **Practically yes:** the network control is meaningless without it               | D + H | Small           | Docs PR for the runbook. IOK supplies the IPs; enter them at stage 3 | Yes                   |
| P4-R3 | F3 privacy sign-off extended to attendance and kiosk data, including cross-program aggregate visibility                                                                                                                                                                                                                    | Open                                                                   | Privacy tests (`attendance-lists.e2e.ts`, `scoped-review.int-spec.ts`) | IOK privacy review and sign-off                                                    | Owner ruling. Recommended yes before any minor's data                            | P     | Review          | A reviewer checklist from the existing privacy rules                 | Yes                   |
| P4-R4 | Two parts since 2026-12-25 (§5.6). Initial-release: realistic workloads (15 employees, 3 kiosks), existing thresholds, 3 consecutive passing runs, one 30-minute sustained run. Full-scale: the four gates in enforce mode on a reference environment (PERF-TIMING-POLICY §4), 10 of 10, plus the S31-scale attendance run | Open; fails on the dev container. MacBook did not qualify (2026-12-25) | §6                                                                     | Initial-release runs (PR #85 specs); full-scale: remediation, then a reference run | **Yes**, initial-release part only. Full-scale part: deferred, non-blocking      | C + I | Medium to large | §6                                                                   | Yes (Owner's MacBook) |
| P4-R5 | TF1–TF6 resolved or dispositioned; TF3 and TF6 complete                                                                                                                                                                                                                                                                    | Open                                                                   | §5.1                                                                   | §5.1                                                                               | Owner ruling; TF3 recommended                                                    | Mixed | —               | §5.1                                                                 | Yes                   |

### 5.3 Performance gates (P4-D26; §0n)

Since 2026-12-25 these four gates, at their existing workloads, are **full-scale benchmark qualification**: deferred and non-blocking for the initial release (§5.6). "Blocks pilot?" below is the earlier ruling, superseded for the initial release.

| Gate                   | Threshold | Last measurements (dev container; not acceptance)                                                                                             | Blocks pilot? |
| ---------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Presence consumer      | ≥ 50 PD/s | 4.5P: 55–60 (10/10) in a fast session; 25.6–28.6 after a container restart (§3.7)                                                             | **Yes**       |
| Presence lock hold p95 | ≤ 15 ms   | 4/10 runs on both 4.5P and `main` (11.3–20.2 ms); 24–34 ms in the slow session. PR #50 O1+O2: 8–9/10 against `main` 6/10 (not on `main`)      | **Yes**       |
| Full derivation        | ≥ 50 PD/s | 4.5P: 7/10 (48–54) fast; 23.6–24.9 slow. Later batches added work: 4.6C paired runs 33–40 PD/s on both sides; capture +1–3 ms p50 (4.6-min B) | **Yes**       |
| Backlog recovery       | ≥ 50 PD/s | 4.5P: 7/10 (48–53) fast; 24.2–24.9 slow                                                                                                       | **Yes**       |

For each gate:

- **Type:** C + I.
- **Remediation:** §6.
- **$0:** only with an Owner-controlled reference host.
- **Initial release:** realistic-workload counterparts in §5.6.

### 5.4 Deployment checklist D-1 to D-16 (DEPLOYMENT §8)

**Shared attributes:**

- Every item is "NOT YET VERIFIED", because no deployment exists.
- Every item needs infrastructure: a Railway deployment, which needs authorization and a hosting budget (§9 E4).
- Each blocks stage 2 and therefore every later stage.
- The checks themselves are documented, and most are minutes of operator work.

| ID   | Requirement                                     | Existing evidence                                                                                                     | Note                                                                                                           |
| ---- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| D-1  | Startup validation refuses unsafe settings      | `app-config.spec.ts`                                                                                                  | Trivial                                                                                                        |
| D-2  | `__Host-` session cookie attributes             | `auth.e2e.ts`, `proxy.e2e.ts` locally                                                                                 | Trivial                                                                                                        |
| D-3  | Security headers                                | `proxy.e2e.ts`                                                                                                        | Trivial                                                                                                        |
| D-4  | The edge appends the client IP                  | None possible locally                                                                                                 | **Critical for the kiosk network flag.** Start with `WEB_TRUSTED_PROXY_HOPS=0`; set hops only after D-4 passes |
| D-5  | Web reachable only through the edge             | —                                                                                                                     | Railway configuration                                                                                          |
| D-6  | API private                                     | —                                                                                                                     | Railway configuration                                                                                          |
| D-7  | CSRF and Origin                                 | `proxy.e2e.ts`                                                                                                        | Trivial                                                                                                        |
| D-8  | Rate-limit identity                             | Unit and integration tests                                                                                            | Depends on D-4                                                                                                 |
| D-9  | Migrations applied                              | CI migrate job                                                                                                        | Trivial                                                                                                        |
| D-10 | Backup and restore drill on a separate database | Local synthetic rehearsals only. PR-2 (Draft) adds the attendance, kiosk and PIN checks (PR-2-BACKUP-REHEARSAL-NOTES) | The backup-coverage PR (§7 PR-2) first                                                                         |
| D-11 | First run with real Owners                      | `first-run.int-spec.ts`                                                                                               | Real Owner accounts, not employee data                                                                         |
| D-12 | Accessibility on devices                        | axe in e2e                                                                                                            | Needs real devices and a screen reader                                                                         |
| D-13 | Production mode and the document gate (503)     | Not confirmed for this report                                                                                         | Trivial                                                                                                        |
| D-14 | Database roles                                  | None                                                                                                                  | = TF3 (b)                                                                                                      |
| D-15 | Exception identifier check                      | Migration test                                                                                                        | Run the SQL check                                                                                              |
| D-16 | Function `search_path` pins (148)               | Migration test                                                                                                        | Run the SQL check                                                                                              |

**Documentation inconsistencies.** These are flagged, not resolved here. None changes a policy.

1. **Two meanings of "D-10".** The TF3 tracker cites "D-10", which is the Batch 4.6-min B **design** decision D-10. DEPLOYMENT checklist D-10 is the backup drill, and the database-roles check is **D-14**.
2. **The checklist range in DEPLOYMENT §5 step 6.** It says "Run checklist §8 (D-1 to D-12)", but the checklist now runs to D-16.
3. **Two meanings of "D-5" and "D-7".** In §5.4 they are DEPLOYMENT checklist items (web reachable only through the edge; CSRF and Origin). The Phase 3 production controls with the same names are different: D-5 is the audit of cross-Program BUSY disclosures and D-7 is the overlaps-page query fix, both approved "before production" (OPEN-DECISIONS §2; phase-3 BATCH-3.8D-NOTES). This plan does not list those Phase 3 controls or P38C-L2 in its gate register; INITIAL-DEPLOYMENT-PLAN.md §4 and §5.3 do.

Items 1 and 2 should be clarified in the pilot runbook PR.

Item 2 is corrected in DEPLOYMENT §5 (2026-12-24). The initial operational deployment is planned in INITIAL-DEPLOYMENT-PLAN.md (proposed; OPEN-DECISIONS §0an).

### 5.5 Other operational and security items

| Item                                      | Requirement                                         | Status                                                                                                   | Remaining                                                                                                                                                             | Blocks pilot?                       | Type               | Complexity      | Minimal remediation                                          | $0?                              |
| ----------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------ | --------------- | ------------------------------------------------------------ | -------------------------------- |
| Kiosk security and network verification   | KIOSK-SECURITY; BATCH-4.7A-NOTES §7 item 6          | Simulated only                                                                                           | Real tablet, MDM, network (§3 C)                                                                                                                                      | **Yes**, before real capture        | H + I              | Medium          | The stage 3 checklist (§8)                                   | Yes, with IOK-owned tablets      |
| Back/forward-cache credential restoration | A one-time PIN or enrollment code must not reappear | Cleared on dismissal; restoration with the dialog open is unverified (automated Chromium never restores) | Check on the tablet and the admin browsers. If a restore shows the dialog, clear it on `pagehide`                                                                     | Recommended before real PINs        | H, then maybe C    | Small           | A manual check at stage 3; a tiny frontend PR only if needed | Yes                              |
| Backup, restore, disaster recovery        | BACKUP-RECOVERY; RPO 24 h and RTO 4 h are proposals | Local synthetic drills only. PR-2 (Draft) fingerprints and probes the attendance and kiosk tables        | (a) Extend the rehearsal script. (b) Provider backups. (c) One drill on the deployment. (d) Escrow the MFA key and `KIOSK_PIN_PEPPER`. (e) Owner approves RPO and RTO | **Yes** (D-10)                      | C (script) + I + P | Small to medium | §7 PR-2, then a stage 2 drill                                | (a) yes; (b) depends on the plan |
| Attendance worker monitoring              | Operational                                         | Job status visible only on the recalculation pages; no alert                                             | A daily manual check (runbook). An optional backlog indicator on the Attendance home                                                                                  | Recommended (manual check suffices) | D (+ optional C)   | Small           | Runbook step                                                 | Yes                              |

### 5.6 Initial-release classification (Owner decision, 2026-12-25)

DECISIONS.md, "Proportionate, risk-based acceptance". **No status changes here:** every gate keeps its status above. This table only says which gates block the initial operational release (up to 15 employees and 3 kiosks).

- **Blocking:** security, authorization, privacy, attendance accuracy, data integrity, regression, backup and recovery; and performance at realistic workloads (three consecutive passing runs; one 30-minute sustained run).
- **Deferred, non-blocking:** full-scale benchmark qualification, reconsidered on actual growth. It stays Open and is not waived.

| Gate                                                                                     | Status (unchanged)                                                                                                                         | Initial release                                                                                                     | Evidence still outstanding                                                                                                      |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| TF1, TF2                                                                                 | Open; fix merged (PR-5, #74)                                                                                                               | **Blocking** (privacy, authorization)                                                                               | Owner ruling on closure                                                                                                         |
| TF3 = B13-5                                                                              | Open                                                                                                                                       | **Blocking** (data integrity)                                                                                       | PR #83 review and merge; applied at the first deployment (D-14)                                                                 |
| TF4                                                                                      | Open                                                                                                                                       | **Blocking as a disposition** (security)                                                                            | Owner disposition (E1; recommended: defer the database guard; the API guard is tested)                                          |
| TF5                                                                                      | Open                                                                                                                                       | **Blocking as a disposition** (integrity)                                                                           | Owner approval of the procedure (E11)                                                                                           |
| TF6                                                                                      | Open                                                                                                                                       | **Blocking** (data integrity, recovery). Its S31-scale synthetic database is a migration rehearsal, not a benchmark | Owner ruling E8 on the fresh-database form; the PR-2 synthetic rehearsal is diagnostic so far                                   |
| P4-R1                                                                                    | Open                                                                                                                                       | **Blocking** (privacy)                                                                                              | Owner-approved retention statement                                                                                              |
| P4-R2                                                                                    | Open                                                                                                                                       | **Blocking** (security, operations)                                                                                 | IOK egress IPs; kiosk runbook                                                                                                   |
| P4-R3                                                                                    | Open                                                                                                                                       | **Blocking** (privacy)                                                                                              | Privacy sign-off                                                                                                                |
| P4-R4                                                                                    | Open                                                                                                                                       | **Split.** Initial-release part **blocking**; full-scale part **deferred**                                          | The rows below                                                                                                                  |
| P4-R5                                                                                    | Open                                                                                                                                       | **Blocking**                                                                                                        | TF1–TF6 as above                                                                                                                |
| Presence consumer ≥ 50 PD/s (400-Person workload)                                        | Open                                                                                                                                       | **Deferred** (full-scale)                                                                                           | Not needed at launch: PRESENCE is excluded from December 31 (DECISIONS.md, 2026-12-25)                                          |
| Presence lock hold p95 ≤ 15 ms (400-Person workload)                                     | Open                                                                                                                                       | **Deferred** (full-scale). Realistic counterpart: IP-1 capture lock hold p95 ≤ 15 ms, **blocking**                  | IP-1 runs                                                                                                                       |
| Full derivation ≥ 50 PD/s                                                                | Open                                                                                                                                       | **Deferred** (full-scale). Realistic counterpart: IP-2 and IP-3, **blocking**                                       | IP-2 and IP-3 runs (thresholds approved by the Owner)                                                                           |
| Backlog recovery ≥ 50 PD/s                                                               | Open                                                                                                                                       | **Deferred** (full-scale). Realistic counterpart: IP-3, **blocking**                                                | IP-3 runs                                                                                                                       |
| IP-1 to IP-3 (PR #85, not on `main`)                                                     | Not run                                                                                                                                    | **Blocking**                                                                                                        | Three consecutive passing runs each, enforce mode, release candidate commit, conditions recorded                                |
| IP-4 (PR #85)                                                                            | Not run                                                                                                                                    | **Blocking**                                                                                                        | One 30-minute run (replaces the two proposed 120-minute runs); lock waits per option C, first vs final 7.5 minutes (2026-12-25) |
| Scheduling smoke, enforce mode (PERF-TIMING-POLICY §4.1)                                 | MacBook 2026-12-25: 10 of 10 passed at an earlier commit; qualification **failed** (`cpuOutsideFivePercent`); kept as preliminary evidence | **Blocking** (Owner decision 2026-12-25)                                                                            | **Decided 2026-12-25:** 3 consecutive runs on the release commit; ≥ 50 PD/s full-scale target deferred, not passed              |
| S31-scale attendance run; 120-minute sustained sessions; 10 of 10 on a qualified machine | Not implemented or not run                                                                                                                 | **Deferred** (full-scale)                                                                                           | Before operation beyond the initial limits                                                                                      |
| D-1 to D-16; restore drill (D-10)                                                        | Not verified                                                                                                                               | **Blocking** (security, recovery)                                                                                   | On the authorized deployment                                                                                                    |
| Attendance accuracy (golden scenarios, PR #81)                                           | Not merged                                                                                                                                 | **Blocking**                                                                                                        | Review, merge and a passing run                                                                                                 |

## 6. Performance remediation

**What the measurements show:**

1. **The environment is a large factor.**
   - The same code moved by about 2× across a container restart: 55–60 PD/s became 25–29 PD/s for the consumer on the 4.5P code (§3.6 vs §3.7).
   - A shared development container cannot accept or reject a gate (PERF-TIMING-POLICY §4).
2. **Software margins are thin even in fast sessions.** Profiling found the consumer latency-bound per statement (§3.5): it does not wait on I/O or locks; the time goes to:
   - 34–44 statements per Person-day;
   - about 5–6 ms of planning;
   - about 0.17 ms of ORM and driver cost per statement.

   In fast sessions:
   - 4.5P (C1–C3) met the consumer gate in 10 of 10 runs;
   - derivation passed in 7 of 10;
   - lock hold passed in 4 of 10.

3. **Later batches added work on the measured paths:**
   - capture +1–3 ms at p50 (4.6-min B);
   - an approvals invalidation trigger (4.6B);
   - allocation-decision reads (4.6C).

   Each was paired against `main` and found no measurable regression. The absolute numbers moved, but the newest derivation figures are 33–40 PD/s on both sides.

4. **The lock-hold gate measures the PRESENCE_CONFIRM capture transaction, which 4.5P did not touch.**
   - PR #50's O1 and O2 cut statements under the Person lock from 21 to 14, and improved passes from 6 to 8–9 of 10.
   - PR #50 is based on `2a42e76` and is now well behind `main`.
5. **Production adds network latency.**
   - On Railway, the API and PostgreSQL are separate services. An RTT of 0.3–1 ms multiplies by 34–44 statements.
   - Statement count, not query speed, is the production risk (§3.5 production note).

**Conclusion:** both causes apply. Better hardware alone would probably pass the consumer gate, and might pass derivation narrowly, but the lock hold stays marginal. Hardware-only acceptance would also be fragile once production round-trip latency is added.

**Least expensive credible path:**

1. **P-1 (code, $0): lock-hold remediation.**
   - Bring O1 and O2 onto current `main`, under the decision in §9 E3.
   - Paired comparison against `main` on the dev container, as condition §0n(a) requires.
   - Diagnostic only.
2. **P-2 (code, $0, only if P-1 is not enough): derivation statement reduction.**
   - C4: plan reuse for the 6–8 most-planned statements.
   - Further merging of reads.
   - Equivalence and race tests as in 4.5P.
3. **P-3 (verification, $0 only with an Owner-controlled host):**
   - **The host:** dedicated cores, at least 2 and preferably 4, at ≥ 3 GHz; SSD; Node 24; PostgreSQL 17; no other load. It must meet PERF-TIMING-POLICY §4 (§0n item 7).
   - **The runs:** 10 runs per gate on the candidate commit and on `main`, every run reported. Calibrate with the CPU micro-benchmark, `pg` round trip and `pg_test_fsync`.
   - **Option:** add artificial RTT (`tc netem` 0.5 ms) as a **diagnostic** of Railway-like latency.
   - **Which hosts qualify:** GitHub-hosted runners, free-tier cloud VMs and shared or burstable instances **do not** meet "dedicated CPU" and can give diagnostics only (assumption: typical free tiers are shared or burstable; the Owner can confirm any specific offer).
4. **P-4 (only if no such host exists):** the R2 plan in Draft PR #50, about $5–15 with a $50 cap. This needs an explicit budget exception (§0n condition e). It is **not** authorized here.

**A passing local benchmark does not satisfy full-scale acceptance.** Only an enforce-mode run on a documented reference environment closes a full-scale gate. Locally passing numbers only decide whether a reference session is worth spending.

**Since 2026-12-25,** P-1 to P-4 are full-scale work: deferred and non-blocking for the initial release. The initial release needs the realistic-workload runs in §5.6 instead.

## 7. Minimal implementation plan (deliverable C)

Each PR is separate, narrow, and needs its own Owner authorization. Ordered by value and risk; high-risk changes are never combined.

| #    | PR                                                                                                                                                                                                                                | Kind                | Risk   | Depends on                  | $0           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------ | --------------------------- | ------------ |
| PR-1 | **MVP chain acceptance test** (`mvp-acceptance.int-spec.ts`, §4)                                                                                                                                                                  | Test only           | Low    | —                           | Yes          |
| PR-2 | **Backup rehearsal coverage:** attendance, kiosk and PIN fingerprints and append-only probes, and the invariant view, in `scripts/backup-restore-rehearsal.sh`. Records a TF6-style synthetic timing of the attendance migrations | Script and test     | Low    | —                           | Yes          |
| PR-3 | **Pilot and kiosk runbook** (P4-R2 part b): ordered set-up, the §3 D procedures, MDM settings, lost device, pepper and key escrow, worker check, parallel records, exit and rollback, and the two D-10 / D-12 doc clarifications  | Docs only           | Low    | —                           | Yes          |
| PR-4 | **B13-5 local rehearsal** (TF3 a): a script that creates the two roles on a disposable database and runs the integration suite and rehearsal as `iok_app`                                                                         | Ops script and doc  | Medium | PR-2 (probes)               | Yes          |
| PR-5 | **TF1 + TF2** (manual-entry protected-view audit and replay re-authorization)                                                                                                                                                     | Backend security    | Medium | Owner disposition (E1)      | Yes          |
| PR-6 | **Lock-hold remediation** (O1 and O2 on current `main`)                                                                                                                                                                           | Backend performance | Medium | Owner decision E3           | Yes          |
| PR-7 | **Derivation statement reduction** (C4), only if P-3 diagnostics need it                                                                                                                                                          | Backend performance | Medium | PR-6 measured               | Yes          |
| PR-8 | **Optional:** clear one-time dialogs on `pagehide`; a job-backlog indicator for organization managers                                                                                                                             | Frontend            | Low    | The stage 3 finding         | Yes          |
| —    | **Deployment preparation** (Railway services, variables, roles, backups): an operator task, not a code PR                                                                                                                         | Infrastructure      | High   | E4 authorization and budget | No (hosting) |

## 8. MVP rollout checklist by stage (deliverable D)

Each stage needs its own Owner authorization. Nothing below is authorized by this report.

### Stage 1: synthetic-data testing (local and CI)

- [ ] PR-1: the chain test, green in CI. (Draft PR open; ticked only after the Owner merges it.)
- [ ] PR-2: backup rehearsal with attendance coverage, run on a disposable database. (Draft PR open; run locally on synthetic data, PR-2-BACKUP-REHEARSAL-NOTES; ticked only after the Owner merges it.)
- [ ] PR-4: the B13-5 rehearsal passes; the guard probes are refused for `iok_app`.
- [ ] PR-5 and PR-6 (as ruled): merged with paired performance comparisons. (PR-5: Draft PR open; no paired performance comparison run yet.)
- [ ] P4-R4 initial-release part (§5.6): the realistic-workload specs pass three consecutive runs each, and one 30-minute sustained run, in enforce mode on the release candidate commit, with machine conditions recorded. Accepted only by the Owner.
- [ ] _Deferred, non-blocking:_ P-3 reference-host runs. All four gates pass 10 of 10 in enforce mode, and the S31-scale attendance run is done. **This closes P4-R4's full-scale part only by a separate Owner acceptance.**

### Stage 2: infrastructure deployment (synthetic data only)

- [ ] Deployment authorization and budget (E4).
- [ ] Two roles from the first migration (TF3 b, D-14). Provider backups or PITR on. MFA key and `KIOSK_PIN_PEPPER` escrowed separately from dumps.
- [ ] First Owner by CLI bootstrap (D-11). A second Owner is optional and deferred (single-administrator model, 2026-12-25); recovery prevention per BACKUP-RECOVERY §6a (a) done instead.
- [ ] D-1 to D-16 recorded with date and operator. `WEB_TRUSTED_PROXY_HOPS=0` until D-4 passes.
- [ ] One restore drill of the deployed database with attendance tables (D-10), timed against the RPO and RTO (E10).
- [ ] Optional diagnostic: the presence and derivation specs against the deployment's database latency. This is not acceptance.

### Stage 3: real-device acceptance (synthetic people, IOK tablets, IOK network)

- [ ] IOK egress IPs recorded and entered as location networks (P4-R2 a). The kiosk runbook is approved.
- [ ] Each tablet:
  - MDM kiosk mode, time zone `America/Toronto`, screen awake;
  - register, enrol, Active; the code cannot be retrieved afterwards;
  - the key survives sleep and reboot.
- [ ] Clock in, break and clock out (presence: not in the December 31 launch) on IOK Wi-Fi: no `NETWORK_UNEXPECTED`. From a hotspot: flagged.
- [ ] Suspend, resume, revoke. A lost-device drill. With Wi-Fi off, the kiosk says "Not recorded", and the manual entry from a paper sheet is audited.
- [ ] Back/forward-cache check on the tablet and the admin browsers (PR-8 if needed). A screen-reader pass (D-12).
- [ ] An operator walkthrough of the full chain through the UI, with set-up done the day before.

### Stage 4: limited real-employee pilot

- [ ] **P4-R4 initial-release part accepted by the Owner** (§5.6). The full-scale part is not required here.
- [ ] Owner dispositions recorded for TF1–TF6 and P4-R1–P4-R3 (E1). TF3 complete.
- [ ] A small **adult** cohort (E5). Existing attendance records remain the record of truth (E7). Nothing feeds payroll.
- [ ] Policy and binding effective at least one day before the first punch. Schedules for staff with more than one TIMED assignment.
- [ ] Daily: check exceptions and the job status. Weekly: reconcile against existing records. Defined exit and rollback: stop kiosk use and keep existing records; the IOK data is kept, not deleted (P4-R1).

### Stage 5: full operational use

- [ ] P4-R1 to P4-R5 complete. Phase 4.9 acceptance passed. The S31-scale run and P4-R4's full-scale part are required before operation beyond the initial limits, as reconsidered by the Owner on actual growth.
- [ ] Production-readiness decision by the Owner.
- [ ] Quarterly restore drills.
- [ ] TF6 rehearsal before every later migration on real data.

## 9. Owner decisions (deliverable E)

Only unresolved items are listed. Each item gives a recommendation and the consequence.

**Status 2026-12-25 (Owner decision package approvals; DECISIONS.md, OPEN-DECISIONS §0ao):** E8 (TF6 option A for the initial deployment), E10 (RPO 24 h, RTO 4 h, verified by the recovery drill) and E11 (TF5 procedure approved, not applicable at launch) are **decided**. E9 was decided by ID-1 (the attendance number is the employee ID). E2 and E5 were decided earlier. E6 was decided by item 18 (OPEN-DECISIONS §0ap). In §5, TF1 and TF2 are closed by Owner decision, TF4 is deferred with a recorded residual risk, and the P4-R1 interim statement and the P4-R3 sign-off for the initial scope (adults, TIMED only, no minors or volunteers in attendance) are approved. **None of these is a completed technical verification, and no gate is passed by them**: TF3 still needs D-14 on the deployment (PR #83 merged), and P4-R2, P4-R4 (initial part) and P4-R5 stay Open until their evidence exists.

| #   | Decision                                                                                         | Recommendation                                                                                                                                                                                                                                            | Consequence                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Does a limited real-employee pilot count as "attendance production" for TF1–TF6 and P4-R1–P4-R3? | **Yes for TF1, TF2 and TF3.** TF6 in the fresh-database form (E8). TF4 deferred. TF5 by approving the procedure. P4-R1 by an interim "retain everything" statement. P4-R3 before any minor                                                                | Adds PR-4 and PR-5 before stage 4. It avoids running real data on a database whose guards an owner-role credential can bypass                                    |
| E2  | How the performance gates will be verified at $0                                                 | **Decided 2026-12-25** (DECISIONS.md): initial release on the Owner's MacBook with conditions recorded, 3 consecutive runs, one 30-minute sustained run. Full scale: software first (PR-6, then PR-7 if needed), then a qualified host. R2 not authorized | Full-scale P4-R4 stays open and deferred; it no longer blocks stage 4                                                                                            |
| E3  | PR #50: how its O1 and O2 lock-hold work reaches `main`                                          | Authorize a **new** narrow PR porting O1 and O2 onto current `main`. Keep PR #50 unchanged as the historical record and R2 plan, until the Owner closes it                                                                                                | Alternative: authorize updating PR #50 itself. It is 13 commits on an old base, and also carries the timing-gate script and CI changes, so it is a larger review |
| E4  | Deployment authorization and hosting budget for stage 2 (hosting is not testing spend)           | Authorize a synthetic-data deployment with a monthly cost cap, only after stage 1                                                                                                                                                                         | No D-check, restore drill or device acceptance is possible without it                                                                                            |
| E5  | Pilot cohort                                                                                     | Adults only. No age-protected Persons until TF1 and P4-R3 are closed                                                                                                                                                                                      | Reduces the privacy exposure; the minors' workflow stays unproven in operation                                                                                   |
| E6  | Who links accounts and edits protected details                                                   | Owners only for the pilot. A custom HR role later if workload requires it                                                                                                                                                                                 | Owner involvement in each onboarding; the smallest privileged group                                                                                              |
| E7  | Parallel records during the pilot                                                                | Existing records stay the record of truth. Weekly reconciliation. IOK figures never feed payroll during the pilot                                                                                                                                         | Double entry for staff for the pilot period                                                                                                                      |
| E8  | TF6 for a first deployment, where no production backup exists                                    | Accept a synthetic S31-scale rehearsal (PR-2) for the first deployment. Require the full TF6 before every later migration on real data                                                                                                                    | Otherwise TF6 cannot be satisfied before the first deployment                                                                                                    |
| E9  | Is the attendance number the MVP "employee number"?                                              | Yes, for the MVP. An HR employee number is a later enhancement                                                                                                                                                                                            | No new field. Payroll identifiers stay a Phase 6 decision                                                                                                        |
| E10 | RPO, RTO and the backup plan (PITR may cost more)                                                | Daily backups (RPO 24 h) and RTO 4 h for the pilot; PITR before full use                                                                                                                                                                                  | Up to one day of attendance re-entered from the parallel record after a restore                                                                                  |
| E11 | Approval of the TF5 remediation procedure (§0q item 4)                                           | Approve it as written                                                                                                                                                                                                                                     | Allows disposing of TF5 without code                                                                                                                             |

## 10. Hardware, infrastructure and spend

**Actual IOK hardware or network:**

- the Samsung tablets with MDM;
- IOK egress IPs and on-site Wi-Fi;
- key persistence across sleep and reboot;
- presence at the kiosk;
- the back/forward-cache and screen-reader checks;
- the lost-device drill.

**Paid infrastructure, if unavoidable:**

- Hosting for stage 2 and later (Railway). This is outside the $0 testing budget and needs E4.
- R2 (about $5–15) only if no Owner-controlled reference host exists (E2). **Not authorized** (Owner, 2026-12-22; permanent $0 testing policy). P-3 uses an existing, temporarily dedicated computer qualified per `docs/perf/REFERENCE-MACHINE.md`. Until then P4-R4's full-scale part is an outstanding, deferred verification requirement; thresholds are not relaxed (`docs/TESTING-COST-POLICY.md` §5 L1). The initial-release part runs on the Owner's MacBook with conditions recorded (§5.6).

**Everything in stage 1 is $0.**

## 11. Recommended next implementation task

**PR-1, the MVP chain acceptance test.** It is:

- test-only;
- Low risk;
- $0;
- about 10–20 s of CI.

It closes the only identified end-to-end evidence gap, and it needs no Owner policy ruling.

In parallel, the Owner can decide E1–E3, which unblock PR-4 to PR-6, the work that moves the real blockers.
