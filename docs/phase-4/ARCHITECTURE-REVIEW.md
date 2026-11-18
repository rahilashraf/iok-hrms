# Phase 4 — Independent Architecture Review

**Status: completed on 2026-11-18, before Owner review. Read-only.**

## Scope and method

- **Reviewer:** an independent agent with no authorship of the package. It read the 13 planning documents, HRMS-SPEC, DECISIONS, IMPLEMENTATION-PLAN, the accepted Phase 3 documents and the relevant Phase 2 and 3 code. It wrote nothing.
- **Code consulted:**
  - `expected-work.ts` and `expected-work.service.ts`;
  - `overlap-detection.ts`;
  - the publication lock order;
  - `IdempotencyService`, `AuditService` and the permission catalogue.
- **Questions asked:**
  - Are the invariants enforceable as written?
  - Are the lock orders consistent?
  - Is derived state reproducible?
  - Do the multi-program privacy rules hold?
  - Is the Phase 3 contract used correctly?
  - Are there internal contradictions?
  - Does any document settle a business policy without Owner approval?
- **Rule applied to the findings (brief §30):** internal contradictions and technical defects are corrected in the documents. Where a finding needs a business choice, a decision is added (P4-D29 to P4-D33) and nothing is settled.

## Findings and dispositions

| #   | Severity | Finding                                                                                                                                                                                                                                              | Disposition                                                                                                                                                                                                                            |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | High     | The AI3 exclusion constraint cannot read the policy's maximum length for an open session. "Start a new session" would overlap the stale session.                                                                                                     | **Corrected.** Added `horizon_at`. The exclusion uses `coalesce(end_at, horizon_at)`; "start new" sets the horizon to the new clock-in instant. ARCHITECTURE §4.1/§4.3, DATA-MODEL §5, AT72.                                           |
| F2  | High     | Session-wide settings (maximum length, breaks, paid or unpaid) are undefined when a session spans assignments with different policies.                                                                                                               | **Corrected and decision added.** Breaks are classified per allocation, and the Person-level deduction rule is explicit (ARCHITECTURE §5). The source of session rules is **P4-D29** (blocks architecture). AT79.                      |
| F3  | High     | Overlap classification would use the authorization's live status, not its state at the overlapping instant.                                                                                                                                          | **Corrected.** Classification is as-of the instant (approved and not yet revoked). A revocation is a recompute trigger, shown in a preview. ARCHITECTURE §7.2, AI20, AT74.                                                             |
| F4  | High     | `occurrenceRevision` does not change when coverage or release requests change a segment. The claim "exact expectation always readable" was wrong.                                                                                                    | **Corrected.** Allocations store the segment interval, role and coverage and request revisions, with a fingerprint. The internal segment is extended additively; the HTTP contract is unchanged. PHASE-3-INTEGRATION §3, AT75.         |
| F5  | High     | Recomputation after publication had no durable trigger: a process stop after commit would lose it, and AI16 could not hold.                                                                                                                          | **Corrected.** Added the `attendance_recompute_requests` queue, written in the same transaction as the input change and drained by the job. Approval is refused while one is pending. AI16 is restated as eventual consistency. AT76.  |
| F6  | High     | A Person-level hash and Person-level corrections leak across programs, and allow a single-program manager to change another program's attribution.                                                                                                   | **Corrected; part of P4-D17.** The hash is per assignment-day, including the Person-level inputs. Person-level corrections need coverage of every affected assignment, or ORG. Session times are clipped to covered allocations. AT77. |
| F7  | High     | In network flag mode, an off-network capture was only a device event, so it could be approved unseen.                                                                                                                                                | **Corrected.** A `NETWORK_UNEXPECTED` attendance exception with BLOCKS_APPROVAL is raised on the event. The trade-off is added to P4-D7.                                                                                               |
| F8  | Medium   | There was no canonical replay order or correction-chain rule, and "start new" and the job's UNRESOLVED transition had no evidence event.                                                                                                             | **Corrected.** Replay order is `(occurred_at, received_at, id)`, and correction chains never branch. Added `SESSION_ABANDONED` and `SESSION_UNRESOLVED`. ARCHITECTURE §3.2a, AT73.                                                     |
| F9  | Medium   | The hash covered only inputs, so a change of algorithm could not be detected.                                                                                                                                                                        | **Corrected.** The hash covers `derivation_version`, the inputs and the canonical outputs.                                                                                                                                             |
| F10 | Medium   | A dedupe key unique only among OPEN exceptions re-raises dismissed exceptions on every re-derivation.                                                                                                                                                | **Corrected.** The dedupe key is the cause plus an input fingerprint, unique across OPEN, RESOLVED and DISMISSED. AI9, AT78.                                                                                                           |
| F11 | Medium   | ORGANIZATION bindings had a null target (the exclusion constraint fails on nulls), bindings were mutable, and `effective_from ≥ today` allowed same-day changes after evidence.                                                                      | **Corrected.** The organization id is the sentinel target. Binding changes are append-only with a contiguity trigger, and `effective_from > today`. AI13.                                                                              |
| F12 | Medium   | Under whole-policy resolution, a POSITION binding hides all PROGRAM defaults. The text also said a binding uses the "current revision", which contradicted the "revision effective on the date" in §5.                                               | **Corrected wording; consequence added to P4-D1** for the Owner to weigh.                                                                                                                                                              |
| F13 | Medium   | 4.3 raises exceptions, but the exception model and `attendance_days` were in 4.5 and 4.6. AT16 and AT18 need allocations. The Phase 2 Person-lock change was buried in a batch.                                                                      | **Corrected.** The model moved to 4.3; AT16 and AT18 moved to 4.5. The Phase 2 lock change is a separate decision, **P4-D30**, with its lock analysis (CONCURRENCY §3).                                                                |
| F14 | Medium   | The token rule was ambiguous. A ±60 s timestamp conflicted with the 5-minute skew threshold. Enrollment limits were per device record only, but the request does not identify it. Replay order was undefined.                                        | **Corrected.** The token allows ≤ 3 actions within 60 s. Signing uses single-use nonces only. Enrollment is also limited per IP and globally. The replay lookup runs before token validation.                                          |
| F15 | Medium   | A per-Person global lockout let a stranger lock anyone out. A single-program manager could issue an all-program PIN. Self-service step-up was unspecified.                                                                                           | **Corrected.** Locks are per (device, Person) first, then global. Issuance needs coverage of every assignment, or ORG. Self-service requires the password plus a TOTP code in the request.                                             |
| F16 | Medium   | The supervisor relationship for approval differed between PERMISSIONS ("current") and P4-D17 ("on the duty date"). The manage and approve meanings differed from the reserved descriptions.                                                          | **Aligned** to the duty-date recommendation in both documents. The semantic change is **P4-D31**.                                                                                                                                      |
| F17 | Medium   | The approved TIMED, PRESENCE and fulfilment state machines were not mapped to the proposed records.                                                                                                                                                  | **Corrected.** A mapping table was added (ARCHITECTURE §4.2).                                                                                                                                                                          |
| F18 | Medium   | Phase 6 would sum per-assignment unique minutes. Partial approval was undefined, and the volunteer approval path could be duplicated.                                                                                                                | **Corrected and decision added.** Added a separate `AttendancePersonDay` with `fullyApproved`. The volunteer single approval path is **P4-D32**.                                                                                       |
| F19 | Low      | It was not stated that attendance never takes program or timetable locks. Capture during publication was not measured.                                                                                                                               | **Corrected.** Stated in CONCURRENCY §3; the wait is measured by AT80 and a performance row.                                                                                                                                           |
| F20 | Low      | The worked example used Hifdh 10:00–12:00, not the HRMS-SPEC case-1 figures. There was no AT for ambiguous Salah. The AMBIGUOUS_ALLOCATION rule was undefined. SA24's PRESENCE counting was unstated. The overnight recompute closure was undefined. | **Corrected.** The example and AT21 now use 11:00–13:00, and AT71 was added. The ambiguity rule and the overnight closure are defined. PRESENCE in SA24 is **P4-D33**.                                                                 |
| F21 | Low      | "Resolves N4" overstated a proposal. An open session could not be closed after eligibility lapsed. The plain hash of a 4–6 digit attendance number is reversible.                                                                                    | **Corrected.** N4 is marked as a proposal. Clock-out of an open session stays allowed. Attempt logs use an HMAC keyed with the pepper.                                                                                                 |

**Totals:** 7 High, 11 Medium and 3 Low; all were addressed in the documents. 5 decisions were added (P4-D29 to P4-D33). One of them, P4-D29, blocks architecture approval.

## Residual concerns (not defects)

- **Kiosk capture versus publication:** a capture can wait on a Person row locked by a long publication. Expected to be small at S31 volume; measured by AT80 before production.
- **The derivation's size:** 4.3 and 4.5 remain the largest batches. The roadmap allows a/b splits.
- **No combination of kiosk controls proves physical presence:** this is stated, not solved (KIOSK-SECURITY §3).

## Confirmed sound

- The append-only evidence, derived state and review separation.
- Server-trusted time.
- One open session per Person, enforced by the database.
- Interval-union arithmetic for unique time.
- Presence independent of timed sessions.
- UNCOVERED segments never allocated.
- Published-only reads.
- Persons `FOR UPDATE` as the shared serialization point with Phase 3.
- The additive P4-D20 (B) warning.
- The kiosk interaction token, which is not a web session.
- The Phase 3 restriction timing.
