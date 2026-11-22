# Phase 4 — Proposed Implementation Roadmap

**Status: roadmap APPROVED by the Owner (2026-11-18; formally 2026-11-19). Batch 4.1 (2026-11-19, merged in rahilashraf/iok-hrms#40), Batch 4.1A (2026-11-20, merged in rahilashraf/iok-hrms#41), Batch 4.1B (merged in rahilashraf/iok-hrms#42) Batch 4.2 (merged in rahilashraf/iok-hrms#43) and **Batch 4.3A** (2026-11-22; Attendance Capture Core, implemented on `feature/phase-4-batch-4.3a-attendance-capture`, Draft PR, awaiting review and separate merge approval) are authorized; no other batch is authorized. Batch 4.3 is split into 4.3A and 4.3B (4.3-Q1); **Batch 4.3B is not authorized and has not started.** Batches 4.3 and 4.5 may be split into smaller dependency-ordered batches, subject to Owner review.

**The gate pattern** (as in Phase 3) applies to every batch:

1. the Owner authorizes the batch separately;
2. backend first, then the appropriate frontend integration;
3. one feature branch and one Draft PR;
4. the 15-check local verification, the perf smoke and (from 4.5) the attendance perf stage;
5. an independent security review, plus a UX review for UI batches;
6. separate merge approval.

No batch starts before the previous one is merged, unless the Owner authorizes parallel work where the dependencies allow it.

## 0. Decisions

**All decisions are recorded** (OPEN-DECISIONS §0, 2026-11-18). The architecture-blocking ones were:

- P4-D1: a program level in the precedence;
- P4-D3: kiosk identification;
- P4-D6: the device credential;
- P4-D7: on-site enforcement;
- P4-D8: offline submission;
- P4-D17: the approval unit;
- P4-D20: schedule changes after attendance evidence (acknowledge and reconcile);
- P4-D29: the source of session-wide rules (added by the architecture review).

**No Phase 3 restriction must be completed before Phase 4 development** (§3). Development uses synthetic data and disposable databases only.

## 1. Batches

| Batch                                                                                                        | Scope                                                                                                                                                                                                                                                                                                                                                            | Depends on                        | Key acceptance                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **4.1 Attendance domain and policy foundation** (merged, rahilashraf/iok-hrms#40; BATCH-4.1-NOTES)           | Activate permissions; add the new permissions (P4-D2, P4-D18); policy tables, revisions and bindings with exclusion constraints; resolution service; contracts (`attendance.ts`); DEVICE audit actor; invariant view skeleton; ORGANIZATION default onboarding (values chosen by IOK)                                                                            | Decisions D1, D2, D29, D31        | AT32, AT33 (resolution only), AT40 (partial), Phase 3 regression                                                                                   |
| **4.1A Historical assignment context and authorization integrity** (implemented; Draft PR, BATCH-4.1A-NOTES) | Effective-instant assignment context history (Owner decisions H1–H3, OPEN-DECISIONS §0b); conservative legacy reconstruction; position-change revision guard; per-date policy resolution; historical PROGRAM scope (S4); internal instant contract `contextAt`                                                                                                   | H1, H2, H3                        | Batch 4.1 R1 and S4 closed; Phase 2 and 3 regression                                                                                               |
| **4.2 Registered kiosks and PIN authentication**                                                             | Devices (enrol, rotate, suspend, revoke), signature verification, nonces, network allowlist, health; attendance numbers, PIN hashing (pepper), issuance and reset, database-backed lockout and throttles; interaction tokens; generic errors; administrative API                                                                                                 | 4.1; D3–D7, D10, D24, P4-O1       | AT1–AT7, AT3b, AT46–AT49, AT51, AT81                                                                                                               |
| **4.3 Raw events, timed sessions and breaks**                                                                | Append-only events; device-scoped idempotency; session and break state machine; Person lock; stale-session handling; manual events (admin API); missing clock-out detection job (P4-D22); exception model and dedupe; `attendance_days`; the recompute queue; Phase 2 assignment mutations take the Person lock (D30, with lock analysis and Phase 2 regression) | 4.2; D8, D12, D14, D22, D24, D30  | AT8–AT13, AT15, AT17, AT19, AT50, AT84 (API), AT12/12b, AT54, AT57, AT72, AT73, AT76 (queue only), AT83                                            |
| **4.4 Presence confirmations**                                                                               | Eligible presence choices from published PRESENCE segments; windows; duplicates; flags; unscheduled presence; substitute and JOINT handling; not-confirmed detection                                                                                                                                                                                             | 4.3; D11, D25                     | AT22–AT26b, AT25b, AT52, AT71                                                                                                                      |
| **4.5 Expected work and shared allocations**                                                                 | Derivation (allocations, unique and attributed durations, SA24 scheduled totals); overlap authorization classification (as-of the overlapping instant); segment fingerprints; unscheduled intervals; derivation hash; recomputation on publication; publication warning (P4-D20 B); impact preview count                                                         | 4.3, 4.4; D13, D15, D20, D27, D33 | AT14, AT16, AT18, AT59, AT85, AT20–AT21b, AT27–AT31, AT60, AT61, AT74, AT75, AT76, AT79, AT80 (reason: AT16 and AT18 need allocations, review F13) |
| **4.6 Exceptions, corrections and approvals**                                                                | Exception lifecycle actions (the model is in 4.3); corrections and voids; correction requests; approvals bound to the hash; invalidation; reopen; recalculation (preview and commit); separation-of-duties rules                                                                                                                                                 | 4.5; D16–D19, D28, D32            | AT33b, AT34–AT39, AT53, AT55, AT56, AT58, AT77, AT78, AT42 (API), AT86, AT87                                                                       |
| **4.7 Kiosk frontend**                                                                                       | Kiosk app: enrollment screen, PIN pad, identity confirmation, actions, presence list, all states, offline banner, idle reset, WebCrypto signing, wireframe layouts                                                                                                                                                                                               | 4.2–4.4 (API); D9, D10            | AT41, AT62, AT3 (B), AT84 (B)                                                                                                                      |
| **4.8 Administration and employee frontend**                                                                 | Dashboard, daily view and timeline, timesheets, exceptions, approvals, policies, kiosks, PINs, My Attendance, correction requests, profile section                                                                                                                                                                                                               | 4.5, 4.6; D23                     | AT43, AT63, AT64, AT34/35 (B), AT82, AT42 (B)                                                                                                      |
| **4.9 Integration and final acceptance**                                                                     | Full matrix; stress and invariant view; mutation checks; attendance S31-scale perf; backup and restore; cross-module browser lifecycle; Phase 5 and 6 contracts; final security, privacy and UX reviews                                                                                                                                                          | All                               | AT1–AT87                                                                                                                                           |

**Sequencing notes:**

- **4.1B** (authorized 2026-11-21; implemented, Draft PR; BATCH-4.1B-NOTES): Next.js 16.4.6 (the seven advisories fixed, D-10) and a scoped `effect` override for `@prisma/config`. The `effect` 3.20.0 bundled in the Prisma CLI remains a tooling-only residual until a stable Prisma release fixes it; it is accepted temporarily for private development only and stays open (OPEN-DECISIONS §0c). The `minimatch` advisory is fixed in installed packages (ESLint 10.15.0, `typescript-eslint` 8.73.0, 4.1B-Q1). A pre-11 `minimatch` bundled inside Next.js's build-time file tracer remains, waiting on an upstream fix.

- **4.7 can be authorized in parallel with 4.5 and 4.6** once 4.4 is merged. It needs only the kiosk API, so an early pilot on test tablets with synthetic data becomes possible. A pilot on real premises would be a deployment, which is not approved.
- **Batch sizes:** 4.3 and 4.5 are the largest. If either exceeds one reviewable PR, it splits into an a/b pair, as Phase 3 did with 3.1A/B and 3.4A/B.

## 2. Gates per batch

- **4.1:** policy precedence approved (D1); permission set approved (D2, D18, D21).
- **4.2:** kiosk security decisions approved (D3–D7, D10); a threat-model review of the implemented controls.
- **4.3:** a race suite (barriers) green; the invariant view empty after stress; the D30 lock-order analysis recorded, its barrier tests green, and the Phase 2 regression suites green with the added Person lock.
  - **Split (4.3-Q1).** **4.3A — Attendance Capture Core** (authorized 2026-11-22): `POST /kiosk/actions` for clock and break actions, append-only events, sessions and breaks with the stale-session flow, device-scoped signed idempotency, the exception model (MISSING_CLOCK_IN, MISSING_CLOCK_OUT, BREAK_END_MISSING, LONG_SESSION, NETWORK_UNEXPECTED), durable recompute requests (written only), the D30 verification and barrier tests. **4.3B** (not authorized): manual entry and the administrative event API, the missing clock-out detection job, job leadership and durable claiming, the attendance-day physical layer, the recompute queue consumer, short-lived data cleanup. D30 finding: the Phase 2 Person lock already exists; no Phase 2 change was needed (CONCURRENCY §3).
- **4.5:** the derivation reproducibility test (hash) and AT21 green; Phase 3 publish and S31 unchanged.
- **4.6:** separation-of-duties tests green.
- **4.7 and 4.8:** UX review and accessibility; the doubled browser pass.
- **4.9:** Owner acceptance of the full matrix.

## 3. Phase 3 restrictions: required timing

The deadlines below are the approved Phase 3 deadlines, unchanged. The table only shows how each applies to Phase 4.

| Restriction                                                  | Approved deadline | Before Phase 4 development?                                            | Before attendance production?                                                                              | Before safeguarding activation? |
| ------------------------------------------------------------ | ----------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------- |
| F8 database role separation and privilege verification       | Before production | No                                                                     | **Yes**, and extended to attendance tables (the application role cannot bypass append-only triggers)       | —                               |
| F3 privacy sign-off                                          | Before production | No                                                                     | **Yes**, extended to attendance and kiosk data (P4-R3)                                                     | —                               |
| D-5 BUSY disclosure audit                                    | Before production | No                                                                     | **Yes**                                                                                                    | —                               |
| D-7 overlaps query optimization                              | Before production | No                                                                     | **Yes** (the attendance derivation reads overlaps per Person, not organization-wide, so it is not blocked) | —                               |
| D-8 unclassified-requirement explanation                     | Before activation | No                                                                     | —                                                                                                          | **Yes**                         |
| D-10 patched Next.js (**done in Batch 4.1B**, `next` 16.4.6) | Before production | No; recommended before 4.7 if the kiosk app will be piloted on devices | **Yes**: the kiosk is a public-facing app                                                                  | —                               |
| D-G13 safeguarding screens                                   | Before activation | No                                                                     | —                                                                                                          | **Yes**                         |
| P38C-L2 preview rate limiting                                | Before production | No                                                                     | **Yes** (the attendance recalculation preview follows the same rule)                                       | —                               |
| D-4 issue-date cleanup                                       | Before activation | No                                                                     | —                                                                                                          | **Yes**                         |
| Accepted residuals (P38D-*, P38C-T3, UX)                     | As recorded       | No                                                                     | No                                                                                                         | No                              |
| Operational restrictions (runbooks, Railway, secrets)        | Before production | No                                                                     | **Yes**, plus kiosk secrets: the PIN pepper and the device-key policy                                      | —                               |

**Phase 4 production prerequisites** (new, from the Owner decisions; they do not block development):

| ID    | Prerequisite                                                                                                                                                                        | Source       | Before attendance production? |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------- |
| P4-R1 | A documented IOK records and privacy policy for attendance-evidence retention, approved by the Owner. Until then no retention period is final and nothing is deleted automatically. | P4-D24       | **Yes**                       |
| P4-R2 | IOK egress IP ranges recorded for the flag-mode allowlist, and the kiosk runbook (enrollment, loss, revocation, pepper and device-key handling)                                     | P4-D7, P4-D6 | **Yes**                       |
| P4-R3 | The F3 privacy sign-off scope extended to attendance and kiosk data, including cross-program aggregate visibility (P4-D17 condition)                                                | P4-D17, F3   | **Yes**                       |

**Refuse mode** for the network allowlist (P4-D7 option c) is not part of any batch; it needs separate Owner authorization.
