# Owner decision package: remaining decisions before the December 31, 2026 launch

**Status: DECISIONS RECORDED 2026-12-25 (table below); open: items 8, 10, 13 (remaining merges), 16, 22. Nothing is closed or passed by being written here.** Prepared 2026-12-25 against `main` `862d443` (PR #81 merged). Every gate named here (TF1–TF6, P4-R1–P4-R5, B13-5, the IP gates) **stays Open** until the Owner decides or the evidence exists.

**Update 2026-12-25 (Owner's consolidated approval):** items **1, 2, 3, 4, 5, 6, 7, 9, 11, 14, 15, 20 and 21 are APPROVED as recommended**, with the Owner's qualifications (DECISIONS.md, "Owner decision package approvals"; OPEN-DECISIONS §0ao). Items **8, 10, 12, 13, 16, 17, 18, 19 and 22 remain OPEN**. **Later the same day, items 17, 18 and 19 were DECIDED** (single-administrator operating model; DECISIONS.md and OPEN-DECISIONS §0ap). O-SA1 and O-SA2 were raised and decided the same day (next paragraph).

**Update 2026-12-25 (O-SA1, O-SA2):** O-SA1 decided: a documented and rehearsed minimum viable break-glass database recovery procedure is required before go-live (documented and rehearsed locally on synthetic data (docs/phase-4/BREAK-GLASS-REHEARSAL.md); production confirmation at the first recovery drill); scripting and automation deferred to January 15, 2027. O-SA2 resolved: the Owner does not take part in attendance; no workforce profile, enrollment, PIN, schedule or timesheet-approval arrangement for the administrative account (DECISIONS.md, "O-SA1 and O-SA2"; OPEN-DECISIONS §0aq).

Three things are kept distinct throughout:

- **Approved decision:** the Owner's ruling is recorded.
- **Technical verification:** the evidence (tests, rehearsals, drills, tablet checks, release runs) exists and is recorded. No approval above supplies it.
- **Gate closed:** the gate's documented evidence, or an explicitly authorized disposition, is recorded. **No gate is closed by these approvals**; TF3, P4-R1–P4-R5, B13-5, G1–G10 and the initial-release performance runs stay Open until their evidence exists.

| Item                            | Status                                              | Qualification or what remains                                                                                        |
| ------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 1 TF1/TF2                       | APPROVED: closed                                    | On PR #74                                                                                                            |
| 2 TF3/B13-5 residuals           | APPROVED: three residuals accepted                  | PR #83 merged (`f1b3754`); D-14 on the deployment outstanding; TF3 Open                                              |
| 3 TF4                           | APPROVED: option A, deferred                        | API enforcement retained; residual risk recorded                                                                     |
| 4 TF5 (E11)                     | APPROVED: procedure                                 | Not applicable to the fresh production database                                                                      |
| 5 TF6 (E8)                      | APPROVED: option A for the initial deployment       | Restored-backup rehearsal for every later migration; production migration verification and recovery drill not waived |
| 6 P4-R1                         | APPROVED: interim statement                         | Interim only; formal records policy later                                                                            |
| 7 P4-R3/F3 (4)                  | APPROVED: initial scope                             | Adults, TIMED only, no minors or volunteers in attendance; IDs grant no eligibility; re-review before expansion      |
| 8 Egress IPs                    | OPEN                                                | On site Dec 30 at the latest                                                                                         |
| 9 Kiosk runbook                 | APPROVED                                            | Align with PR #90; physical T1–T12 mandatory                                                                         |
| 10 MacBook release runs         | OPEN                                                | IP-1/IP-2 diagnostic done (passed, diagnostic only); release-commit runs next                                        |
| 11 IP-4 drift rule              | APPROVED: option A                                  | 7.5-minute windows; not changed after results                                                                        |
| 12–13 Merges                    | 12 MERGED; 13 OPEN                                  | One authorization per PR                                                                                             |
| 14 Option D                     | APPROVED; AMENDED 2026-12-26: US$25 limit withdrawn | US$25 hard limit superseded; alerts, replica limits, monitoring kept; no provisioning; checklist §1.2                |
| 15 RPO/RTO                      | APPROVED: 24 h / 4 h                                | Verified by the recovery drill; reassessed before paper stops                                                        |
| 16 Provisioning and deployment  | OPEN                                                | After items 10 and 14                                                                                                |
| 17 Release-window administrator | DECIDED: Rahil Ashraf (single administrator)        | R-TF3-3 independence amended; all technical controls retained; PR #83 unchanged; D-14 mandatory                      |
| 18 People                       | DECIDED: Rahil Ashraf sole Owner                    | Second Owner and second publisher optional, deferred; single-Owner recovery BACKUP-RECOVERY §6a                      |
| 19 Program record names         | DECIDED: IOK Foundation; IOK Islamic School         | Exact record names                                                                                                   |
| 20 Phases 1 and 2               | APPROVED: accepted                                  | Employee ID still mandatory before deployment; untested functionality not passed                                     |
| 21 G1–G10, O1–O7, accuracy      | APPROVED as criteria                                | No gate passed                                                                                                       |
| 22 Tablet verification          | OPEN                                                | Dec 29 and Dec 30                                                                                                    |

It consolidates the pending items from INITIAL-DEPLOYMENT-PLAN.md §12 (D-I1 to D-I18), OPEN-DECISIONS.md §0y (TF1–TF6) and §0ak (E1–E11), ROADMAP.md §3 (P4-R1 to P4-R5), MVP-ACCEPTANCE-AND-GATE-PLAN.md §5 and §9, and PR #85's §8. Where an earlier recommendation already exists, it is repeated, not changed.

**How to answer (open items):** reply with the item number and "approve as recommended", or the option you choose. Items in Part G need no answer before December 31.

## Deadlines on the critical path

| Date   | What needs the Owner                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Dec 26 | Item 11 (IP-4 drift rule, before the release run); the IP-1/IP-2 diagnostic on the MacBook                                      |
| Dec 27 | Merge authorizations (item 13); items 1–5 (gate rulings), so the release commit can be fixed                                    |
| Dec 28 | MacBook release runs (item 10); items 6–9 and 15–21; spending and deployment authorization (items 14 and 16)                    |
| Dec 29 | Deployment, D-1 to D-16, restore drill, tablets T1–T11; administrator for the migration window: Rahil Ashraf (item 17, decided) |
| Dec 30 | Real data entry; **attendance policies saved by Dec 30** (P4-D34); egress IPs recorded on site (item 8)                         |

## Part A. Gate rulings (P4-R5: TF1–TF6, B13-5)

P4-R5 is met when each of TF1–TF6 is resolved or dispositioned by an explicit Owner decision, and TF3 and TF6 are complete (ROADMAP §3). Proposed together as D-I9.

**1. TF1 and TF2: close?** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: the manual-entry protected-view audit (TF1) and re-authorization of idempotent replays (TF2) were implemented in PR #74 (merged; OPEN-DECISIONS §0am). Close both?
- Options: (a) close; (b) keep open with a reason.
- **Recommendation: (a) close.** The code, its tests and its review are merged; writing the code did not close them (§0am).
- Blocks: P4-R5, go-live gate G6.

**2. TF3 / B13-5: database role separation** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Not a ruling: it is completed by verifying D-14 on the deployment (PR #83 merged, `f1b3754`). The Owner decisions R-TF3-3, S4 and N8 (2026-12-25) are applied in PR #83.
- Needs: (a) merge authorization for PR #83 (**done: merged `f1b3754`**); (b) acceptance of its three open review nits as residuals: the runtime role can set harmless session presets on itself; a connection pooler such as PgBouncer would need to accept the `options` parameter (none is used); `owner-login.sql` is exercised by the rehearsal, not by CI.
- **Recommendation: authorize the merge and accept the three nits as recorded residuals.** Done: merged `f1b3754`; the residuals are accepted.
- Evidence: PR #83 (independent security review; blocker B1 fixed in `7430979` and rehearsed with exit 0).
- Blocks: P4-R5, G6, D-14.

**3. TF4: database-level protection of exception reopening** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: the API enforces it; the database does not (review I2).
- Options: (a) defer until after go-live, the API control stays; (b) implement before launch (new migration and tests, a further review).
- **Recommendation: (a) defer.** Only the runtime role reaches the database after TF3, and it goes through the API.
- Blocks: P4-R5.

**4. TF5: historical-link remediation procedure (E11)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: approve PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md as written?
- **Recommendation: approve as written.** On a fresh production database there are no historical unattributable records, so it is not applicable at launch; the approved procedure covers any later case.
- Blocks: P4-R5.

**5. TF6: migration rehearsal for a first deployment (E8)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: TF6 asks for a production-scale migration rehearsal on a restored backup. A first deployment has no production backup.
- Options: (a) for the first deployment, accept the synthetic S31-scale rehearsal (PR #76 scripts; diagnostic timing in PR-2-BACKUP-REHEARSAL-NOTES §4) plus the migrations applied to an empty database (CI and the deployment itself); require the full TF6 before every later migration on real data; (b) treat TF6 as unmet.
- **Recommendation: (a).** It applies to the employee ID migration as well: at the first deployment it runs on an empty database. Every migration after go-live needs the full rehearsal on a restored backup.
- Blocks: P4-R5.

## Part B. Privacy (P4-R1, P4-R3, F3 (4))

**6. P4-R1: interim retention statement** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- The principle is approved (D-I10, 2026-12-25): preserve all attendance records, no automatic deletion, adults only, no volunteers. The statement text is pending.
- Proposed text: "Until IOK approves a records and privacy policy that sets retention periods, IOK-HRMS keeps every attendance, kiosk and timesheet record. Nothing is deleted automatically. Data removed by an authorized correction remains in provider backups until those backups expire. Final retention periods will be set by IOK's records policy."
- **Recommendation: approve this text** (or amend it). Monthly exports (D-I15) are a separate batch due before January 31, 2027.
- Blocks: G8.

**7. P4-R3 and F3 (4): privacy sign-off** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: sign off privacy for attendance and kiosk data, including cross-Program aggregate visibility (the P4-D17 condition), and the Phase 3 F3 (4) pre-production re-review.
- Evidence: `attendance-lists.e2e.ts`, `scoped-review.int-spec.ts`, the kiosk privacy tests (MVP-ACCEPTANCE-AND-GATE-PLAN §5.2); the D-5 BUSY-disclosure audit (PR #86).
- Scope at launch: adults only, no minors' data, no volunteers.
- **Recommendation: sign off for the initial scope**, re-reviewed before minors or volunteers are added.
- Blocks: G8.

## Part C. Network and kiosks (P4-R2)

**8. IOK egress IP addresses (D-I8)** — **OPEN**

- Options: (a) supply them now; (b) record them on site on Dec 30 from a tablet on IOK Wi-Fi (checklist 0.5).
- **Recommendation: (b) if not known now.** FLAG mode records and flags unexpected networks; it never refuses a punch. Until the addresses are entered, captures may be flagged. _(Correction, 2026-12-31, Phase 1–4 closure C2: with no addresses entered for a location, the API compares nothing and flags nothing. Captures are flagged only once at least one network is registered for the location and the request's client address is outside all of them; see `KIOSK-SECURITY.md` §3, "no allowlist means no flag".)_
- Blocks: G5.

**9. Kiosk runbook** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: approve KIOSK-SECURITY.md and KIOSK-TABLET-VERIFICATION.md (PR #82) as the kiosk runbook: enrollment, loss, revocation, pepper and device-key handling, and the T1–T12 protocol.
- **Recommendation: approve after PR #82 is merged.**
- Blocks: G4, G5.

## Part D. Performance (P4-R4, initial-release part)

**10. MacBook release runs (an action, not a ruling)** — **OPEN**

- IP-1 to IP-3 three consecutive runs each, one 30-minute IP-4, and the scheduling smoke three times, on the release commit (PR #80 runbook §4.2). IP-1 is rated **marginal** (estimate 10–21 ms against 15 ms).
- **Diagnostic done (2026-12-25; diagnostic only, not acceptance, no gate passed):** on the pinned diagnostic commit (PR #85 + PR #89), IP-1 3/3 runs passed with Person-lock hold p95 6.3, 7.5 and 6.3 ms; IP-2 3/3 runs passed (preview about 4.1–4.2 s, commit to re-derived about 6.3–6.6 s, 0 mismatches). One recorded IP-1 condition anomaly (2 of 12 CPU calibration samples outside ±5% before run 3) was reviewed as non-blocking; no repeat run. Record: PR #80 runbook §4.1a.
- A decision is needed only if a gate misses. Options then: (a) investigate and fix, then rerun on the new release commit; (b) the code-level levers not yet implemented (eligibility check before the lock, folding the token consume into validation, a whole-preview loader); (c) a recorded Owner decision to proceed with a condition. A miss is reported as a miss.
- Blocks: G2, checklist 0.3.

**11. IP-4 drift rule (PR #85 §5 and §8)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Question: the rule is last-window p95 ≤ 1.2 × first-window p95. Two fragilities: warm-up inflates the first window (more lenient); at a few tens of milliseconds, 20% is within laptop noise (stricter). A diagnostic 30-minute run on a loaded shared machine missed day-read drift narrowly (54.4 ms against 51.75 ms).
- Options: (a) keep the rule as approved; (b) exclude a warm-up (for example measure from minute 5); (c) add an absolute floor, limit = max(1.2 × first, first + _x_ ms).
- **Recommendation: (a) keep the rule, and decide now, before the release run.** Changing it after seeing a result would weaken the gate.
- Blocks: G2.

**12. PR #89 (capture and preview performance)** — **MERGED 2026-12-25** (`fd2af17`; sequence #83 `f1b3754` → #85 `83275c7` → #89 `fd2af17`)

- Reduces the capture lock statements from 17 to 14 and preview statements by 27%. Independent review (2026-12-25): no blockers; its one test gap (per-Person overlap authorizations in the shared preview cache) was closed with a test that fails under the mutation (head `c5da558`).
- **Recommendation: merge before the release commit if the review finds no blockers**, because IP-1 is marginal.

## Part E. Merges, spending and deployment

**13. Merge authorizations (each separately, with head, review and CI presented)** — **OPEN**

- Merged: #82 (kiosk tablet reliability), #84 (preview rate limit), #86 (D-5 audit).
- Merged: #83 (TF3, `f1b3754`), #85 (IP specs, `83275c7`), #89 (performance, `fd2af17`), each after the previous merge's post-merge CI passed.
- Merged: #90 (employee ID, `c4f4cc7`), after #89's post-merge CI passed.
- Remaining: #80 (MacBook runbook), #78 (deployment plan and this package), #79 (Railway checklist), each needing separate authorization.

**14. Option D spending controls (D-I5)** — **APPROVED 2026-12-25; AMENDED 2026-12-26 (decision recorded; not a verification; no gate passed)**

- US$15 usage alert and US$25 hard limit on the existing Hobby subscription (checklist §1.2). Not yet authorized.
- **Superseded 2026-12-26:** the US$25 hard-limit requirement. **Amendment (Owner, 2026-12-26):** no Railway hard spending limit, because the hard limit applies to the Owner's entire workspace, including the separate existing SIS project, and the Owner does not want either application automatically interrupted because of combined resource usage. Retained: the existing workspace usage alerts, per-service replica limits, minimal infrastructure, the existing Hobby subscription with no upgrade, and usage monitoring (daily for the first two weeks of production operation, then weekly). The residual financial risk of having no automatic spending cutoff is recorded in checklist §1.2. Not an authorization to provision, deploy, run paid testing, upgrade the subscription, change Railway settings or modify SIS.
- **Recommendation: authorize Option D.**
- Blocks: checklist 0.1 and all provisioning.

**15. RPO and RTO (E10, D-I18)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- **Recommendation: RPO 24 h (daily provider backups) and RTO 4 h for the initial release.** Up to one day of attendance would be re-entered from the parallel paper record after a restore. Point-in-time recovery before full use.
- Blocks: G7 (restore drill timing).

**16. Provisioning and deployment authorization** — **OPEN**

- Railway services as in checklist §1–§2, deployment on Dec 29, reinitialization and production bootstrap on Dec 30.
- Blocks: everything from Dec 29.

**17. Release-window administrator (R-TF3-3)** — **DECIDED 2026-12-25 (single-administrator operating model)**

- Rahil Ashraf is the release administrator and the migration-window administrator (the Railway Postgres superuser via `railway connect`). R-TF3-3's "independently authorized administrator" is amended to the designated administrator. All technical controls are retained; PR #83 is unchanged; D-14 remains mandatory. Residual risks and compensating controls: DECISIONS.md "Single-administrator operating model"; INITIAL-DEPLOYMENT-PLAN §12a.

## Part F. Organization, people and acceptance

**18. People (D-I11, E6)** — **DECIDED 2026-12-25**

- Rahil Ashraf is the sole HRMS Owner; a second Owner and a second schedule publisher are optional and deferred; the system keeps supporting more administrators. Owners only link accounts and edit protected details (E6). Single-Owner recovery: BACKUP-RECOVERY §6a.
- Employee IDs: assigned by anyone authorized to create workforce profiles; corrected by an Owner only (ID-2, ID-3, approved).

**19. Program record names (D-I12)** — **DECIDED 2026-12-25**

- Exactly "IOK Foundation" and "IOK Islamic School".

**20. Formal acceptance of Phases 1 and 2 (D-I9)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- **Recommendation: accept**, based on PHASE-1-ACCEPTANCE.md and the Phase 2 records, with the Owner's UAT of 2026-12-25 (INITIAL-DEPLOYMENT-PLAN §14).

**21. Go-live gate, operational criteria and accuracy bases (D-I1)** — **APPROVED 2026-12-25 (decision recorded; not a verification; no gate passed)**

- Approve INITIAL-DEPLOYMENT-PLAN §7.1 (G1–G10), §7.2 (O1–O7) and §6 as written, with G9 now naming the employee ID.
- **Recommendation: approve as written.**

**22. B2 device session (D-I13)** — **OPEN**

- Tablet checks T1–T11 on the deployment on Dec 29, T1, T6 and T12 again on Dec 30 (checklist §3 and §6). Needs the PR #82 merge (item 13) and the Owner's availability with both tablets.

## Part G. Not blocking December 31 (recorded so nothing is lost)

- D-I2 leftovers: expansion conditions (§5.4) and the optional 15-identity warning (recommendation: a monthly runbook check, no code).
- D-I3 safe deletion (Option A, after go-live); D-I4 linking UI scope (after go-live).
- D-I15 monthly export format and batch (due before January 31, 2027; §13.2 manual workflow in the meantime).
- P4-R4 full-scale part: deferred, non-blocking, still Open.
- PRESENCE mode: excluded from December 31 (Owner decision 2026-12-25).
- UAT backlog BL1–BL8 (INITIAL-DEPLOYMENT-PLAN §14).
- E-items already settled by later decisions: E1 (by D-I18), E2 (proportionate acceptance), E3 (PR #50 untouched, D-I14), E4 (D-I5), E5 (adults only), E7 (paper in parallel), E9 (attendance number as employee ID, ID-1 approved 2026-12-25).
