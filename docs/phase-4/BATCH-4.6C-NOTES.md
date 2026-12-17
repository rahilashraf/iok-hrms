# Phase 4.6C PR-1 — Allocation decisions (API only)

**Status:** merged to `main` (PR #62, squash commit `bbd05e5`) with separate Owner authorization. **No deployment is authorized.** Phase 4.8 and any frontend are **not** started. Owner decisions OD-4.6C-1 to 4 (merge review): §9.

**Authority:** the Owner's 4.6C PR-1 authorization and decisions C1–C5 (OPEN-DECISIONS §0ac). **Contract:** API-CONTRACTS §5b. **Acceptance:** AT85 (TEST-AND-ACCEPTANCE-PLAN). **Deployment:** DEPLOYMENT §4, "Allocation decisions".

## 1. Scope

**In PR-1 (API only):**

1. **Migrations** (forward-only, additive): `20261216120000_attendance_allocation_decision_enums` (enum values `DECIDED`, `ALLOCATION_DECISION`) and `20261216130000_attendance_allocation_decisions` (the append-only table, its guards, the `DECIDED` allocation role and the replaced allocation guard, the deferred overlap check, the replaced `attendance_approval_authored`). Function inventory 145 → 148.
2. **Routes:** `POST /attendance/allocation-decisions` and `GET /attendance/people/:id/allocation-decisions`.
3. **Service:** `apps/api/src/attendance-review/allocation-decisions.service.ts`.
4. **Derivation:** decisions are inputs of `deriveWindow` (`derivation-inputs.ts`, `derive.ts`, `derivation.ts`); `DECIDED` allocations; decisions in the Person-day and assignment-day hashes.
5. **Contracts:** `packages/contracts/src/attendance-allocation-decisions.ts`; the allocation role `DECIDED`; error codes `ALLOCATION_NOT_APPLICABLE` and `ATTENDANCE_RECOMPUTE_PENDING` (both `409`).

**Not in PR-1:** any frontend (4.8); volunteer attendance (Phase 5, C3); re-attributing scheduled time (C5); `WRONG_ASSIGNMENT` correction-request acceptance and exception resolve with `allocateToAssignmentId` (both still refused, C5); program-scoped decisions (§2).

## 2. Rules

| Rule                                                                      | Where enforced                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1: never for one's own attendance (current, former or unverifiable link) | API (`403 SELF_ENTRY`; a current link before visibility, a history or unverified link only after it); DB (`SELF_ALLOCATION`, `attendance_account_ever_linked`)                                                                 |
| C1: the recorder is an author of the Person-days the decision touches     | DB: `attendance_approval_authored` (owner date through the local date of the decision's last instant); approvals then need the ORGANIZATION override with a reason                                                             |
| C2: owner dates up to 62 days back, the boundary included; never future   | API (`409 CORRECTION_OUT_OF_RANGE`, organization today); DB: against `attendance_local_date(decided_at)` (`decided_at` is the API's clock)                                                                                     |
| C3: never a volunteer assignment; refusals reveal nothing                 | API: the dry run (one generic `409 ALLOCATION_NOT_APPLICABLE` for every target refusal); DB: non-volunteer, ACTIVE, the Person's own, in effect on the interval's dates; derivation: ineligible targets never receive time     |
| C4: break time follows the target's resolved policy; none → UNCLASSIFIED  | Derivation (allocation rows and Person-level break totals)                                                                                                                                                                     |
| C5: only unscheduled or ambiguous time; never scheduled time              | API: the dry run requires the whole item to come out `DECIDED`; derivation: decisions only ever apply to time no TIMED duty allocates; DB: a `DECIDED` row may overlap no other allocation of the Person (deferred, at commit) |
| Eligible throughout the interval                                          | Derivation (fail closed: otherwise none of the decision applies and the time is flagged under a new key); API dry run                                                                                                          |
| Never two current decisions over one instant                              | DB guard (`ALLOCATION_DECISION_OVERLAP`, under the Person lock); derivation fails closed if two ever cover an instant                                                                                                          |
| Append-only; linear supersession                                          | DB: no UPDATE, DELETE or TRUNCATE; `UNIQUE (supersedes_decision_id)`; only the current head, same Person and exact interval                                                                                                    |
| Every change recomputed                                                   | API: a recompute request in the same transaction; DB: a pending request for the owner date is required                                                                                                                         |
| Bound to a settled Person-day                                             | API: `derivationVersion` and `derivationHash` (`409 ATTENDANCE_CHANGED`); pending recomputation refused (`409 ATTENDANCE_RECOMPUTE_PENDING`)                                                                                   |
| ORGANIZATION scope, MFA, age protection                                   | **API-only** (B13-5 residual)                                                                                                                                                                                                  |

**Why ORGANIZATION only:** the Person-day hash a decision binds to, and the unscheduled and ambiguous time it decides, are FULL-only (Q10, OD-4). A PROGRAM-scoped reader always gets the clipped day view, so it never sees what it would decide, and a decision about cross-program time would itself disclose it. Program-scoped callers get `403 FORBIDDEN` (audited).

## 3. Data model

`attendance_allocation_decisions`: `id`, `person_id`, `session_id` (provenance: the session the decision was recorded against), `owner_date`, `start_at`, `end_at` (timestamptz(3)), `assignment_id` (null: revocation, only when superseding), `reason` (5–500), `decided_by_id`, `decided_at`, `supersedes_decision_id` (UNIQUE), `correlation_id` (the request), `created_xid`. A decision is **current** when nothing supersedes it; a current decision with an assignment is **allocating**.

`attendance_allocations` gains `allocation_decision_id` and the role `DECIDED`: an assignment, program and policy revision, the decision, no occurrence, coverage or segment, overlap `NONE`, no authorizations.

## 4. Derivation

- **Inputs:** the current allocating decisions of the Person overlapping the window's owner-date sessions (loaded under the Person lock the derivation already holds, so no watermark is needed).
- **Application:** for each unscheduled interval (a session minus every TIMED allocation), the pieces between decision bounds, local-date changes and the target's context changes are `DECIDED` to the one decision covering them, if that decision is **applicable**: its target can receive timed time at every instant of the whole decision interval (not a volunteer; `resolveFromFacts` gives a TIMED revision; ACTIVE and in effect; known program context). Otherwise the piece stays UNSCHEDULED or AMBIGUOUS, with `decisionInapplicable: true` and a new dedupe key (an earlier dismissal of the plain exception does not hide it). Two decisions covering one instant (prevented by the database) also fail closed.
- **Session independence (B-17):** a decision applies to whatever unscheduled time it overlaps, whatever session holds it. A corrected or replaced session keeps a still-applicable decision; a voided session has no time, so it leaves no attributed time; the decision itself stays current and auditable, and can be revoked (a revocation keeps its predecessor's session).
- **Dates:** `DECIDED` rows are split at local midnight; each piece counts for its own local date (OD-6).
- **Breaks (C4):** in `DECIDED` pieces, break time is paid, unpaid or unclassified by the target revision's `breaks.classification`; the Person-level break totals use the same rule.
- **Hash:** with no current decision touching the day's sessions, the Person-day input stays the Q3 empty input (`{schema: 1, items: []}`), so **every day without decisions keeps its hash byte for byte** (pinned against values computed from `main`). Otherwise the input lists each overlapping decision (id, assignment, session, owner date, interval, applicable). `DECIDED` allocations carry their decision id in the canonical allocation, and the assignment-day input lists the decision ids it received. Fresh and stored allocations produce the same assignment-day aggregate.

## 5. Recording

One READ COMMITTED transaction under the shared access lock (`AccessMutations`, MFA): ORGANIZATION `attendance.manage` → idempotency (`Idempotency-Key` required; a replay re-checks visibility and self links) → current self link (`403`) → the Person locked `FOR NO KEY UPDATE`, visibility and age protection (`404`) → history or unverified link (`403`) → C2 → the Person-day version and hash → no pending recompute → supersession heads (same owner date and interval; a superseded head is `409 CONFLICT`) → the closed session holding each allocating item → **dry run** (`loadWindow` and `deriveWindow` with the proposed decisions; every allocating item's whole interval must come out `DECIDED` to that item, else `ALLOCATION_NOT_APPLICABLE`) → a recompute request (`ALLOCATION_DECISION`) → the decisions (`decided_at` = the API clock) → audit `attendance.allocation_decision.recorded` per decision (and `attendance.allocation_decision.protected_viewed`, minimal, for a protected Person). Database refusals that only a race or bypass can reach are mapped (retryable `409 CONFLICT`, `SELF_ENTRY`, `CORRECTION_OUT_OF_RANGE`, `ALLOCATION_NOT_APPLICABLE`).

Approvals: the consumer re-derives the day; changed assignment-day hashes return APPROVED and REJECTED decisions to PENDING (AI16); a revocation that re-opens a blocking exception invalidates with `BLOCKING_EXCEPTION`.

## 6. Tests

- **Integration** `apps/api/test/attendance-allocation-decisions.int-spec.ts` (29 tests; real API, publication and consumer; scratch database; synthetic data): AT85 end to end; a PROGRAM reader's clipped day shows only its own program's `DECIDED` time and never `ambiguous`; C4; C3/C5 refusals with one detail text and nothing written; untouched Persons' hashes byte-identical; stale hash and version; idempotency; future date; history range; ORGANIZATION scope; protected Persons and their audit; C1 current, former and unverifiable links; MFA; C1 authorship with and without the override (including the day before a decision's earliest date) and invalidation by a revocation; void regression; concurrency in both orders (two decisions, decision and correction, decision and approval, direct SQL); database guards (every insert rule, supersession, append-only, `DECIDED` rows); the C2 boundary (62 accepted, 63 refused).
- **Unit** `derive.spec.ts`: pinned golden hashes from `main`; AT85 pure derivation; C4 paid, unpaid and unclassified; no overlap with scheduled time; partial overlap; volunteer, ended and NONE targets inapplicable with a new key; eligibility across midnight; overnight split; replacement session; overlapping decisions fail closed; stored and fresh assignment-day hashes equal.
- **Inventories:** route protection, the Phase 2 table allowlist, the function inventory (148) and its check.
- **Adapted existing specs:** `attendance-triggers-migration` pins the recompute-reason enum and now lists `ALLOCATION_DECISION`; `attendance-derivation-migration` keeps every 4.5A assertion against the schema exactly through 4.5A but deploys the remaining migrations before running today's consumer, which reads the 4.6C table (as a real deployment would).

Results and the performance comparison: §8 and the PR description.

## 7. Residual risks and open items

- **R1 (B13-5):** a direct SQL writer with table privileges can choose `decided_at` (the C2 window) and bypass ORGANIZATION scope, MFA and age protection; the guard checks the assignment's status and dates but not that the time is unscheduled or that the target is TIMED throughout (the derivation re-checks both and fails closed, so such a decision attributes nothing). Closed only by the production database-role separation (TF3, D-10).
- **R2 (decided, OD-4.6C-4):** program-scoped reviewers cannot decide or read allocation decisions (ORGANIZATION only); the Owner kept this restriction.
- **R3:** a decision whose target later becomes ineligible anywhere in its interval stops applying entirely (fail closed); its time is flagged again under a new key and needs a new decision or a revocation.
- **R4:** a decision is keyed to its exact interval. If a correction shrinks the session so that the decision now reaches outside it, the decision still applies to the part that remains unscheduled; a superseding decision must name the original interval.
- **R5 (decided, OD-4.6C-1):** the C2 window applies to every new decision row, including a supersession or revocation, so a decision whose owner date is more than 62 days in the past can no longer be revoked or replaced through the API. The Owner kept this limit; no override.
- **R6 (decided, OD-4.6C-2):** the history endpoint is a read; it applies ORGANIZATION `attendance.read`, MFA, age protection and the protected-read audit but no self-link check (a reader linked to the Person sees decisions about their own time), consistent with the existing attendance reads. The Owner allowed authorized self-reads; self-decisions and self-approval stay prohibited.
- **R7 (decided, OD-4.6C-3):** when a later schedule publication covers part of a decided interval, the decision keeps applying to the part that is still unscheduled (scheduled attribution always wins) and no exception signals the partial application. The day's hash changes and approval is invalidated as for any recompute.
- **R8 (B13-5):** the allocation guard's DECIDED branch checks the decision link, the interval and the Person but not the target's program against the context history; the derivation is the only writer of allocation rows and already enforces it. Defence in depth only.
- **R9:** the session-covered check used by correction and void counts DECIDED rows as attributed time, consistent with attributed-piece semantics (a voided session's DECIDED rows disappear with its recompute).
- **Unchanged:** TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.

## 8. Verification results

Local, synthetic data only, disposable databases (never the shared ones); no GitHub Actions run was triggered manually.

| Check                                                                               | Result                                                                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API unit (`vitest.config.ts`)                                                       | 653 / 653 pass (35 derivation tests, golden hashes from `main`)                                                                                                    |
| Contracts unit                                                                      | 189 / 189 pass                                                                                                                                                     |
| Allocation-decision integration spec                                                | 29 / 29 pass                                                                                                                                                       |
| Full API integration (`pnpm run test:integration`, fresh database, final migration) | 133 files, 1934 / 1934 pass                                                                                                                                        |
| Browser regression (Playwright `e2e` project, own disposable PostgreSQL)            | 171 / 171 pass                                                                                                                                                     |
| Web unit                                                                            | 185 / 185 pass                                                                                                                                                     |
| Migration drift (`prisma migrate diff --exit-code`)                                 | no difference                                                                                                                                                      |
| Function inventory / `search_path` check                                            | 148 functions, all pinned                                                                                                                                          |
| ESLint (API, contracts) / Prettier (repository)                                     | clean                                                                                                                                                              |
| Web type check                                                                      | clean (the web does not render allocation roles)                                                                                                                   |
| Dependency audit (`pnpm audit`)                                                     | 1 critical (vite, dev only) and 1 low (minimatch via eslint), identical on `main`; this PR changes no dependency (vite later patched to 8.3.7 in a maintenance PR) |

Two existing specs needed adapting to the new enum value and table; see §6.

### Paired derivation performance (main `174804c` vs this branch)

`attendance-derivation-performance.perf-spec.ts`, alternating main and branch on the same server and container, three pairs; thresholds unchanged.

| Run      | per Person-day p50 / p95 / max (ms) | full derivation (Person-days/s) | backlog recovery (Person-days/s) |
| -------- | ----------------------------------- | ------------------------------- | -------------------------------- |
| main 1   | 26.4 / 33.0 / 45.6                  | 37                              | 35                               |
| branch 1 | 26.7 / 34.6 / 46.4                  | 37                              | 33                               |
| branch 2 | 25.1 / 29.8 / 51.2                  | 39                              | 38                               |
| main 2   | 37.3 / 51.4 / 66.0                  | 26                              | 28                               |
| main 3   | 24.6 / 30.4 / 54.5                  | 40                              | 42                               |
| branch 3 | 27.5 / 35.4 / 47.8                  | 36                              | 37                               |

No measurable difference. Both `main` and the branch stay below the ≥ 50 Person-days/s assertion in this container, as before this batch; the derivation performance gate **stays open** and no threshold was changed.

A temporary diagnostic (not committed) re-derived the same 200 Person-days before and after inserting 200 applying decisions (200 `DECIDED` rows): without decisions 25–30 ms p50, 33–40 Person-days/s; with decisions 25–27 ms p50, 36–39 Person-days/s. Decisions add no measurable cost.

### Independent security review

| Finding                                                                                                  | Severity | Disposition                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| M1: the PROGRAM-clipped day view could show `ambiguous` on an allocation derived from cross-program time | Medium   | Fixed: clipped views never expose `ambiguous`; tested                                                           |
| M2: C1 authorship missed the day before a decision when a replacement moved the session across midnight  | Medium   | Fixed: the window includes the day before the earliest date, plus a clause on the `DECIDED` rows' dates; tested |
| L1: a superseded decision's interval could be re-decided by an overlapping item                          | Low      | Not reachable: items may not overlap, and any item overlapping a superseded decision overlaps its current head  |
| L2: the allocation guard's `DECIDED` branch does not check program against the context history           | Low      | Documented (R8); the derivation enforces it                                                                     |
| L3: the history read took the Person row lock                                                            | Low      | Fixed: the read does not lock                                                                                   |
| Info: history has no self-link check; C2 blocks old revocations; no exception for partial application    | Info     | Decided by the Owner: OD-4.6C-1 to 3 (R5–R7)                                                                    |

No Critical or High findings.

## 9. Owner decisions at merge review (2026-12-16)

Recorded in OPEN-DECISIONS §0ac. Each confirms the merged behaviour; no application logic changed.

- **OD-4.6C-1:** the 62-day limit applies to supersession and revocation too; no override (R5).
- **OD-4.6C-2:** authorized self-reads of the history are allowed, consistent with the existing attendance read permissions; self-decisions and self-approval remain prohibited (R6, C1).
- **OD-4.6C-3:** a decision applies only to the time that remains unscheduled after a later publication; the full decision history is preserved; no new exception type or API expansion (R7).
- **OD-4.6C-4:** recording and history stay ORGANIZATION-only (R2).

**OD-4.6C-3 applicability check.** An ORGANIZATION administrator can identify:

- every decision and its chain (current, superseded, revoking; interval, target, recorder, time) with `GET /attendance/people/:id/allocation-decisions`;
- what a current decision attributes now: the FULL day view lists `DECIDED` allocations (assignment and interval). Each belongs to exactly one current decision by containment, because the database keeps a Person's current allocating decisions from overlapping and every `DECIDED` row inside a current decision. Time a later publication now covers appears as scheduled (`ORIGINAL` or `COVERAGE`) allocation;
- a decision that does not apply at all: an `UNSCHEDULED_ATTENDANCE` or `AMBIGUOUS_ALLOCATION` exception with `details.decisionInapplicable: true` (exceptions API).

Limitations (reported to the Owner before the merge):

1. The day view does not return the decision id on a `DECIDED` piece; the link is inferred by interval containment, which is unambiguous.
2. A partial application is not flagged; it shows as `DECIDED` pieces covering less than the decision's interval (accepted by OD-4.6C-3).
3. Allocation rows are replaced on every recompute, so the derivation keeps only current applicability. What a since-superseded decision attributed, or what a decision attributed before a later publication, is not stored as derivation history; traces remain in superseded exceptions (read-only history), the decision history and the audit log.
