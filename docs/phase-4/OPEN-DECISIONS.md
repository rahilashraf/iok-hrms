# Phase 4 — Owner Decision Register

**Status: Phase 4 architecture formally APPROVED by the Owner on 2026-11-19 (§0a).** All 33 decisions (2026-11-18), P4-O1 option (a), P4-D34 and the review corrections are approved. Batch 4.1 (2026-11-19) and Batch 4.1A (2026-11-20, decisions H1–H3, §0b) are authorized (later batches: §0c–§0h; Batch 4.6-min B decisions §0t, with D-14 not approved; the search_path hardening batch §0u; the Batch B readiness gate §0v and the Owner decisions on it §0w; Batch 4.6-min B implementation authorized under D-14, C-1 and C-2, §0x; its pre-merge decisions §0y); every other batch needs separate authorization (ROADMAP §0). One item, attendance-evidence retention (P4-D24), is deliberately left to an IOK records and privacy policy before production.

The analysis below (evidence, options, recommendation, implications) is kept as the record of what was decided. Each heading's "Blocks" label records which approval the decision gated: A = architecture approval, or a batch number. Where an Owner decision differs from or adds to the recommendation, the decision line governs.

## 0a. Formal architecture approval (2026-11-19)

The Owner formally approved the Phase 4 architecture on **2026-11-19**, after the squash merge of rahilashraf/iok-hrms#39 (`main` `c7a7a480e2e6e315d3f8470505d3bdac110b03a7`, tree `2ea70362a1818aa8c1a095c4f0ffc066a1fd8279`). The approval covers:

- decisions **P4-D1 to P4-D33** as recorded in §0 and under each decision;
- the corrections of both independent architecture reviews (F1–F21 and R1–R22, ARCHITECTURE-REVIEW.md);
- the nine-batch roadmap (ROADMAP.md);
- **P4-O1 option (a)** (§1a): PIN eligibility follows the Person's current eligible assignments and attendance policies; **no separate credential `valid_from` or `valid_to`**;
- **independent administrative PIN suspension and restoration** (§1a): administrators can suspend and restore PIN usability independently of assignment dates. Suspension, credential reset and failed-attempt unlocking are **distinct operations**. Recorded now; implemented in Batch 4.2, not 4.1;
- **P4-D34** (below): the prospective effective-date rule for initial onboarding;
- **historical program access** (clarification): historical attendance remains accessible after an employee's assignment ends, provided the requesting administrator or supervisor still holds the required **current** permissions and satisfies the applicable historical assignment-scope rules. Ending an assignment never prevents legitimate historical review; revoking a reviewer's permissions prevents later access. MFA, age protection and cross-program privacy restrictions are preserved. This governs the re-review wording R12 (PERMISSIONS-AND-SCOPES §3).

All production and safeguarding restrictions remain in force (§2; ROADMAP §3). Batch 4.1 was authorized separately on 2026-11-19; no other batch is authorized.

### P4-D34 — What is the earliest effective date of an initial policy and binding? (Blocked: 4.1)

- **Owner decision (2026-11-19):** **APPROVED, option A.** The prospective effective-date requirement applies consistently to the first revision of a new attendance policy, every later revision, the first binding for any target, the first organization-default binding, and every binding replacement or effective-date change. The earliest permitted effective date is **tomorrow** in the organization's configured time zone (America/Toronto). Today or earlier is refused (`400 RETROACTIVE_CHANGE_REQUIRES_RECALCULATION`); later dates are allowed. No historical policy coverage is invented: a date with no applicable policy resolves to `POLICY_UNRESOLVED`, never to a substitute policy. The server validates dates authoritatively. The historical recalculation workflow stays reserved for its own later batch.
- **Options considered:** (A) tomorrow at the earliest for every first revision and binding; (B) the first organization default may take effect today; (C) past dates allowed.
- **Database and API:** validation in the policy service with the injected clock and organization time zone; tests at local midnight, across DST transitions and under concurrency.

## 0b. Batch 4.1A decisions (2026-11-20)

Batch 4.1A (historical assignment context and authorization integrity) was authorized on **2026-11-20** with the decisions below. They resolve Batch 4.1 residuals R1 (historical assignment context) and S4 (historical PROGRAM scope). Design and evidence: BATCH-4.1A-ARCHITECTURE.md and BATCH-4.1A-NOTES.md.

### H1 — When does a position or program change take effect?

- **Owner decision (2026-11-20): option A.** At its **authoritative recorded transition instant**: a server timestamp, recorded atomically with the mutation, one consistent instant across every affected record (the assignment context history, the workforce revision and the Phase 3 "not yet started" transfer cut, rule TR). The previous context is preserved for earlier instants.
- **Not introduced:** caller-selected effective dates, future-dated transfers, retroactive transfers, and any change to the TR transfer boundary. Had the recorded instant contradicted the scheduling boundary, the workstream would have stopped for a decision; it does not (the cut reads the same instant).

### H2 — What is the context of a date that contains a transition?

- **Owner decision (2026-11-20): option A.** A date touched by more than one assignment context is **ambiguous** for date-only resolution. No context is chosen at midnight or at either end of the day.
- **Policy resolution:** `409 POLICY_CONTEXT_UNRELIABLE` for such a date. An ASSIGNMENT binding may resolve the policy (it needs no context), but never bypasses historical scope authorization.
- **Authorization on a multi-context date:** organization-wide readers are allowed (existing permissions, MFA, age protection); SELF readers are allowed for their own records; PROGRAM-scoped readers are refused (privacy-preserving `404`) when the request cannot establish one unambiguous authorized program.
- **Instant contract:** an internal instant-based resolution (`contextAt`) is provided and tested for later batches; no attendance capture is built.

### H3 — Are ordinary position changes retroactive or prospective?

- **Owner decision (2026-11-20): option A.** Prospective, from the recorded instant. The historical position is preserved; position changes are now protected by a database guard (their revision in the same transaction, mirroring the program guard). Existing workforce and scheduling revisions are kept. Retroactive position corrections are deferred; no public API field is added.

### Historical reconstruction and S4

- **Conservative reconstruction (2026-11-20):** legacy history is reconstructed only from recorded revisions with provenance per interval. A matching latest revision alone does not prove completeness. Anything that cannot be proven is recorded as unknown before the migration instant and fails closed. No revision is fabricated, history is never inferred from the current assignment, and missing evidence of a change is never taken as proof that none happened.
- **S4 correction (2026-11-20):** the reader's **current** authorization must cover the assignment's **historical** program on the requested date; an assignment-level binding never circumvents this. Current-permission enforcement, MFA, age protection, SELF limits, organization-wide boundaries and privacy-preserving errors are preserved. Implemented definitively in Batch 4.1A (no interim protection was needed).

### Residual dispositions (Batch 4.1A brief §21)

| Residual                                                      | Disposition                                                                        |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Historical assignment context (4.1 R1) and program scope (S4) | **Resolved in Batch 4.1A.**                                                        |
| `effect` advisory GHSA-7589-6fvf-x4pw and Next.js remediation | **Batch 4.1B.** The dependency audit is reported as failing until then.            |
| Ending an assignment-level policy override                    | A future **prospective, audited** operation (not built).                           |
| Policy archive endpoint                                       | Proposed for **Batch 4.8**.                                                        |
| API-enforced prospective effective dates (4.1 S7)             | **Accepted** (database role separation F8 remains the control against direct SQL). |
| Organization default without session rules                    | Timed capture must **refuse safely** (recorded for Batch 4.3).                     |
| PIN suspension and restoration                                | **Batch 4.2.**                                                                     |
| Separate PIN effective dates                                  | **None** (P4-O1 option a).                                                         |

### Batch 4.1A closeout decisions (Owner, 2026-11-20)

#### 4.1A-Q1 — Legacy historical uncertainty (security review S3): **APPROVED with explicit limitations**

The Owner accepts that position changes made directly through SQL before the history enforcement existed may be impossible to reconstruct. Requirements:

- no missing history is fabricated;
- an apparently complete revision chain is **not** claimed to prove that no unrecorded SQL change happened;
- verified post-migration context is distinguished from reconstructed legacy context with limited provenance;
- known incomplete, inconsistent or unreliable intervals keep failing closed;
- historical authorization stays conservative;
- the exact limitations and their effect on policy resolution and future attendance derivation are documented (BATCH-4.1A-NOTES §3);
- no automatic historical repair or retroactive correction is authorized.

This accepts a legacy-data limitation; it is not approval to ignore known evidence of inconsistency.

#### 4.1A-Q2 — Transition-instant consistency (architecture review A1): **APPROVED and implemented**

The Phase 3 deferred guards evaluate the validated authoritative transition instant (`assignment_transition_cut`), consistently with the workforce revision and the TR cut. The instant is used only when it is this transaction's own `TRANSITION` interval, backed by its revision, and within the transaction's own database time. Otherwise the previous transaction-start behaviour applies, so a substituted historical or future instant is never used and no guard is weakened. Existing protections, savepoint and transaction protections, the Phase 3 transfer semantics and the deterministic same-instant conflict are preserved. No new business rule was needed (BATCH-4.1A-NOTES §10).

**4.1A-Q2a (Owner confirmation requested).** The guards **ignore** a substituted instant: they fall back to the previous behaviour and never use it. They do not refuse the transition, and the history trigger still records a direct-SQL instant that is backed by a revision (residual S1, with F8 as the control). Refusing the transition outright would need a defined application/database clock window and a test-clock policy, which are new rules and are not implemented. Please confirm that this satisfies "reject attempts to substitute an unauthorized historical or future timestamp". The guards' agreement with the API's cut in production also depends on synchronised clocks; it is not verified by a real-clock API test (BATCH-4.1A-NOTES §10).

#### 4.1A-Q3 — Database role separation: **CONFIRMED**

F8 remains mandatory before production; the development merge exception does not waive it. The eventual application database role must not be able to:

- bypass the history triggers;
- modify protected historical records;
- disable constraints or triggers;
- impersonate privileged writers (including by setting the writer or transition settings).

No production role or permission is changed in this batch. The pre-production privilege verification requirement is preserved (ROADMAP §3).

## 0c. Batch 4.1B decisions (2026-11-21)

Batch 4.1B (dependency security remediation) was authorized on 2026-11-21. Implementation and evidence: BATCH-4.1B-NOTES.md.

- **Decision 1, `effect` / Prisma: options A + B.**
  - A scoped pnpm override `@prisma/config>effect` → 3.22.5, keeping stable Prisma 7.10.1 (Prisma 8 is release candidates only).
  - The Prisma CLI bundle's embedded `effect` 3.20.0 is **not** remediated. It is an unresolved, tooling-only residual until a stable Prisma release ships patched bundled code.
  - The CLI is not patched by hand, and no automated monitoring is added.
- **Decision 2, Next.js:** `next` and `@next/eslint-plugin-next` 16.4.6. **Done:** the seven advisories are remediated and the build refusals stopped. D-10 is closed on merge.
- **Decision 3, `minimatch`:** ESLint 10.15.0 if it eliminates the advisory. **Stopped:** it does not, because `typescript-eslint` 8.72.1 still requires `minimatch` ^10.2.2. ESLint was reverted, and 4.1B-Q1 was raised.

### 4.1B closeout decisions (Owner, 2026-11-21)

- **4.1B-Q1, `minimatch` GHSA-g3hv-75wg-m249: approved and implemented.**
  - ESLint 10.14.0 → 10.15.0 and `typescript-eslint` 8.72.1 → 8.73.0 (`29f0284`).
  - Every installed `minimatch` is now 11.0.9; every dependent declares ^11.
  - There is no override or forced resolution, and no lint configuration changed.
  - **Bundled residual:** Next.js 16.4.6 compiles its own pre-11 `minimatch` into `next/dist/compiled/@vercel/nft` (build-time file tracing only). It is not remediated: no stable Next.js release yet fixes it, and the bundle is not patched (re-review RR1; NOTES §5).
- **`effect` version:** keep the override at 3.22.5. Do not downgrade to 3.22.4.
- **Bundled Prisma `effect` 3.20.0 residual: accepted temporarily, for private development only.**
  - This is not a declaration that the vulnerability is resolved or not exploitable. GHSA-7589-6fvf-x4pw stays **open** for the bundled Prisma CLI code.
  - Reassess on every Prisma upgrade.
  - Production acceptance requires a patched stable upstream release, or a separately approved security mitigation.
  - No release-candidate Prisma, no manual patching of the bundle, and no automated monitoring in this batch.
- **Test-fixture maintenance:** the randomized Person-fixture name collision fix is deferred to a future test-infrastructure maintenance workstream. No fixture changes in this batch. Full integration runs use fresh disposable databases.

### 4.1B-Q2 — Pre-11 `minimatch` bundled inside Next.js: **Option (a) approved** (Owner, 2026-11-21)

- **Decision:** accepted temporarily for private development only, like the bundled Prisma `effect`. Reassess on every Next.js upgrade. Before production acceptance, an upstream release or a separately approved mitigation is required.
- **Batch 4.1B accepted:** squash-merged as rahilashraf/iok-hrms#42 (`main` `39340b8127e4bdf2f1b17f5686755c5ec96cbb54`, tree `bb08878ac0d1c3d6577627ef06e03d4ff6cbb75f`). D-10 is closed for the remediated Next.js advisories; both bundled findings remain open for production acceptance.

- **Finding (re-review RR1):** `next/dist/compiled/@vercel/nft` in Next.js 16.4.6 (the latest stable) compiles its own `minimatch` from the v7–v10 line. Fingerprinting puts it very likely in the GHSA-g3hv-75wg-m249 range. It was already present at the baseline, and package audits cannot see it.
- **Exposure:** it runs only during `next build` file tracing, on patterns supplied by Next.js itself and inputs controlled by developers. It does not run in the web server at runtime.
- **Not done:** the bundle is not patched, and there is no stable Next.js release to upgrade to.
- **Options:**
  - (a) Accept it temporarily, like the bundled Prisma `effect`: private development only, reassessed on every Next.js upgrade, and resolved before production by an upstream release or an approved mitigation.
  - (b) Treat it as acceptable for production too, because it is build-time only.

## 0d. Batch 4.2 decisions (2026-11-21)

Batch 4.2 (registered kiosks and PIN authentication) was authorized on **2026-11-21** from `main` `39340b8`, with the reconciliation decisions below. Implementation and evidence: BATCH-4.2-NOTES.md.

### 4.2-Q1 — Device credential rotation and lost keys: **Option A approved**

- **Rotation** proves possession of the existing key. An administrator with `kiosks.manage` initiates it and receives a short-lived, single-use rotation code. The tablet sends a request **signed by its current key** that carries the code and the new public key. The server binds the new key, increments `credential_version` atomically, and refuses the old key and every interaction token bound to the old version. The device keeps its identity.
- **Lost key or cleared browser storage:** revoke the old device and register the tablet as a **new** device. The old device's identity and history are kept.
- **No code-only replacement** of an existing device's credential.

### 4.2-Q2 — Security events and notifications: **Option A approved**

- An append-only `kiosk_security_events` table records enrollment abuse, device throttling, Person-wide lockouts, repeated device lockouts, organization-wide failure thresholds, unexpected networks and other approved kiosk-security events. The record does not depend on notification delivery.
- Notices use the existing Phase 3.5 notification centre (no new platform, channel, email or SMS):
  - device, network, enrollment and organization notices go to users currently holding `kiosks.manage` at ORGANIZATION scope;
  - Person-related lockout notices go to users currently holding `attendance.manage_pins` at ORGANIZATION scope, with age protection applied before any Person-identifying detail is shown.
- Repeated identical events must not flood the centre. Notifications never contain secrets, are rendered with the reader's current authorization, and are not attendance or disciplinary records.
- If durable security-event retention needs a policy, it is documented; no automatic deletion is introduced.

### 4.2-Q3 — PIN suspension, restoration and unlock: **Option A approved**

- Issuance, suspension, restoration and manual unlock share one boundary: `attendance.manage_pins` covering **every** applicable current assignment, or ORGANIZATION scope; existing MFA; age protection; an audit reason.
- A Person with no current assignment needs ORGANIZATION scope (an empty set never satisfies "every").
- Reset, temporary lockout, manual unlock, administrative suspension, administrative restoration and current eligibility stay distinct. Neither reset nor unlock removes a suspension. Employees may set or reset their own PIN through the approved step-up flow but cannot restore a suspended credential.

### 4.2-Q4 — Attendance numbers: **Option A approved**

- Fixed length, **five digits**, a string with leading zeros. Server-generated (cryptographically random, unused) by default; an authorized administrator may supply an available number. Same authorization boundary as PIN management.
- Unique in the database; concurrent allocation safe; exhaustion reported explicitly.
- One identity per Person, regardless of assignments or programs. Numbers are non-secret identifiers.
- Changes need an audit reason. **Retired numbers are never reassigned**, including to the original Person; reservations are kept. A change invalidates outstanding interaction tokens and cannot bypass suspension or lockouts. No bulk reassignment. No PIN-only authentication.

### Technical reconciliations (approved with the constraints in the authorization)

- AT1 follows review F14 (failed enrollments never cancel a pending device).
- Locked or suspended identities: no real PIN verification, a dummy Argon2 operation, device-throttle accounting only.
- Identify in 4.2 returns `state` NONE/NONE and only the permitted action categories; an eligible Person whose actions do not intersect the device's gets an empty action set.
- The versioned canonical signature representation, subject to independent review; unsigned query parameters must not alter an authenticated operation.
- The replayable nonce bootstrap is bounded and documented (not classified as harmless).
- The web forwarder integration is Batch 4.7.
- A no-store idempotency replay mode for one-time secrets (`409 REPLAY_NOT_ALLOWED`).
- Employee step-up reuses the existing password, TOTP, replay and throttling infrastructure.
- Acceptance: AT1–AT7, AT3b, AT46–AT49, AT51, AT81, the backend portions of AT40–AT42 and the device-authentication portion of AT50.

## 0. Owner decisions at a glance (2026-11-18)

| Decision                 | Outcome                                                                                                 | Decision                 | Outcome                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------ |
| D1 precedence            | (b) A → P → Program → Org, whole policy                                                                 | D18 reopen               | ORG, reason                                                                    |
| D2 policy management     | (a) ORG                                                                                                 | D19 self-service         | Read-only + correction requests                                                |
| D3 identification        | (A) number + PIN                                                                                        | D20 schedule changes     | (B) acknowledge and reconcile, durable queue                                   |
| D4 PINs                  | (c) admin random + secured self-selection                                                               | D21 Payroll Staff        | None in Phase 4                                                                |
| D5 lockout               | Per device and Person, then global                                                                      | D22 jobs                 | (a) in-process, leader lock                                                    |
| D6 device credential     | (A) WebCrypto key                                                                                       | D23 timesheets           | Mon–Sun weeks; ≤ 31-day ranges                                                 |
| D7 on-site               | (b) flag mode; refuse needs authorization                                                               | D24 retention            | Short-lived data approved; evidence retention per IOK policy before production |
| D8 offline               | (a) none; "not recorded" + audited manual path                                                          | D25 slot corrections     | Restrictions kept                                                              |
| D9 identity confirmation | Required                                                                                                | D26 performance          | Targets approved; Phase 3 thresholds kept                                      |
| D10 kiosk display        | First name (protected); first name + initial (others)                                                   | D27 location mismatch    | INFO only                                                                      |
| D11 presence windows     | 30/60, flag outside                                                                                     | D28 author ≠ approver    | Yes; ORG override with reason                                                  |
| D12 max session          | 16 h; never invent an end                                                                               | D29 session rules        | (a) ORG revision at session start                                              |
| D13 grace and rounding   | Classification only; no rounding                                                                        | D30 Phase 2 Person lock  | (a) in 4.3 with lock analysis and tests                                        |
| D14 breaks               | Explicit; no auto-deduction; presence never ends a break                                                | D31 permission semantics | (a) proposed semantics                                                         |
| D15 declarations         | Assist review only                                                                                      | D32 volunteers           | (a) Phase 5 single approval path                                               |
| D16 severities           | As proposed; event-specific exceptions only                                                             | D33 SA24                 | (a) TIMED only; PRESENCE separate                                              |
| D17 approval             | Assignment-day; duty-date supervisor; clipped; per-assignment hash; no protected or whereabouts leakage |                          |                                                                                |

Previously approved requirements are **not** re-asked (REQUIREMENTS §2). For each decision:

- "**Blocks**" says whether it blocks **architecture approval** (A) or only a **future batch** (the batch number);
- the recommendation is this package's proposal only.

**Priority** follows the brief: attendance safety, physical kiosk operations, unique duration, presence tracking and future payroll correctness come first.

## 0e. Batch 4.2 closeout decisions (2026-11-22)

The Owner accepted the Batch 4.2 implementation and verification in principle and withheld merge authorization pending these narrowly scoped corrections (PR rahilashraf/iok-hrms#43):

- **Performance verification (corrected):** the sequential and burst identify workloads must each meet p50 ≤ 250 ms and p95 ≤ 600 ms on their own; the burst prepares all nonces first and releases ten requests across five devices together; the Argon2 benchmark verifies with the same Person id and asserts success. Workload and thresholds unchanged.
- **Interaction-token signing (corrected in 4.2):** the existing `POST /kiosk/end-interaction` must not read an unsigned `X-Kiosk-Interaction`. Implemented as signed text **V2** with a line binding the token's SHA-256 (BATCH-4.2-NOTES §3.3). **Batch 4.3 must use this convention for every interaction-token-bearing capture request, and must cryptographically bind its security-relevant idempotency parameters** (BATCH-4.2-NOTES §9).
- **Security-event retention:** a **proposed operational retention of 365 days** for `kiosk_security_events` is approved, subject to final privacy and retention-policy approval before production. The **90-day** retention for raw `kiosk_auth_attempts` is preserved; they are distinct categories. Events stay append-only; **no automatic deletion** is built in this closeout. A future authorized cleanup must honour investigation and incident holds and other approved preservation requirements, and address notice references and backup retention first (BATCH-4.2-NOTES §7). Retention-policy enforcement remains a production prerequisite.
- **Residuals (not resolved):** the bounded nonce-bootstrap replay risk (R-4.2-4) is **accepted temporarily for private development**, keeping the outstanding-nonce cap, per-device throttling, global limits, expiry and the documented availability risk. The IPv6 per-address enrollment limit (R-4.2-9) stays tracked for production hardening; IPv6 prefix aggregation is to be evaluated before production. The identification timing-parity residual (R-4.2-5) is preserved and needs a production-security reassessment.
- **Batch 4.7 forwarder:** remains deferred; it must preserve signed request headers (including the signed interaction token), raw body bytes, canonical paths, the trusted-proxy boundary and no-store responses. No frontend is authorized.
- Unchanged: production prerequisites, safeguarding restrictions and the bundled dependency residuals (Prisma `effect`, Next.js `minimatch`). Merge needs separate Owner authorization.

## 0f. Batch 4.3 decisions (2026-11-22)

The Owner approved the Batch 4.3 read-only architecture reconciliation (from `main` `91a436b`, rahilashraf/iok-hrms#43 merged) and authorized **Batch 4.3A only** (attendance capture core). **Batch 4.3B is not authorized.**

- **4.3-Q1 — Split: approved.** **4.3A** (authorized): append-only `attendance_events`, `timed_sessions`, `session_breaks`, `attendance_request_keys`, the `attendance_exceptions` model and deduplication, `attendance_recompute_requests` (written in the capture transaction, **not drained**), `POST /kiosk/actions` (CLOCK_IN, CLOCK_OUT, BREAK_START, BREAK_END, RECORD_ORPHAN_CLOCK_OUT, START_NEW_AFTER_STALE), signed device-scoped idempotency, the identify changes for closing an existing session (KIOSK-SECURITY §4.6), capture-time exceptions, server time, overnight and DST, the P4-D30 lock-order analysis and race verification, invariants and audit. **4.3B** (reserved, separate authorization after 4.3A is merged): manual attendance entry and the administrative event API, the missing clock-out detection job, job leadership and durable claiming, the attendance-day physical layer, the recompute consumer, short-lived data cleanup.
- **4.3-Q2 — Signed idempotency key: approved.** `idempotencyKey` (UUID) lives in the signed JSON body of `POST /kiosk/actions`, covered by the V2 raw-body signature; an `Idempotency-Key` header is refused on kiosk routes. Device scope, 24-hour replay, successful committed responses only, a materially different request with the same key refused, a committed identical request replayed without consuming another interaction action; order: signature and nonce, committed replay lookup, then the interaction token for new requests. The interaction token's identity is part of the request comparison.
- **4.3-Q3 — ORGANIZATION policy without session rules: fail closed for a NEW session.** A new CLOCK_IN (and the new session of START_NEW_AFTER_STALE) is refused with a non-sensitive error and an administrator-facing diagnostic; no default is invented. An open session keeps the rules recorded at its start: a later policy change or a missing current default never prevents clocking out or ending a break of it (KIOSK-SECURITY §4.6 stays authoritative; authentication and suspension are not weakened).
- **4.3-Q4 — REQUIRED_BREAK_NOT_TAKEN: deferred to Batch 4.5** (it needs unpaid classification per allocation). 4.3A records physical break evidence only; no break is assumed unpaid and nothing is deducted. `LONG_SESSION` and `BREAK_END_MISSING` are raised in 4.3A.
- **4.3-Q5 — Attendance days: physical-only approach approved for 4.3B**, with an explicit physical-only derivation version; allocation-dependent, scheduled, paid/unpaid net and approval measures stay uncomputed (never zero); requests are never marked complete while allocation work is outstanding. 4.3A implements only the transactional recompute-request producer. Full derivation is Batch 4.5.
- **4.3-Q6 — Manual attendance: strict append-only rules approved for 4.3B only.** `attendance.manage` over every affected assignment at the relevant historical instant, or ORGANIZATION scope; no applicable assignment never grants anything; backdated insertions before later evidence refused for manual entry; from Batch 4.6-min B permitted only as the result of an accepted correction request (B-18), enforced by the database; reason, MFA where required, age protection, idempotency and audit. Not in 4.3A.
- **4.3-Q7 — Stale-session horizon: approved.** `horizon_at = min(new_clock_in_at, old_start_at + maximum_session_duration)`, strictly after the old start; no end time is invented; the old session becomes UNRESOLVED with an open `MISSING_CLOCK_OUT`; the new session starts at the authoritative new clock-in instant; the exclusion constraint applies. (Corrects ARCHITECTURE §4.3 and AT72, which said "the new clock-in instant".)
- **4.3-Q8 — Short-lived security-data cleanup: approved for 4.3B, not 4.3A.** Expired nonces and interaction tokens, kiosk request keys older than 24 hours, kiosk authentication attempts older than 90 days; bounded, restart-safe. Never: attendance evidence, audit records, kiosk security events, preserved records. The proposed 365-day security-event retention still awaits final privacy approval and authorizes no deletion.
- **4.3-Q9 — Recompute triggers:** assignment-change and publication triggers stay in Batch 4.5. In 4.3A, attendance evidence writes durable recompute requests in the same transaction; they are not drained or marked processed. 4.3B adds the physical-layer consumer; 4.5 the full derivation and the Phase 2/3 triggers.
- **P4-D30 — Existing Person locks:** the Phase 2 assignment and engagement mutations already lock the Person row before their engagement and assignment rows; they are not changed without cause. 4.3A verifies every relevant path independently, documents the actual lock order, corrects the P4-D30 and CONCURRENCY descriptions, and adds deterministic barrier tests of assignment changes racing kiosk capture, with the Phase 2 and Phase 3 regression suites.

## 0g. Batch 4.3B decisions (2026-11-23)

The Owner approved the Batch 4.3B read-only reconciliation (from `main` `37f5724`, rahilashraf/iok-hrms#44 merged) and authorized **Batch 4.3B only** (administration, physical-day processing and background jobs). No later batch is authorized.

- **4.3B-D1 — Manual closure of UNRESOLVED sessions: approved with safeguards.** `SESSION_UNRESOLVED` and `SESSION_ABANDONED` are state markers, not physical punches, for the manual chronology rule. A manual `CLOCK_OUT` may close an UNRESOLVED session only when its instant is strictly after the Person's preceding physical evidence, at or before the session's recorded horizon, consistent with every other physical event and session (no overlap or contradiction), within every database invariant, with full historical-scope and protected-Person authorization, a reason and an audit record. An abandoned session whose later physical `CLOCK_IN` makes recovery inconsistent stays UNRESOLVED for the 4.6 correction workflow. No evidence is deleted, altered or reinterpreted; the exclusion constraints are not weakened. A conflict with immutable evidence or a database guard stops for Owner review.
- **4.3B-D2 — `MISSING_CLOCK_OUT` stays OPEN** when manual evidence closes an UNRESOLVED session; a reference to the resolving evidence is recorded where the schema permits; it is never auto-resolved or dismissed (lifecycle: 4.6). Exception (Batch 4.6-min B, B-19, scope per D-2): when an accepted MISSING_PUNCH CLOCK_OUT closes the session, the exception is RESOLVED in the same transaction by the decider, with the decision reason, audited. A manual CLOCK_OUT keeps this rule until 4.6B.
- **4.3B-D3 — After detection, a normal `CLOCK_IN` is allowed** (no OPEN session remains); the old session and its exception are preserved. Before detection, the stale-session choices remain. AT13 is corrected; no kiosk notice or 4.7 contract change.
- **4.3B-D4 — No fixed lookback for manual entry.** Every event: a genuine past instant, historical engagement and assignment eligibility, historical authorization, the full chronology rule, organization policies, database invariants, a substantive reason, MFA and audit. ISO 8601 instants with an explicit UTC offset only; local timestamps without an offset are refused. Not an authorization to modify approved records (locking: 4.6).
- **4.3B-D5 — `GET /attendance/jobs/status`:** authenticated, ORGANIZATION `attendance.policies.manage`, existing sensitive-permission MFA, read-time checks; aggregate operational data only (no Person identifiers, PINs, tokens, event or assignment details, protected information). No dashboard and no job-control API.
- **4.3B-D6 — Single-event API kept** (`POST /attendance/events`); no clock-in/clock-out pair endpoint. Separate requests each have their own idempotency and audit; detection may run between them (then D1 applies); no atomicity is promised; an interrupted workflow keeps its evidence for later correction.
- **4.3B-D7 — Physical generation approved.** New evidence increments the pending Person-day's physical generation (never decreasing); the consumer records the generation it processed, atomically with the projection; a newer generation stays pending; failures acknowledge nothing; retries and competing consumers are safe. `processed_at` keeps its meaning (full derivation, 4.5) and is never set by physical processing. The guard is relaxed only for monotonic generation, claiming and retry metadata.

## 0h. Batch 4.4 decisions (2026-11-24)

The Owner approved the Batch 4.4 read-only reconciliation (from `main` `6c6e23b`, rahilashraf/iok-hrms#45 merged) and authorized **Batch 4.4 only** (generic responsibility check-ins), with these decisions and clarifications. No later batch is authorized. Implementation: BATCH-4.4-NOTES.md.

- **4.4-Q1 — Publication boundary: option A, narrowly scoped.** The minimum Phase 3 publication integration for live presence confirmations: when a publication changes an occurrence or segment with live confirmation evidence, the confirmation is preserved, the affected Person-day's durable recompute request is inserted or advanced inside the publication transaction (Phase 3 Person locking preserved), and after commit the confirmation is reconciled with the new published state and `SCHEDULE_CHANGED_AFTER_CAPTURE` raised or deduplicated when the recorded segment no longer matches (idempotent, restart-safe). Coverage-only changes, partial release, cancellation, substitute reassignment and fingerprint changes are detected. Not introduced: the 4.5 allocation engine, publication impact preview, `ATTENDANCE_EVIDENCE_AFFECTED` warning, approval invalidation. Every publication and workforce-impact entry point is reviewed for Person locks.
- **4.4-Q2 — Historical segment identity: the fingerprint model.** A confirmation stores the exact published responsibility context: occurrence and revision, Person and assignment, role, segment start and end, coverage-assignment identity, the relevant coverage and release-request revisions, a stable segment fingerprint (version 1) and the policy revision. Internal fields are added to the Phase 3 `ExpectedWorkSegment`; public HTTP contracts unchanged; a coverage-only change modifies the fingerprint; 4.5 reuses the data without rewriting historical confirmations.
- **4.4-Q3 — Eligibility and history.** Today and yesterday is the kiosk **choice-list** scope, not a server-side rejection rule. The server validates every requested occurrence (exact published identity, historical Person and assignment eligibility, published and coverage history, historical PRESENCE policy, uniqueness, current device and interaction authorization); a legitimate older occurrence is not refused merely for its age; what history cannot establish fails safely; lookups are bounded and indexed; no unbounded scan at identification.
- **4.4-Q4 — Window from the Person's own segment.** For a substitute, the covered segment; for a holder whose start was released, the earliest remaining eligible segment. Several qualifying segments of one occurrence: one choice, at most one live confirmation, the exact segment context preserved, deterministic split-segment handling. Initially 30 minutes before and 60 after, per historical policy; outside the window recorded and flagged, never rejected for timing.
- **4.4-Q5 — Bounded, restart-safe detection.** Seven days is an operational scanning window, not permission to discard; nothing before the 4.4 activation boundary is reported; a durable watermark; missed periods after outages processed; bounded batches and safe continuation; published state re-checked under the Person lock; cancelled or released responsibilities excluded; `PRESENCE_NOT_CONFIRMED` deduplicated; no presence event invented; never misconduct. A late confirmation keeps the prompt OPEN for review and records the out-of-window evidence; nothing is resolved or dismissed in 4.4.
- **4.4-Q6 — Unscheduled presence.** `occurrenceId: null`, never matched to the nearest occurrence; needs a registered device, a valid identification and interaction, device PRESENCE permission, a currently eligible assignment with a PRESENCE policy allowing it, historical-context and safeguarding checks, signed idempotency and the existing throttle and action limits; an append-only event, a FLAGGED confirmation, `UNSCHEDULED_PRESENCE` and a durable recompute request; no invented occurrence or assignment; the relevant policy revisions preserved; repeated distinct submissions are separate evidence under the established abuse controls; no new unrelated rate limit.
- **4.4-Q7 — Additive API.** `presenceChoices[]` (occurrenceId, label, slotLabel, congregation, startAt, endAt, withinWindow) in identification, `actions` unchanged; slot keys used where no display names exist (the 4.7 kiosk formats them; no Salah terminology in the backend); `PRESENCE_CONFIRM` with `occurrenceId` in the signed body and the request fingerprint; `declaredAssignmentId` refused for it; a presence result object; `409 ALREADY_CONFIRMED` without another event; non-disclosing `409 OCCURRENCE_NOT_ELIGIBLE`; IOK-KIOSK-V2 signature, nonce, idempotency and interaction-token model preserved.
- **4.4-Q8 — Manual presence: deferred.** `POST /attendance/events` is not extended to `PRESENCE_CONFIRM` in 4.4 and no other route introduces it. Manual responsibility confirmation is a separate pending decision for a later batch.
- **Preserved:** the Batch 4.3B **L2** decision (HTTP 403 for partial assignment coverage) with generic, non-disclosing authorization wording as an outstanding hardening item; every other residual (BATCH-4.4-NOTES §13).
- **R-4.4-1 — Fingerprint scope (decided 2026-11-24): the semantic fingerprint is approved.** Material changes to a responsibility — its occurrence, timing, location, assignment, role, coverage or release — change the fingerprint and must trigger review (`SCHEDULE_CHANGED_AFTER_CAPTURE`). Cosmetic changes (for example a label) and revision-number changes alone do not. Revision numbers stay stored with each confirmation for reproducibility. This is the authoritative reading of 4.4-Q2 for fingerprint version 1.
- **R-4.4-2 — Very early confirmations (decided 2026-11-24): kept as FLAGGED evidence.** A scheduled confirmation before its window is recorded FLAGGED (`OUTSIDE_WINDOW`, timing EARLY) with `PRESENCE_OUTSIDE_WINDOW`, and remains the live confirmation of that occurrence. A FLAGGED confirmation never constitutes approved fulfilment: it blocks approval until reviewed (BLOCKS_APPROVAL; approval and review actions are Batch 4.6). An on-time re-confirmation workflow is deferred to a later approved batch.

## 0i. Batch 4.5 decisions (2026-11-24)

The Owner approved the Batch 4.5 read-only reconciliation (from `main` `b31e698`, rahilashraf/iok-hrms#46 merged) and authorized **Batch 4.5A only** (full attendance derivation engine and durable queue completion). **Batch 4.5B, 4.6 and later batches are not authorized.** Implementation: BATCH-4.5A-NOTES.md.

- **Q1 — Split: approved.** **4.5A**: the derivation engine and queue completion. **4.5B**: the Phase 2/3 recompute triggers, the publication warning and acknowledgement, and the attendance read APIs. Each needs its own authorization, independent review, complete verification, Draft PR and separate merge approval.
- **Q2 — Strict effective-time overlap authorization: approved.** An overlap is AUTHORIZED at instant T only if the authorization was approved no later than T, its revocation has not taken effect at T, and every validity, scope and occurrence condition holds. A later approval never authorizes an earlier overlap retroactively. The authorization history used is a derivation input. The overlap-creation and revocation recompute triggers are **4.5B**.
- **Q3 — Manual allocation decisions: deferred to 4.6.** No allocation-decision table or workflow in 4.5A; the canonical hash carries a versioned, empty allocation-decision input so the future workflow can extend it without silently changing earlier hash semantics. AT85 is deferred to 4.6.
- **Q4 — Derived exception supersession: approved with safeguards.** 4.5A may supersede OPEN exceptions it owns when deterministic re-derivation proves their cause no longer exists: the exact causal predicate is re-evaluated; the original exception and its history are preserved; the supersession reason and causal derivation are recorded; RESOLVED and DISMISSED exceptions are never changed; capture-time and security exceptions are never superseded; SCHEDULE_CHANGED_AFTER_CAPTURE is never superseded by this mechanism; PRESENCE_NOT_CONFIRMED only when a genuine published cancellation or release removes the original expected responsibility; a late FLAGGED confirmation is never automatic approved fulfilment. Unresolved lifecycle conflicts are escalated.
- **Q5 — Unclassified breaks in unallocated time: approved.** When the ORGANIZATION session revision defines no break classification, the break is neither assumed UNPAID nor deducted: it is recorded in an explicit UNCLASSIFIED bucket, the UNSCHEDULED or AMBIGUOUS interval is preserved, and the review and approval-blocking requirements still apply.
- **Q6 — Narrow policy-change recompute trigger: approved for 4.5B only.** Not added in 4.5A. Before 4.5B, the lock order of policy-writing paths (which take no Person lock today) is reconciled.
- **Q7 — Current assignment dates and status: conditionally approved** as a temporary private-development limitation. The derivation hashes the exact assignment inputs it used; program and position come only from the authoritative context history; missing legacy context is never invented and makes the day UNDERIVABLE; the fields without effective-time history are documented; 4.5B must write recompute requests when they change. Current values are never presented as historically verified, and any case where they would allocate or expose another program's attendance fails safely instead of producing a misleading FULL result.
- **Q8 — Publication warning `ATTENDANCE_EVIDENCE_AFFECTED`: approved for 4.5B only** (occurrence ids as subjects, the existing preview and acknowledgement mechanism, `WARNINGS_UNACKNOWLEDGED` when evidence appears between preview and publication, no Person identities or protected details; the informational `attendanceDaysAffected` count and the web label also 4.5B).
- **Q9 — Attendance read endpoints: approved for 4.5B only** (day detail and self-service, with historical program coverage, age protection, interval clipping and the cross-program aggregate restrictions). No dashboards or timesheet frontend.
- **Q10 — Distinct presence counts: approved.** Expected, CONFIRMED and FLAGGED live-confirmation counts are stored separately; FLAGGED is never counted as CONFIRMED; none means approved fulfilment (4.6); PRESENCE contributes no worked or scheduled TIMED time.
- **Q11 — Derivation states and milliseconds: approved with safeguards.** PHYSICAL_ONLY (physical projection only), FULL (valid complete derivation), PROVISIONAL (valid from closed evidence; an OPEN or UNRESOLVED session prevents finality), UNDERIVABLE (a deterministic input defect; derived values null). Durations are stored in integer milliseconds from actual instants; evidence is never rounded; minutes are always derived from the final union duration, never from rounded fragments. PROVISIONAL and UNDERIVABLE are never approved or payable; an UNDERIVABLE acknowledgement records the failed state, not a calculation; non-sensitive diagnostic codes are exposed; new relevant input reconsiders the day.
- **Required-break rule (clarification): approved.** A break satisfies the session's required unpaid-break minimum only to the extent that it is unpaid under every applicable overlapping allocation. A mixed paid/unpaid break can therefore raise `REQUIRED_BREAK_NOT_TAKEN` (REVIEW), which means the required unpaid break was not satisfied, not that no physical break occurred. No deduction or invented break.
- **4.5A safeguards:** one Person-level serialization point; projection rows and request acknowledgements committed atomically; a newer event is never hidden behind an acknowledged older generation; evidence preserved; the physical-only fallback on a transient failure; UNDERIVABLE for deterministic errors, never an invented zero-minute FULL result; input consistency re-checked before FULL; no Redis, worker or scheduling infrastructure; no foreign key or row lock that recreates a Person-to-duty lock cycle; the 4.4 publication deadlock fixes preserved.

## 0j. Batch 4.5B decisions (2026-11-24)

The Owner approved the Batch 4.5B read-only reconciliation (from `main` `b0f2a89`, tree `7b90e1d`; rahilashraf/iok-hrms#47 merged), approved Q0–Q16 subject to safeguards, and authorized **Batch 4.5B-1 only**. **4.5B-2, 4.6 and later batches are not authorized.** Implementation: BATCH-4.5B1-NOTES.md.

- **Q0 — Split: approved.** **4.5B-1**: lock-order hardening, durable recompute triggers, the publication warning and the impact counts. **4.5B-2**: the attendance read endpoints, historical authorization, clipping and privacy. Each has its own Draft PR, independent review, full verification and merge authorization.
- **Q1 — Superset Person locking: approved.** Before published duty or coverage rows are locked, every known affected Person (original and substitute holders of the touched occurrences) is locked in the approved order, whether or not evidence exists; the NOWAIT backstop is preserved.
- **Q2 — Existing late Person locks: approved, an early gate.** The REASSIGN_COVERAGE target and successor-holder late locks of workforce-impact `apply` are fixed (and Move checked) with deterministic deadlock regressions before the publication integration.
- **Q3 — Policy producer P1: conditionally approved.** The narrow policy producer enqueues without acquiring each affected Person's lock, in the policy transaction, with request-row locking, generations and the input watermark preserving every guarantee, bounded indexed selection and barrier tests in both commit orders; documented as an explicit exception to the producer contract. If P1 cannot be proven safe, stop and escalate (no silent switch to P2 or P3). _Implementation note (finding PB1, BATCH-4.5B1-NOTES §6):_ the request foreign key takes a KEY SHARE lock on each Person; P1 takes these ascending in one statement before any request row (never a serialization lock; it never conflicts with the attendance actors' FOR NO KEY UPDATE).
- **Q4 — Recompute reasons: approved.** `OVERLAP_AUTHORIZED` and `POLICY_CHANGED`, additive; RECALCULATION not reused; every existing reason and guard preserved.
- **Q5 — Overlap effective instants after the Person lock: approved.** Approval and revocation instants are application-clock instants read after the Person lock (consistent with captured evidence), never the transaction start; never retroactive; application/database clock skew recorded as a production limitation.
- **Q6 — W2 warning and token compatibility: approved.** The G7 HMAC over the whole reviewed state is kept (warnings are not excluded). When new attendance evidence changes only the `ATTENDANCE_EVIDENCE_AFFECTED` subjects: `409 WARNINGS_UNACKNOWLEDGED` with the occurrence subjects; any other change: `PUBLICATION_PREVIEW_STALE`. A stale preview or acknowledgement never authorizes publication.
- **Q7 — Warning scope: approved.** Only manual publication requires the attendance acknowledgement; workforce-impact and Move previews get an informational count, no new gate.
- **Q8 — Discard: approved.** No recompute request or warning without a material published change; the stale documentation is corrected.
- **Q9 — Affected-day count: approved.** `attendanceDaysAffected` = distinct evidence-or-projection-bearing Person-days; no assignment-days; excluded from the preview tokens; no identities; started-duty protections unchanged.
- **Q10, Q12, Q13, Q15, Q16 — approved for 4.5B-2 only** (FULL/CLIPPED reads; clipped exceptions; stored values with `recomputePending`; current-coverage age protection; day-detail p95 300 ms). **Q11 — Completed day: approved** (FULL, nothing pending, before the organization's local today; governs the 4.5B-2 aggregate).
- **Q14 — Hash version 1 residual: approved temporarily.** `IOK-ATT-DERIV-1` unchanged; residual N-B1 recorded; a hash-version change needs separate review.
- **M3 (review finding, decided 2026-11-25) — option A approved.** Attendance derivation uses the PUBLISHED responsibility-slot management value, never the working or draft value; corrected within the 4.5B-1 Draft PR (BATCH-4.5B1-SECURITY-REVIEW §6). The Phase 3 counterpart (PB8) and the unpublished-slot case (PB9) were decided separately (below).
- **PB8 (decided 2026-11-26) — approved.** Phase 3 overlap authorization and publish-permission checks evaluate slot management in the state they check: PUBLISHED reads the published revision; POST_PUBLICATION reads the working management of the slots the operation publishes and the published management of all others; WORKING (draft views only) reads the working value. An unpublished management draft never changes effective authorization. Implemented within the 4.5B-1 Draft PR (BATCH-4.5B1-SECURITY-REVIEW §7).
- **PB9 (decided 2026-11-26) — approved: fail closed.** A published duty whose slot has no valid published revision receives neither program- nor organization-managed authorization. The derivation makes such a day UNDERIVABLE (`SLOT_PUBLICATION_INCONSISTENT`). No migration.
- **PB10 (decided 2026-11-26) — option A approved: keep the publication block.** Publishing a slot-management change that would invalidate an existing overlap authorization of an already-published duty stays blocked until appropriate organization-level authorization exists. No warning-only mechanism and no automatic safeguarding exemption.
  - The refusal is transactional (`422 PUBLICATION_BLOCKED`, nothing published or recorded, the published state unchanged) and non-sensitive (it names only the publisher's own slot).
  - **Operational limitation:** a safeguarding promotion of a slot (for example after a minor is assigned) can be blocked until an organization-wide overlap approval is recorded.
  - **Proposed future workflow (not implemented; needs separate approval):** a "safeguarding reclassification queue" for Owner/Admin. It lists blocked promotions with the slot and the count of affected authorizations only, offers one action to record the organization-scope approval (audited, approver ≠ holder), then republishes through the normal preview and token. There is no bypass of the overlap gate.
- **PB11 (decided 2026-11-26) — approved and implemented** (BATCH-4.5B1-SECURITY-REVIEW §8). Changes:
  - **Coverage and workforce-impact management permissions** (`coverage.service.ts` `loadDuty`; `workforce-impact.service.ts` duty and covered-duty checks, REASSIGN_COVERAGE confirm) need organization authority when the working OR the published management is ORGANIZATION. An inconsistent published state (a missing or CANCELLED published revision) fails closed.
  - **The protected-substitute check** (`coverage-substitute.ts`) is independent and stricter: a protected Person may substitute only on a slot that is organization-managed in every applicable state.
  - **Design reading, recorded for the Owner:** a never-published DRAFT slot with no published duty has no published state, so its working management governs. It is not treated as "missing". Failing closed there would stop program managers from managing their own draft slots. A slot's duties cannot move to another slot (database trigger), so the exception cannot be used for a published duty.
- **Never-published slots (decided 2026-11-27) — approved with restrictions.**
  - **The rule:** a slot that has never been published and has no published duties may use its working management for draft-stage management permissions. A missing, cancelled or inconsistent published revision of a slot with published responsibilities continues to fail closed. The exception must not be broadened.
  - **Where it applies today (`9996223`)**, against each restriction:
    - **Published-duty authorization:** not weakened. Any ever-published duty of the slot disables the exception, and the overlap classifier never uses it (an unknown published management permits nothing).
    - **Coverage confirmation and workforce-impact permissions:** not weakened in practice. These operate on published duties and coverage, which disable the exception. On draft duties of a never-published slot they are draft-stage management permissions.
    - **Overlap authorization:** not weakened (the classifier and the publication gate do not use it). Overlap approval keeps its pre-PB11 rule (PB13).
    - **First-publication validation:** not weakened. The publication gate evaluates the post-publication state (POST_PUBLICATION: working for the slots published), independent of the exception.
  - **Protected-Person safeguarding (decided 2026-11-28, option B):** a protected Person may be admitted as a substitute only where the slot has a valid published ORGANIZATION-managed revision (and an ORGANIZATION working management). A never-published ORGANIZATION draft is insufficient. Missing, CANCELLED and inconsistent published revisions are ineligible. The never-published-draft exception applies to ordinary management permissions only. Implemented in `6318a3d` (`slotAdmitsProtectedSql`); BATCH-4.5B1-SECURITY-REVIEW §9.
- **PB13 and PB14 (decided 2026-11-27):** accepted temporarily as documented Low residuals for private development. Not resolved.
- **PB15 (2026-11-27; accepted 2026-11-28 for the private-development gate):** the controlled re-measurement passed 9 of 9 canonical runs on the final executable code (full derivation 54–57/s, backlog recovery 53–59/s; threshold unchanged at ≥ 50/s; LOCAL-VERIFICATION §1.0c). PB15 stays **open as a headroom observation**. The earlier failed measurements are preserved, and the gate must be re-measured on production-like hardware.

## 0k. Batch 4.5B-2 decisions (2026-11-28)

After the read-only 4.5B-2 reconciliation and its correction, the Owner approved OD-1 to OD-10 and five final confirmations, and authorized **Batch 4.5B-2 only** (from `main` `2d23134`, tree `18c6991`; rahilashraf/iok-hrms#48 merged). **4.6 and later batches are not authorized.** Implementation: BATCH-4.5B2-NOTES.md.

- **OD-1 — Historical reads of ended assignments: approved.** An assignment covers an attendance date when it and its engagement were valid on that date (not CANCELLED, `start_date <= date <= end_date`) and the reader holds current applicable authorization. Ended assignments are not reactivated, and ordinary workforce reads do not widen (`openSql`, `assertMayResolve` and the shared coverage helpers are unchanged).
- **OD-2 — ASSIGNED_PEOPLE on the date: approved.** Supervision in effect on the attendance date, through the reader's current linked Person and a current active grant. Supervision that began after the date never counts.
- **OD-3 — Q10 supersedes older descriptions: approved.** CLIPPED readers never receive Person-level totals. The older text of ARCHITECTURE §12, P4-D17 and API-CONTRACTS §6 is corrected.
- **OD-4 — Hidden Person-level exceptions: approved.** NETWORK_UNEXPECTED, UNSCHEDULED_PRESENCE, UNSCHEDULED_ATTENDANCE and AMBIGUOUS_ALLOCATION are hidden from CLIPPED readers. Session-linked exceptions (MISSING_CLOCK_OUT, BREAK_END_MISSING, LONG_SESSION, REQUIRED_BREAK_NOT_TAKEN) appear minimally (type, severity, status; no times or occurrence) only when their session intersects covered time.
- **OD-5 — Transfer day and unreliable context fail closed: approved.** For PROGRAM access, an assignment whose context on the date is not a single reliable, non-reconstructed program is not covered. Ambiguous or unknown time is never placed in `otherAssignmentsMs`.
- **OD-6 — Dates: approved.** Person-day semantics use the session's owner date; assignment-day semantics use the piece's local date, including overnight and DST cases.
- **OD-7 — Stale exceptions: approved.** Exceptions raised by an earlier derivation of the owner day are hidden while the day is not FULL or PROVISIONAL. **R-B2-1** (the derivation leaves them OPEN on UNDERIVABLE and failure-fallback days) stays open as a derivation residual.
- **OD-8 — Day-read performance: approved.** p95 ≤ 300 ms (TEST-AND-ACCEPTANCE-PLAN §5 corrected).
- **OD-9 — No approval fields: approved.** Approval belongs to Batch 4.6.
- **OD-10 — Protected-read audit: approved.** Action `attendance.day.protected_viewed`, written in a separate transaction after the read-only snapshot.

**Final confirmations (implementation authorization):**

1. **FULL eligibility:** FULL only for authorized SELF and ORGANIZATION readers; PROGRAM and ASSIGNED_PEOPLE readers always receive CLIPPED, even with complete assignment coverage.
2. **R-B2-2 accepted temporarily (Low).** On a completed, non-protected day, a `null` aggregate tells a CLIPPED reader that another assignment had unreliable context that day (a one-bit inference). The aggregate is never partial or unreliable and never contains ambiguous time.
3. **Protected reads are audited, SELF included.** An audit failure gives a generic `503` with no attendance data. T2 revalidates the exact route T1 established (SELF stays usable for an eligible Person-day even with no assignment; ORGANIZATION keeps current organization authorization; PROGRAM and ASSIGNED_PEOPLE keep scoped authorization and historical coverage; `workforce.read_minors` stays valid); the recheck never widens the response, and a revocation before the audit transaction completes prevents release. Audit metadata carries no totals, restricted programs or device data.
4. **CANCELLED assignments** never grant historical access or count as reliable time.
5. **Documentation conflicts** are corrected in this batch (ARCHITECTURE §12, P4-D17, API-CONTRACTS §5a/§6, TEST-AND-ACCEPTANCE-PLAN AT42 and §5, PERMISSIONS-AND-SCOPES §3).

## 0l. Batch 4.5B-2 Owner decisions after review (2026-11-29)

After reviewing Draft PR #49 (rahilashraf/iok-hrms#49), the independent review and the verification report, the Owner approved three narrow decisions within the Batch 4.5B-2 scope. The PR stays Draft; a separate squash-merge authorization is required.

- **Decision 1 — L3: approved, hide unauthorized information.** For CLIPPED readers:
  - program identifiers are never exposed outside the reader's authorized program visibility;
  - overlap status or details that reveal an uncovered assignment or another program are never exposed;
  - authorized covered intervals, attributed totals and FULL views are preserved;
  - the redaction is the narrowest consistent with strict contracts, and an unauthorized value is never replaced by a misleading affirmative status.

  **Implementation (BATCH-4.5B2-NOTES §2a):**
  - `assignments[].programId` appears only within the reader's PROGRAM grants, otherwise `null`.
  - `allocations[].overlapStatus` is nullable and withheld unless every overlapping scheduled piece (any date) is covered and every cited authorization has both sides covered.
  - Contiguous pieces of one occurrence are merged when a status is withheld, so split boundaries never reveal an uncovered duty.
  - An UNAUTHORIZED_OVERLAP exception is hidden from a CLIPPED reader unless every overlapped assignment is covered. **This supersedes Q12 for that case.** Hiding rather than showing it without an interval was chosen because a visible exception would itself reveal the uncovered assignment and contradict the withheld status. The Owner may reverse this.
  - The rules apply to every CLIPPED reader (PROGRAM readers had the same exposure).

- **Decision 2 — Protected historical attendance: approved, fail closed.** Historical attendance of an ended assignment does not bypass the current `workforce.read_minors` requirement (Q15). Insufficient current coverage returns the identical generic 404; historical authorization is not widened. Regression test: "Decision 2: an ended assignment of a protected Person…".
- **Decision 3 — L-b: approved, keep conservative suppression.** An unresolved earlier session that prevents reliable completeness keeps `otherAssignmentsMs` `null`. There is no lookback cutoff and no derivation change. **L-b** stays an open Low residual, to be revisited with the future correction workflow.
- **Presence-performance gate:** still FAILED in the development container. No threshold change, waiver or benchmark-only code change; a controlled investigation is required, and escalation if a mandatory gate keeps failing (BATCH-4.5B2-LOCAL-VERIFICATION §3).

## 0m. Batch 4.5B-2 Owner decisions on L3-x, L1-agg and performance (2026-11-29)

The Owner reviewed Draft PR #49 at `0319dec`. The implementation, privacy corrections and independent re-review are accepted for the current private-development stage, **subject to the outstanding performance gates**.

- **L3-x — approved: privacy-first.**
  - For CLIPPED readers, UNAUTHORIZED_OVERLAP exceptions are hidden when the reader cannot see every relevant side of the overlap. No hidden assignment identities, programs, intervals, overlap counts or authorization details are revealed.
  - This is a **read-layer redaction only**: the stored exception and its approval-blocking semantics are unchanged.
- **Batch 4.6 approval-safety requirement (recorded; 4.6 is not implemented):** approval checks must use the complete authorized internal exception state, never the redacted read response. A partially authorized user must not be able to approve a blocked day because a blocking exception was hidden from their view.
- **L1-agg — approved: a narrow exception to L3.**
  - The Q11 aggregate `otherAssignmentsMs` stays, with all its restrictions: completed day, non-protected Person, reliable attribution, nothing pending.
  - It is a single duration only: never other program identifiers, assignment identities, intervals, timestamps, locations, devices or overlap relationships.
  - The inference limitation (R-B2-2, and "non-zero means other scheduled work exists") stays documented.
- **Performance — no waiver.**
  - The canonical presence and derivation gates remain mandatory; the latest run is a failure even though `main` fails similarly.
  - A read-only performance investigation was authorized, with no threshold, fixture, measurement or application-code change. Results: BATCH-4.5B2-LOCAL-VERIFICATION §3.3.

## 0n. Batch 4.5B-2 development-only performance-gate deferral: APPROVED (2026-12-05)

**Status: APPROVED by the Owner on 2026-12-05**, subject to the conditions below. The Owner's words: "This approval is not a waiver or acceptance of the four mandatory performance gates."

- **What it amends:** only §0m's condition "subject to the outstanding performance gates", and only for a development merge of PR #49.
- **What it does not change:**
  - every other part of §0m, including "Performance — no waiver";
  - P4-D26;
  - PERF-TIMING-POLICY §4.1.
- **It does not authorize the merge.** A separate squash-merge authorization is still required.

### Governance basis (why this is a deferral, not a waiver)

**These rules stay binding, and the record must not breach them:**

- **P4-D26:** the performance targets are approved (TEST-AND-ACCEPTANCE-PLAN §3) and block 4.9.
- **§0m:** "Performance — no waiver": the gates remain mandatory.
- **PERF-TIMING-POLICY §4.1:**
  - item 3: a reference-environment run in enforce mode must pass before Owner acceptance of a batch performance gate ("Phase 4.5 acceptance is not waived");
  - item 5: it must also pass before production release.
- **CLAUDE.md:** "Do not make tests artificially pass."

**What the Owner may decide:**

- **Merge approval is the Owner's gate** (ROADMAP gate pattern, item 6).
- **Precedent:** earlier Owner decisions accepted known open items for private development while keeping them mandatory for production:
  - F8 was "accepted for code merge … (not waived)";
  - the tooling-only `effect` residual was "accepted temporarily for private development only" (§0c).

**So:**

- **Permitted:** a decision that authorizes merging for private development while the gates stay **open and mandatory**.
- **Not permitted:**
  - a decision that treats the gates as passed, closes them, changes a threshold, or grants Phase 4.5 performance acceptance;
  - pilot or production readiness, which this record must not imply.
- **This record amends one thing only:** §0m's condition, for merging alone.

### Approved record

> **Owner decision (2026-12-05):** Batch 4.5B-2 performance gates: temporary development acceptance.
>
> 1. **Scope.**
>    - **What it covers:** PR #49 (Batch 4.5B-2 with Batch 4.5P), at the head commit named in the merge authorization.
>    - **What it permits:** squash-merging into `main` for **private development with synthetic data only**, so that dependent development can continue.
>    - **What it does not authorize:** the merge itself. A separate merge authorization is still required.
> 2. **Gates that remain open and mandatory, with unchanged thresholds** (TEST-AND-ACCEPTANCE-PLAN §3, P4-D26):
>    - presence consumer ≥ 50 Person-days/s;
>    - presence lock hold p95 ≤ 15 ms;
>    - full derivation ≥ 50 Person-days/s;
>    - backlog recovery ≥ 50 Person-days/s.
>      None is waived, passed or closed by this decision.
> 3. **Evidence relied on.** LOCAL-VERIFICATION §3.6 and §3.7:
>    - every gate fails on `main` and on PR #49 in the development container;
>    - in paired runs, PR #49 is equal or better on every gate (consumer +31–40 %, derivation +5–11 %, lock hold unchanged);
>    - no measurable regression;
>    - the capture path under the Person lock is unchanged.
>      This container is not a reference environment (PERF-TIMING-POLICY §4).
> 4. **Not accepted by this decision:**
>    - Phase 4.5 performance acceptance;
>    - AT68;
>    - pilot readiness, including any use on real premises or with real people;
>    - production readiness or release.
>      Each still requires the four gates to pass in enforce mode on a documented reference environment (PERF-TIMING-POLICY §4 and §4.1 items 3 and 5), plus the S31-scale attendance run at 4.9.
> 5. **Conditions while the exception is open:**
>    - **(a)** No later change may make any of the four gates measurably worse relative to `main` in a paired local comparison. A batch that touches the capture, presence, derivation or recompute paths must report that comparison.
>    - **(b)** The status line of every later Phase 4 verification report states that these gates are open.
>    - **(c)** No threshold, workload, fixture or measurement is changed to make a gate pass.
>    - **(d)** No real employee or volunteer data and no real premises.
>    - **(e)** Testing spend stays at $0 unless the Owner separately authorizes an exception (R2).
> 6. **Expiry.** The exception ends at whichever comes first:
>    - a passing reference run (the gates close);
>    - any pilot, production or real-data step (the gates must pass first);
>    - Phase 4.9 final acceptance;
>    - revocation by the Owner.
> 7. **Validation route.** One of these, each separately authorized:
>    - R2 (Draft PR #50), if a budget exception is ever granted;
>    - a $0 reference host the Owner already controls, provided it meets PERF-TIMING-POLICY §4: dedicated CPU and storage, recorded hardware, documented PostgreSQL and Node versions, no competing load.
> 8. **Follow-ups recorded** (BATCH-4.5B2-NOTES §8, FU-1 to FU-5): the short-marker test collision, the `minimatch` development advisory, the missing regression tests, the audit-of-refusals product question, and the performance validation itself.
>
> **Approved by:** the Owner, 2026-12-05. This decision is recorded in ROADMAP §3 as production prerequisite **P4-R4**, "Phase 4 performance gates passed on a reference environment", and is not a waiver.

**Recorded on approval (2026-12-05):**

- this section's status is APPROVED;
- ROADMAP §3 has P4-R4;
- BATCH-4.5B2-NOTES 4.5P-R1 and FU-5 reference §0n.

There are no code, threshold, workload, fixture or measurement changes.

**Still pending:**

- performance acceptance of the four gates and Phase 4.5;
- AT68;
- pilot readiness;
- production readiness;
- the S31-scale attendance run (4.9).

**Standing rules:** development continues with synthetic data only, and the additional testing budget stays $0.

**Extended (2026-12-10):** the Owner applied this deferral, with the same conditions, to PR #58 (Batch 4.6-min B); see §0y.

**Amended (Owner, 2026-12-25; DECISIONS.md, "Proportionate, risk-based acceptance").** Items 4 and 6 are amended for the initial operational release only (up to 15 employees and 3 kiosks):

- That release needs P4-R4's **initial-release part**: realistic workloads at the existing thresholds, enforce mode, three consecutive passing runs, one 30-minute sustained run, machine conditions recorded (ROADMAP §3).
- The four gates at their existing workloads, 10 of 10 on a qualified reference environment, and the S31-scale run are P4-R4's **full-scale part**. It is deferred and non-blocking for that release, and is reconsidered on actual growth.
- Neither part is passed. The thresholds and conditions (a)–(e) are unchanged.
- The Owner's MacBook did not qualify as a reference environment on 2026-12-25 (`cpuOutsideFivePercent`; REFERENCE-MACHINE.md §0).

## 0o. Batch 4.6-min design checkpoint decisions (2026-12-06)

The Owner reviewed BATCH-4.6MIN-DESIGN-CHECKPOINT.md and authorized a **staged** implementation. **Batch 4.6-min A only** is authorized now, from `main` `8b9c4a5`, on `feature/phase-4-batch-4.6min-a-exceptions`. Implementation notes: BATCH-4.6MIN-A-NOTES.md.

- **B1: option (b) approved as the architectural direction only.** It is a replacement of the affected derived session, not a full historical rebuild.
  - This is not authorization to change database invariants.
  - **Batch 4.6-min B** must first present a detailed technical design for separate approval. It must cover:
    - immutable source events and replacement sessions;
    - auditability;
    - how the 4.3A guards are kept or safely amended;
    - concurrency, idempotency, recomputation, cache invalidation and rollback (Batch 4.6-min B: there is no read cache; the derivation generation, 4.3B-D7, is the invalidation, bumped in the same transaction);
    - traceability of superseded sessions;
    - effects on capture, manual entry, authorization and performance;
    - migrations and compatibility.
  - Batch B must refuse corrections to OPEN sessions, and changes that create overlaps, cross-date ambiguity or inconsistent history.
  - Event correct and void, the replacement-session mechanism and correction-request acceptance are **Batch B**. They are not implemented in Batch A.
- **D1: approved (the stricter rule).** Resolving, dismissing or bulk-dismissing a Person-level exception needs:
  - `attendance.manage` covering **every assignment of the Person in effect on every affected date**, whatever its engagement type or attendance mode;
  - or ORGANIZATION scope.

  A date with no assignment in effect needs ORGANIZATION scope. Coverage uses the historical program on the date (a transfer day or unknown context is never covered) and the supervision in force on the date, checked against current grants.

- **D2: approved.**
  - The four OD-4 types (NETWORK_UNEXPECTED, UNSCHEDULED_PRESENCE, UNSCHEDULED_ATTENDANCE, AMBIGUOUS_ALLOCATION) are never available to PROGRAM or ASSIGNED_PEOPLE readers.
  - Person-level exceptions are visible to such readers only where covered, minimally, with no times, assignments or program information.
  - Requests that are not authorized get indistinguishable `404`s.
  - `workforce.read_minors` is enforced inside the database query, including counts and paging.
- **D3: approved.** No actor may resolve, dismiss or reopen an exception about their own Person, including through bulk dismiss. The response is `403 SELF_ENTRY`, with no override.
- **D4: approved.** The missing contract details may be documented using the existing conventions, after a security and contract-consistency review:
  - exception detail access;
  - error codes;
  - audit actions;
  - correction-request payloads and validation.

  No unrelated endpoints.

- **D5: approved.**
  - `WRONG_ASSIGNMENT` and `OTHER` can be submitted, withdrawn, listed and rejected. Accepting them is deferred with the correction engine (Batch B or later, separately approved).
  - At most **10** open (SUBMITTED) correction requests per Person. The limit is enforced transactionally and tested under concurrent submission.
- **Split:**
  - **4.6-min A:** exceptions (list, detail, resolve, dismiss, reopen, bulk dismiss); the correction-request schema and migration; create, withdraw, list and reject; the approved authorization, privacy, SoD and audit controls.
  - **4.6-min B:** after its design approval. Residual (B-10, R-4.6B-1): until 4.6B, a back-dated missing punch that precedes later evidence is recoverable only through a correction request, which needs the Person's own web account.
  - **4.6B:** approvals, recalculation preview and commit, and allocation decisions.
- **Testing:** $0. Local and confirmed-free resources only, synthetic data only. Changes affecting measured recomputation need a paired comparison against `main`. The four gates stay open under §0n; they are not waived.
- **Boundaries:**
  - no Batch B implementation, merge or deploy;
  - no change to PR #50;
  - no 4.8, O3 or R2;
  - no paid resources;
  - no production or pilot use;
  - no lowered acceptance standards.

## 0p. Batch 4.6-min A Owner review decisions (2026-12-06)

The Owner reviewed the Batch 4.6-min A report (PR #56) and decided the following. Implementation: BATCH-4.6MIN-A-NOTES.md §7.

1. **MINIMAL timestamps: approved (the stricter reading of D2).** For MINIMAL Person-level exception items, `createdAt` and `updatedAt` stay `null` where they could disclose attendance timing. No other field may carry equivalent timing.
2. **The five interpretations in BATCH-4.6MIN-A-NOTES.md §4 are approved as Owner decisions,** without broadening permissions:
   - program-scoped (SCOPED) items expose no unauthorized details;
   - partial coverage of a Person-level exception gives an indistinguishable `404`;
   - self-action checks precede visibility where the approved contract requires it;
   - PROGRAM and ASSIGNED_PEOPLE readers must name a program to list exceptions;
   - an actor changing an exception also needs the required read coverage.
3. **Historical separation of duties: strengthen D3.** Unlinking an account from a Person must not open a way around the self-action rule. First establish whether link history can be proven from existing data. Do not invent historical associations or silently permit ambiguous actions. If existing data cannot prove the relationship, report the missing data-model requirement and the narrowest safe migration or alternative for separate approval. Add negative tests for historical linkage, relinking, unlinking and concurrent changes.
4. **Protected-Person read audit: objective approved.** Audit successful protected-Person exception queue reads with minimal metadata. Use the existing audit model only if this adds no privacy leak, no material performance change and no unapproved schema change. A new contract, migration or significant architecture change needs a documented design and separate approval.
5. **Performance:** the inconclusive local comparison is accepted **only** for continued private development under §0n. It is not performance acceptance and does not declare the branch equivalent to `main`. The four gates and P4-R4 stay. No pilot or production use. Repeat the paired comparison if security changes affect measured paths. $0.
6. **Boundaries unchanged:** no merge of PR #56 (separate authorization), no deploy, no Batch 4.6-min B, no change to PR #50, no Phase 4.8.

## 0q. PR #56 final Owner security decisions (2026-12-06)

The Owner reviewed the Batch 4.6-min A security report and decided the following. Implementation: BATCH-4.6MIN-A-NOTES.md §8.

1. **Exception identifiers:** random UUIDv4 approved for **newly created** attendance exceptions, subject to a compatibility and security review. Existing ids keep their primary- and foreign-key relations and are not rewritten without a separately approved migration. Historical UUIDv7 rows must not disclose creation times to MINIMAL readers through ids or cursors, and the issue is not to be called fixed while they can. A contract change, migration or opaque-id mechanism stops at a design decision. No new server secret or id-translation architecture. Status: new ids implemented; **historical rows pending the decision in NOTES §8.1 (recommended: the guard migration, option (a)).**
2. **Historical self-action restriction extended to manual attendance entry,** reusing the existing assessment. The restriction preserves organization isolation and authorization and fails closed when history cannot be attributed. Other attendance mutation routes are verified, and unrelated permissions are not changed. Regression tests cover currently linked, formerly linked, relinked, unattributable and concurrent cases. Status: implemented.
3. **Database-maintained link history:** a technical design is to be prepared, with no migration. Status: PR56-LINK-HISTORY-DESIGN.md, awaiting approval.
4. **Unverifiable accounts:** a secure administrative remediation procedure, with no automatic restoration, no discarding, no history rewriting and no unrestricted override. Status: PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md, awaiting approval.
5. **Correction-request protected-read audit:** objective approved after a review of reuse, with minimal metadata. Stop if a schema or broader contract change is needed. Status: implemented with existing infrastructure (one audit action added to the registry, as in §0p item 4).
6. **Testing:** $0. All relevant suites, tests showing that v7 timestamps cannot be recovered through exposed MINIMAL ids or cursors, a paired comparison against `main`, the original thresholds, and the development-only performance deferral (§0p item 5) unchanged; no performance acceptance claimed. Another independent security review.
7. **Delivery:** commit to the PR #56 branch; automatic CI only. No merge, deploy, paid infrastructure, PR #50 change, Batch B or Phase 4.8.

## 0r. PR #56 final security closure (2026-12-06)

The Owner approved two security objectives from the §0q review. Implementation: BATCH-4.6MIN-A-NOTES.md §9.

1. **Kiosk PIN and attendance-number administration (review F2):** prevent self-action bypasses through account unlinking or historical account associations. The administrator routes (`number`, `pin`, `unlock`, `suspend`, `restore`) now refuse an account that is, or was, linked to the Person, or whose link history cannot be verified: `403 SELF_ENTRY`, audited. The same D3 assessment is reused. Recovery is preserved: another administrator handles it, and the Person sets their own PIN through the approved step-up route (PERMISSIONS-AND-SCOPES "PIN issuance to oneself"; 4.2-Q3). This enforces an approved contract, so no contract conflict was found. Status: implemented.
2. **Correction-request rejection (review F5):** when the rejected request's Person is age-protected today, one minimal `attendance.correction_request.protected_viewed` row (`operation: "reject"`) is written in the rejection's transaction, separately from the unchanged `rejected` row. If it cannot be written, the rejection rolls back with a generic `503`. No migration. Status: implemented.
3. **Testing and delivery:** $0, automatic CI only, the performance gates and deferral unchanged. No merge, deploy, PR #50 change, Batch B or Phase 4.8.

## 0s. PR #56 historical exception identifiers: guard-migration design (2026-12-07)

The Owner approved preparing the narrowest safe guard-migration design for the historical UUIDv7 exception identifiers, but **not** implementing an unreviewed migration. Design: PR56-EXCEPTION-ID-GUARD-DESIGN.md (validated as an uncommitted local prototype only; independent review F1–F13 addressed).

- **Finding:** no deployed database exists, so no historical v7 row has to be kept. A migration that refuses any non-v4 exception id and adds a permanent `attendance_exceptions_id_check` constraint closes the issue without rewriting any id, contract or audit record.
- **Owner decision (2026-12-07): APPROVED, option (i).** Implement the guard migration in PR #56 before merge, limited to the documented design. Not broadened to other tables or identifier types. No id, audit subject, JSON reference or historical record is rewritten. Person ids are not changed (the `personId` observation is acknowledged and outside this batch).
- **Operational rules approved:**
  - disposable development databases with incompatible ids may be recreated;
  - any database with retained data and incompatible ids fails closed and is an incident;
  - retained records are never modified or deleted automatically;
  - never `prisma migrate resolve --applied` for this migration;
  - the recovery process is documented (DEPLOYMENT.md §4);
  - the constraint is verified directly in PostgreSQL (`apps/api/prisma/checks/attendance-exception-id-guard.sql`, checklist D-15), not only through Prisma;
  - code that generates UUIDv7 exception ids must not run against a migrated database;
  - before deployment, the operator verifies application compatibility and the actual database state.
  - **No deployment is authorized.**
- **Required:** the regression tests in the approval, an independent review, the full verification suite, and paired performance comparisons where measured paths change, at $0.
- **Status: implemented on the PR #56 branch** (`20261207120000_attendance_exception_id_check`; BATCH-4.6MIN-A-NOTES §10). Not merged, applied anywhere outside disposable test databases, or deployed.
  - Once applied, the guard ensures that a migrated database holds, and accepts, only random UUIDv4 exception ids, so MINIMAL ids and cursors carry no creation time. A database holding incompatible ids cannot be migrated.
  - Ids already copied outside the database (exports, logs, client caches) are not affected by any migration. None exist beyond development, because nothing has been deployed.
- **Design-stage record:** the decision requested was (1) approve or reject design §5 and choose (i) or (ii); (2) confirm the operational rules; (3) note the `personId` observation. All three are answered above.

## 0t. Batch 4.6-min B Owner decisions on the final design (2026-12-08)

The Owner reviewed BATCH-4.6MIN-B-DESIGN.md §12 (final design and security review, §12.8 and §12.9, prototype v6.4 and the independent reviews). The recommended directions in §12.8 are **approved for D-1 to D-13 and D-15 to D-19**, with the qualifications below. The exact technical qualifications in §12.8 are kept as written there. Full record: BATCH-4.6MIN-B-DESIGN.md §12.11.

- **D-14 is not approved.** This is **not** authorization to implement Batch B. Batch B implementation needs separate Owner authorization.
- **D-1: approved, (a), with safeguards.** An accepted MISSING_PUNCH CLOCK_OUT may close an abandoned UNRESOLVED session before later evidence only with:
  - the proposed transaction-marker safeguard (the `SESSION_UNRESOLVED` marker rule, N8-2);
  - proper historical evidence checks.
- **D-2: approved.** For Batch B, `MISSING_CLOCK_OUT` is resolved only through accepted correction requests. An administrator's manual CLOCK_OUT keeps 4.3B-D2 until 4.6B.
- **D-3:** new `409 CORRECTION_REQUEST_STALE`. **D-4:** include `GET /attendance/people/:personId/events` with A18. **D-5:** the residual is accepted and recorded as R-4.6B-1. **D-6:** a `LAST_CORRECTION` revert counts as changed evidence. **D-7:** confirmed. **D-8:** new `409 ATTENDANCE_OVERLAP`. **D-10:** B13-5 role separation is a production prerequisite for Batch B (an operational step). **D-11:** accepted, code `CORRECTION_OUT_OF_RANGE`. **D-12:** enqueue the chain event's recording date. **D-17:** re-raise after a dismissal.
- **D-9: kiosk capture ordering stays unchanged.** K-B needs separate authorization.
- **D-13: A1–A32 approved as the intended Batch B contract amendments**, contingent on implementing their verified safeguards. They are **not applied** to the contract documents before their implementation.
- **D-15: approved, (a).** Voiding a CLOCK_IN with no replacement must atomically void the relevant break pairs in the same transaction. No live orphaned break evidence may remain unflagged.
- **D-16: conditional.** All existing legitimate MANUAL event flows must be verified before database-level self-entry enforcement is chosen. If compatibility cannot be demonstrated, the specific conflict returns to the Owner for approval.
- **D-18: approved.** Orphan evidence is preserved. When an orphan crosses a date boundary, the required new exception identity (new root:head key) is enforced.
- **D-19: approved as a separate database-function security-hardening batch before Batch B**, independent of Batch 4.6-min B. Its scope is §0u.
- **Pending implementation verification:** B-19's database rule, D-15, D-16, D-18 and the other database rules not yet prototyped (§12.9) stay explicitly pending. They must be implemented and verified before any Batch B PR is ready.
- **Boundaries:** no Batch B implementation, merge or deploy; no change to PR #50; no 4.8; $0 testing; the four gates and P4-R4 stay open under §0n.

## 0u. Database-function search_path hardening batch: AUTHORIZED (2026-12-08)

Under D-19 (§0t) the Owner authorized a **narrowly scoped database-function hardening batch**, independent of Batch 4.6-min B and before it. Its purpose is to ensure that existing PostgreSQL guard functions cannot silently lose their intended `search_path` protection when recreated. Implementation record: `docs/phase-4/DB-FUNCTION-HARDENING-NOTES.md` on its own branch and Draft PR.

- **Scope:**
  1. verify current `main` and its merged migrations;
  2. inventory the application-owned functions and their `search_path` configuration;
  3. an additive migration that explicitly pins the approved `search_path` on the required existing functions;
  4. preserve each function's behaviour, signature, privileges and integrity checks;
  5. a read-only database assertion that detects application functions missing the pin;
  6. the assertion runs automatically in the migration and database verification tests;
  7. a test that `CREATE OR REPLACE` of a pinned function without the pin is detected;
  8. fresh deployment and upgrade of a populated synthetic database are tested;
  9. a review of function ownership, `SECURITY DEFINER`, schema qualification and privilege escalation.
- **Out of scope unless separately authorized:** revoking TEMP from the runtime role and broader role separation (B13-5); the Batch B prototype and its session-replacement guards.
- **Required:** an independent security review, with blocking findings resolved; migration, unit, integration, regression, applicable browser tests, dependency audit and a full-history secret scan; paired performance comparisons if measured paths change. $0. The four gates and P4-R4 stay open under §0n.
- **Delivery:** one Draft PR from the verified latest `main`. No merge, deploy, change to PR #50, Batch B implementation or 4.8.

## 0v. Batch 4.6-min B final implementation-readiness gate (2026-12-09)

The Owner authorized only the readiness checkpoint: verification, prototype tests, a security review and documentation. **D-14 is not approved, and no implementation is authorized.** The full record is BATCH-4.6MIN-B-DESIGN §13 (on the design branch).

- **Baseline:** `main` is `b9287d1` (rahilashraf/iok-hrms#57 merged). Its automatic post-merge CI succeeded on every job. Every prototype function is pinned and complies with the merged closing assertion.
- **D-16:** compatible. No legitimate MANUAL flow on `main` records clock or break evidence with the Person's own account. Option (a) was prototyped, with no regression failure. **Recommended: adopt (a).**
- **Prototyped and tested (v7.4, synthetic data, disposable databases, not committed):**
  - B-19, D-15 (a) and D-18 (i) and (ii);
  - N7-6, the transaction-bound markers, and function pins with drift detection.
  - Results: 63 scenarios, 5 savepoint cases, 20 review-finding cases, 7 concurrency cases and 8 D-16 cases.
  - The attendance and kiosk regressions and the full integration suite show no genuine failure besides R-1's strict variant. Drift, fixture-shape and pre-existing environment failures are classified separately.
- **Review:** three independent review passes. Every Critical, High and Medium finding is fixed in the prototype, among them:
  - F1, a savepoint bypass;
  - F2, a transient unlink, which also affects `main`;
  - F3;
  - F4-b;
  - N1 and N1-b, the durability of the B-19 resolution.

  The v7.4 fix for N1-b still needs an independent check.

- **Open decisions (blocking D-14):**
  - **R-1: B-19 scope against the approved 4.6A reviewer RESOLVE.** Recommended: (a) the positive rule only, with no approved behaviour removed.
  - **R-2: D-18 (i) under D-15 (a)** needs the CLOCK_IN void and the recovery in one transaction. Recommended: (a) a combined acceptance option.
  - **R-3: include the review hardening in Batch B.** That is F2's link history and F4/N1/N2's exception and id rules, which alter the merged 4.6A guard and add triggers on `users` and `persons` and a column on `audit_events`. Recommended: include.
- **Recommendation:** NO-GO for D-14 until R-1 to R-3 are decided. Then GO on the conditions in BATCH-4.6MIN-B-DESIGN §13.11.
- **Not complete:** B13-5 role separation, which remains a separate production prerequisite (D-10), and P4-R4. The four performance gates are unchanged.
- **Boundaries:** no implementation PR, merge or deploy; no change to PR #50; no 4.8; $0.

## 0w. Batch 4.6-min B Owner decisions on the readiness gate (2026-12-09)

The Owner reviewed the v7.4 readiness checkpoint (§0v; BATCH-4.6MIN-B-DESIGN §13) and approved the following **design decisions**. **D-14 is not approved: implementation is not authorized.** The full specification is BATCH-4.6MIN-B-DESIGN §14.

- **R-1: approved, (a).** The positive B-19 rule is kept, and the approved 4.6A reviewer resolution is not prohibited.
  - Administrative resolution of an exception stays distinct from an accepted correction request that repairs attendance evidence.
  - Administrative resolution never fabricates an attendance event, never closes an unresolved session, and never bypasses the existing authorization and audit controls.
  - An UNRESOLVED session stays unresolved whatever its exceptions say, including for 4.6B approvals. The strict variant is not adopted.
- **R-2: approved, (a).** Batch B adds the minimum combined operation, the optional `voidClockIn` on `POST /attendance/correction-requests/:id/accept`, that atomically voids the superseded CLOCK_IN and accepts the MISSING_PUNCH CLOCK_IN recovery. The operation:
  - preserves the valid break pairs and their paid or unpaid classification;
  - never increases worked time by discarding recorded unpaid breaks;
  - is fully transactional and preserves immutable history;
  - uses the existing approval authorization, separation of duties and historical account-link safeguards;
  - prevents duplicate sessions and breaks, and rolls back completely on failure.

  The exact contract is specified before coding (§14.3). Two fail-closed details are proposed for confirmation with D-14 (§14.8):
  - **C-1:** refuse when the policy revisions differ;
  - **C-2:** refuse a standalone recovery after a pair-voiding void.

- **R-3: approved.** The v7.4 integrity and security safeguards are included in Batch B: the amended attendance guards, the account-link history, `users.id` and `persons.id` immutability, and transaction-bound audit integrity. The Owner's requirements apply (mapped in §14.4):
  1. preserve the Phase 1–4.6A workflows;
  2. never rewrite link evidence;
  3. account for pre-existing links, through an audit backfill;
  4. fail closed when history is unverifiable;
  5. preserve authorization and protected-Person privacy;
  6. document migration safety and rollback;
  7. make no unrelated workforce or authentication changes.
- **D-16: approved, (a).** The database prohibits MANUAL clock or break evidence recorded by an account that is or was linked to the Person. Future volunteer and self-service workflows must respect this invariant unless separately redesigned and approved.
- **Required independent verification of the final implementation:**
  - the v7.4 N1-b fix;
  - the savepoint and transaction markers;
  - the transient-unlink fix;
  - the positive B-19 rule with the existing reviewer resolution;
  - the combined operation;
  - unpaid-break preservation;
  - cross-midnight recovery;
  - link-history integrity;
  - function `search_path` protection;
  - existing application compatibility (§14.7).

  Obsolete synthetic fixtures are corrected without weakening valid assertions. All final suites must pass on the committed implementation, and prototype-specific failures are not accepted as final results.

- **Unchanged:** the four Phase 4 performance gates and P4-R4 stay open, with their thresholds unchanged. B13-5 role separation remains a separate production prerequisite (D-10).
- **Boundaries:** documentation only; no merge, deploy, change to PR #50 or 4.8; $0.

## 0x. Batch 4.6-min B implementation: AUTHORIZED (2026-12-09)

The Owner reviewed the final design (BATCH-4.6MIN-B-DESIGN §14, the R-1, R-2 and R-3 decisions and the combined void-and-recovery contract) and **approved C-1, C-2 and D-14**. This authorized implementation within the approved scope. **It did not authorize merging or deploying.**

- **C-1: approved.** The combined void-and-recovery refuses with `409 ATTENDANCE_POLICY_CHANGED` when the policy revisions that determine break classification differ between the original and the replacement session.
  - Paid and unpaid breaks are never reclassified automatically.
  - On failure, the original evidence is preserved and the correction request stays in its existing state.
- **C-2: approved.** A standalone missing-punch recovery is refused with `409 RECOVERY_BREAKS_VOIDED` when an earlier standalone CLOCK_IN void already voided the associated break pairs.
  - Unpaid breaks are never silently removed, and worked time is never overstated.
  - The discrepancy, and its visibility to reviewers, is preserved for future authorized remediation.
- **D-14: approved**, limited to the scope in BATCH-4.6MIN-B-DESIGN §14 and the earlier sections that govern it:
  - correction and void;
  - immutable replacement sessions and break reconstruction;
  - acceptance of the approved request types and the combined recovery;
  - B-19 with R-1 compatibility;
  - D-15, D-16 and D-18;
  - the account-link history and its audited backfill;
  - the v7.4 integrity safeguards;
  - the audit events, recompute requests, contracts and error codes;
  - amendments A1–A32.
- **Delivery:** a dedicated Draft PR from verified `main` `b9287d1` (rahilashraf/iok-hrms#58). It required independent security review, the full verification list, paired performance comparisons and passing CI. The implementation record is BATCH-4.6MIN-B-NOTES.md.
- **Boundaries:**
  - no merge without separate Owner authorization;
  - no deployment, and no migration on any deployed database;
  - no change to PR #50;
  - no 4.6B beyond this minimum scope, no 4.8 and no Phase 5;
  - $0 testing and synthetic data only;
  - no threshold change.

  B13-5 role separation remains a production prerequisite (D-10). The four gates and P4-R4 stay open.

## 0y. PR #58 (Batch 4.6-min B) pre-merge Owner decisions (2026-12-10)

The Owner reviewed PR #58 and its final pre-merge assessment (BATCH-4.6MIN-B-NOTES §4 and §5).

- **Residuals accepted for development only:** the documented development-only residuals in BATCH-4.6MIN-B-NOTES §5. The existing safeguards and production prerequisites are unchanged.
- **Interpretations 14–18 confirmed** (notes §4):
  - historical self-link checks that read the database link history;
  - authorization of corrected and received dates in the events read;
  - Person-keyed protected-Person auditing on correct and void;
  - re-authorization of idempotent replays.
- **Strict, fail-closed recorded-date authorization in the events read: confirmed for development.** Its usability is to be revisited in Phase 4.8 **without weakening authorization**.
- **Performance:** the §0n development-only deferral is **applied to PR #58** under the same conditions.
  - The observed write-path overhead is recorded in BATCH-4.6MIN-B-NOTES §5: kiosk capture actions about 1–3 ms slower at p50, about 4–8%.
  - The four mandatory performance gates and P4-R4 remain open. They are required before any real-data pilot or production use.
    - _Amended 2026-12-25 (DECISIONS.md, "Proportionate, risk-based acceptance"): the initial operational release needs only the initial-release part of P4-R4; the four gates at their existing workloads are deferred, non-blocking full-scale work, still Open (MVP-ACCEPTANCE-AND-GATE-PLAN §5.6)._
  - No threshold is waived or changed.
- **Tracked security follow-ups (unresolved; not closed or waived by this decision):**

  | ID       | Item                                                                                                       | Status                                                                                                                   |
  | -------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
  | 4.6B-TF1 | Manual entry (`POST /attendance/events`): Person-keyed protected-view auditing for an age-protected Person | Closed by Owner decision 2026-12-25 (§0ao; PR #74)                                                                       |
  | 4.6B-TF2 | Manual entry: re-authorization of an idempotent replay                                                     | Closed by Owner decision 2026-12-25 (§0ao; PR #74)                                                                       |
  | 4.6B-TF3 | B13-5 database role separation (D-10; a production prerequisite)                                           | Open (three residuals accepted 2026-12-25, §0ao; PR #83 merged `f1b3754`; D-14 on the deployment outstanding)            |
  | 4.6B-TF4 | Database-level protection of exception reopening (review I2; enforced by the API only today)               | Deferred by Owner decision 2026-12-25 (§0ao); API enforcement retained; residual risk recorded                           |
  | 4.6B-TF5 | Historical-link remediation for unattributable records (PR56-UNVERIFIABLE-ACCOUNT-REMEDIATION.md)          | Procedure approved 2026-12-25 (§0ao); not applicable to the fresh production database                                    |
  | 4.6B-TF6 | Migration rehearsal at production scale on a restored backup (DEPLOYMENT §4)                               | Dispositioned for the initial deployment by option A, 2026-12-25 (§0ao); required for every later migration on real data |

  Closing or waiving any of them needs an explicit Owner decision. TF3 and TF6 are prerequisites for attendance production (ROADMAP §3, P4-R5).

  **TF3 residual decisions (Owner, 2026-12-25; merged in PR #83 (`f1b3754`); TF3 and B13-5 remain Open until Owner acceptance):** R-TF3-1 option B and the Owner's instruction that no guard bypass be accepted: migration `20261225120000_guard_flag_hardening` closes all four `iok.*` guard bypasses (the migration-only `iok.allow_system_role_change` and `iok.allow_organization_settings_change` count only for the owner of the guarded table; the trigger-set `iok.assignment_context_writer` and `iok.attendance_approval_invalidation` count only inside their trigger chain or for the owner). R-TF3-2: TEMPORARY revoked from `PUBLIC`, `iok_app` and `iok_owner`. R-TF3-3 option A: the runtime isolation proof is recorded, but the remaining migration-credential exposures are **not accepted** and stay an open blocker with options M1–M4 (SECURITY-OPERATIONS "Migration credential isolation"). Role presets of ordinary settings and a self password change by `iok_app` (availability, not guard bypass) are open for decision (SECURITY-OPERATIONS "Database roles"). _(Superseded by the Owner decisions below.)_

  **TF3 follow-up decisions (Owner, 2026-12-25; merged in PR #83 (`f1b3754`); nothing provisioned or deployed; TF3 and B13-5 remain Open until verified on the deployment (D-14)):**
  - **R-TF3-3: separate run-to-completion migration job; owner login only in release windows.** Implemented as a `migrate` Railway service (restart policy Never, no cron, deployed by hand before `api`, Completed then removed): the only holder of `MIGRATION_DATABASE_URL`, and only during a window. `api` has no owner credential, no pre-deploy command, and refuses to start if `MIGRATION_DATABASE_URL` is present. `iok_owner` is created `NOLOGIN` without a password; the Railway `postgres` superuser opens a window (`\password`, then `apps/api/prisma/roles/owner-login.sql` `window=open`: `LOGIN VALID UNTIL` now + 120 minutes by default) and closes it (`NOLOGIN`, `PASSWORD NULL`, sessions ended); the role script and D-14 fail while the owner can still sign in. A separate administrator role was rejected (it needs a membership in `iok_owner`, which the role script refuses). **Verified locally** (`scripts/database-roles-rehearsal.sh`, PostgreSQL 17, exit 0): owner refused outside the window; runtime role cannot open it or set the owner's password; owner cannot extend it; the administrator opens it; pre-release `pg_dump`, `prisma migrate deploy`, a synthetic next migration, the runtime narrowing and `migrate status` run as the owner; close; the window's password refused; the role script converges, and detects an owner left `LOGIN` or a window that only expired; runtime role unaffected at every step. **Railway facts** (cited, with assumptions marked) in SECURITY-OPERATIONS "Migration credential isolation": build time (Railpack passes service variables to the build, so the owner URL is exposed to `migrate`'s build inside the window; a Dockerfile builder (V2) would remove that, not implemented), ordering (manual: GitHub deploys are not ordered), lifecycle and cost (builds free; about $0.001–$0.003 of compute per release by the published rates; $0 between releases; within Hobby's included usage and Option D's limits). **Still open:** verification on Railway (D-14 with the window closed), and the optional two-person rule for opening the window (an operational policy for the Owner; not adopted).
  - **S4: isolation pinned; password-change residual accepted with verified detection and recovery.** The API sends `-c default_transaction_isolation=read\ committed` on every connection (Prisma pool and job leader; `apps/api/src/prisma/session-options.ts`) and refuses a `DATABASE_URL` with an `options` parameter. Verified: `guard-flag-hardening.int-spec.ts` (a preset made with the runtime credential: plain client `serializable`, the API's `PrismaService` transaction `read committed`) and the rehearsal. **Residual accepted by the Owner:** the runtime role can preset other ordinary settings and change its own password. Detection and recovery verified locally: a preset is shown by the D-14 `pg_db_role_setting` query and stops the role script; the administrator's `ALTER ROLE iok_app RESET ALL` recovers. A changed password makes new connections fail (`password authentication failed`) and the API's readiness check false (integration test with `PrismaDatabaseProbe`); an administrator password reset plus a `DATABASE_URL` update restores it (readiness true). On Railway the detection relies on the continuous health check and crash notifications (documented, not exercised).
  - **N8: `CONNECT` revoked from `PUBLIC` on the application database.** The role script revokes it and checks that `PUBLIC` has none and both roles have their own grant (explicit grants of other roles are kept; superusers bypass it). Verified locally: a role without a grant is refused; API connections, migrations, the job's narrowing, backup (`pg_dump` as the owner), restore and ownership transfer (administrator) and the rehearsal all pass. Not covered (not part of the decision): `CONNECT` on the `postgres` maintenance database; a future provider read-only user would need its own grant.

  _Amended 2026-12-25 (§0ao): status column updated with the Owner's decisions. P4-R5 stays Open until TF3 is complete._

- **Documentation:** the approved design (BATCH-4.6MIN-B-DESIGN.md) and §0t–§0w are brought into PR #58 from the design branch, so they are in the merged history.
- **Not authorized by this decision:** the merge. A separate squash-merge approval is required. Also not authorized: deployment, any change to PR #50, or any further batch. The testing budget stays at $0.

## 0z. Phase 4.6B implementation: Owner approval (2026-12-13)

The Owner reviewed the 4.6B readiness report and approved implementation in two pull requests. **Only PR-1 (attendance approvals) is authorized to begin;** PR-2 starts only after PR-1 is reviewed and the Owner explicitly authorizes continuing.

- **D-1 (PR-2, policy recalculation): approved with conditions.**
  - Only the next revision of an eligible policy that has no later revision.
  - Effective date at most 62 days in the past.
  - At most 500 affected Person-days (provisional, pending performance verification).
  - No change to historical session-rule fields or evidence; bindings stay prospective only.
  - The preview detects stale policy, evidence and affected-day state; otherwise fail closed and report the blocker.
- **D-2: approved.** Allocation decisions and AT85 are deferred to a separately authorized **Phase 4.6C**, recorded as a **mandatory outstanding dependency for full Phase 4 acceptance** (ROADMAP §3). 4.6B does not imply that UNSCHEDULED or AMBIGUOUS time is resolved.
- **D-3: approved.** Separation of duties covers MANUAL, CORRECTION and VOID actors, including correction-request deciders; historical and unverifiable self-link restrictions apply; an ORGANIZATION override needs the authorized permission and an audited reason; never self-approval through an override.
- **D-4: approved.** A blocked approval discloses only exception identifiers the caller is independently authorized to view; never counts, protected details or the existence of hidden exceptions through error differences.
- **Additional defaults approved:** a hash change invalidates APPROVED and REJECTED decisions; reopen moves APPROVED or REJECTED to PENDING; rejection enforces the historical self rule and separation of duties applies to approval; 4.6B is API-only.
- **Verification:** existing thresholds and mandatory checks unchanged; local verification and automatic CI; an independent security review of the actual changes (Critical, High and Medium findings fixed before merge readiness); targeted performance diagnostics against the baseline, especially approval-invalidation overhead in the derivation consumer; performance gates are not weakened or closed without reference-hardware evidence; synthetic data only.
- **Unchanged:** the repository stays public; testing expenditure $0; no deployment; no manual GitHub Actions runs; no merge without separate approval; PR #50 unchanged; TF1–TF6, P4-R4, P4-R5, B13-5 and the four mandatory performance gates stay open; 4.6C and 4.8 not begun.
- **Record:** BATCH-4.6B-NOTES.md.

## 0aa. PR #60 final acceptance: Owner decisions (2026-12-14)

The Owner reviewed the PR-1 report (PR #60) and decided:

1. **D-4, narrow exception: accepted.** A blocked response can indirectly reveal that an undisclosed blocking condition exists. Hidden exception identifiers, counts, ownership and details are never revealed. This is an explicit, narrow exception to the §0z D-4 wording ("never ... the existence of hidden exceptions through error differences"); it covers only `BLOCKING_EXCEPTIONS` with an empty or partial `exceptionIds` and the list's `settled: false`.
2. **D-3 author set: confirmed.** MANUAL, CORRECTION and VOID evidence actors. Resolving or dismissing an exception, or rejecting a correction request, without changing evidence does not by itself create authorship. Verified (and tested) that these actions cannot bypass an invalidation or conflict rule: they are status-only writes; every decision re-checks blockers, and a reopened blocker invalidates; accepting a request makes the decider an author and invalidates through recomputation.
3. **Volunteer assignments: `NOT_FOUND`.** A decision on a volunteer assignment-day returns the same per-item `NOT_FOUND` and audit as a day that does not exist (the previously approved indistinguishable response). The database guard's independent volunteer refusal is unchanged.
4. **Database override: API-only, recorded.** Scope coverage and the ORGANIZATION override authority are enforced at every application entry point (approve and reject decide through one path; an idempotent replay writes nothing and re-checks current coverage, age protection, self links and disclosed exception visibility; reopen requires ORGANIZATION `attendance.reopen`). The database does not enforce them; the residual direct-SQL risk is recorded under **B13-5** and the production database-role-separation gate. No database-level enforcement is claimed.
5. **Pending recomputation: not settled.** A previously approved assignment-day whose Person-day has a pending recompute request is not eligible for downstream final approval (4.9) or payroll consumption (Phase 6), even though its stored approval row says APPROVED. Only a _settled_ day (APPROVED, current FULL hash and version, no pending recompute, no open blocking exception) may be consumed. The list exposes `recomputePending` and `settled`; a repeated decision returns `ATTENDANCE_RECOMPUTE_PENDING`, never `ALREADY_*`.

- **Unchanged:** PR #60 is not merged; PR-2 not begun; no deployment; no manual GitHub Actions runs; repository public; $0 testing; PR #50, TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates unchanged.
- **Record:** BATCH-4.6B-NOTES.md (§2 "Settled", §3, R1, R3, R4, R6, R7, R9); API-CONTRACTS §9, §11.

## 0ab. Phase 4.6B PR-2 (policy recalculation): AUTHORIZED (2026-12-15)

The Owner authorized PR-2 after PR #60 merged (main `71d5868`, post-merge CI passed): recalculation preview and commit, the retroactive revision under the D-1 constraints (§0z), preview token and staleness verification, recalculation records and audit events, transactional recompute requests, approval invalidation through the existing derivation, idempotent retries, authorization, MFA and protected-Person privacy, limits, refusals and concurrency controls. No earlier architecture decision is reopened.

- **Implementation choices (within D-1, recorded for review):**
  - One recalculation at a time across the organization (`409 RECALCULATION_BUSY`).
  - The commit is all-or-nothing in one transaction (not chunked per Person-day as the earlier POLICY §6 draft proposed): it writes only the revision, ≤ 500 queue rows, the record and audit rows; the re-derivation itself stays with the existing consumer.
  - Staleness is fail-closed and broad: any change to the policy, its bindings, any revision or binding in the organization, the time zone, the organization date, the candidate set, or any candidate's evidence, derived results, decisions, pending requests or exceptions refuses the commit. A concurrent write that adds a candidate Person-day (for example a correction whose recompute dates include a new day) also refuses it.
  - A second commit of a committed preview is `409 CONFLICT` (the policy version moved on); no duplicate revision is possible.
  - Every retroactive revision changes the derivation hash of every assignment-day it governs (the hash includes revision ids), so their APPROVED and REJECTED decisions return to PENDING after re-derivation, even where the rule change has no numeric effect. The preview reports how many.
- **Flagged for Owner decision (review I1), implemented fail-closed; decided in §0ac (a recalculation cannot change the mode):** D-1 forbids changing session-rule fields and evidence but does not say whether a recalculation may change the attendance **mode** (TIMED, PRESENCE, NONE). A mode change would re-interpret recorded sessions and confirmations without changing them. Until the Owner decides, a recalculation must keep the mode of the revision it follows (`409 RECALCULATION_NOT_ELIGIBLE`; also refused by the database guard). Allowing it later needs a forward migration and an Owner decision.
- **Database backstop:** a revision effective on or before the date of any recorded attendance event needs a recalculation record created in the same transaction; the record must belong to the policy's latest revision, created in that transaction, with unchanged session rules and mode, and list exactly the Person-days it states, each with a pending recompute request; records are immutable. The completeness of the listed set is API-only. **API-only (B13-5 residual):** the 62-day bound against the real date, ORGANIZATION authority, MFA, the token and the 500 limit's candidate computation.
- **Unchanged:** repository public; $0 testing; no deployment; no manual GitHub Actions runs; no merge without separate Owner approval; PR #50 unchanged; 4.6C and 4.8 not begun; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open. The 500 Person-day limit stays **provisional**: the development-machine measurements in BATCH-4.6B-PR2-NOTES §6 are not reference-hardware evidence.
- **Record:** BATCH-4.6B-PR2-NOTES.md; API-CONTRACTS §10.1; ATTENDANCE-POLICY-ENGINE §6.

## 0ac. Phase 4.6C PR-1 (allocation decisions, API only): AUTHORIZED (2026-12-16), MERGED (PR #62)

The Owner authorized PR-1 after PR #61 merged (main `174804c`) and approved the readiness defaults C1–C5 without change:

- **C1 (authorship and self-links):** anyone who records an allocation decision is an attendance evidence author for every Person-day the decision touches; approving such a day needs the ORGANIZATION separation-of-duties override with a recorded reason (P4-D28, D-3). Historical and unverifiable self-links fail closed. Self-approval is never permitted, including with an override; an account linked to the Person now, earlier or unattributably can never record a decision for that Person.
- **C2 (historical window):** owner dates up to **62 days** before the organization's today, the boundary included; future owner dates are refused. Out-of-range requests return `409 CORRECTION_OUT_OF_RANGE`. The database enforces the window against the decision's `decided_at`, which the API supplies (no trusted database clock); a direct-SQL writer could choose `decided_at` (B13-5 residual, below).
- **C3 (volunteers):** volunteer assignments cannot receive allocation decisions in Phase 4.6C; volunteer attendance integration stays with Phase 5. Every refusal of a target is the same generic `409 ALLOCATION_NOT_APPLICABLE` (volunteer, foreign, unknown, not in effect, not TIMED), so a refusal reveals nothing about an assignment the caller may not see.
- **C4 (breaks):** break time inside allocated time follows the **target assignment's** resolved attendance policy (the approved resolution order); with no classification it stays UNCLASSIFIED. Never assumed unpaid, never guessed.
- **C5 (scope of a decision):** `WRONG_ASSIGNMENT` correction-request acceptance stays refused, and exception resolve still refuses `allocateToAssignmentId`. Decisions apply only to eligible UNSCHEDULED or AMBIGUOUS time; scheduled time is never re-attributed through this endpoint.
- **Recorded Owner decision (PR #61 merge review; review I1 of §0ab):** a retroactive policy recalculation **cannot change the attendance mode** (TIMED, PRESENCE, NONE). The fail-closed implementation of §0ab is now the decided rule; it is not reopened.
- **Implementation choices (within C1–C5, recorded for review):**
  - **ORGANIZATION scope only.** Recording needs ORGANIZATION `attendance.manage`; the history read needs ORGANIZATION `attendance.read`. The Person-day hash a decision binds to, and the unscheduled and ambiguous time it decides, are FULL-only (Q10, OD-4): a PROGRAM-scoped reader only ever sees the clipped view, so it cannot see what it would decide. Program-scoped callers get `403 FORBIDDEN` (audited), never protected cross-program information. Widening this later needs an Owner decision.
  - **Append-only with supersession.** A decision names one Person, one exact interval and one target assignment. A later decision for the exact same interval supersedes it (one successor at most); `assignmentId: null` revokes. Superseded and revoking decisions stay readable in the history.
  - **Eligible throughout (fail closed).** A current decision applies only if its target can receive timed time at every instant of the interval (ACTIVE, in effect, non-volunteer, TIMED policy, known context). Otherwise none of it applies; the time stays UNSCHEDULED or AMBIGUOUS and is flagged under a new exception key (`decisionInapplicable`), so an earlier dismissal does not hide it.
  - **Replacement keeps a decision (B-17).** A decision applies to whatever unscheduled time it overlaps, whatever session holds it; a corrected or replaced session keeps a still-applicable decision. A voided session leaves no attributed time. A revocation keeps its predecessor's session, so a decision of a voided session can still be revoked.
  - **Validation by dry run.** The API derives the day with the proposed decisions; every allocating item's whole interval must come out allocated to that item (otherwise `ALLOCATION_NOT_APPLICABLE`, nothing written).
  - **Settled binding.** A request is bound to the Person-day `derivationVersion` and `derivationHash` (FULL or PROVISIONAL) the reviewer saw; a pending recomputation refuses it (`409 ATTENDANCE_RECOMPUTE_PENDING`), so decisions are made only against a settled day.
- **Database backstop:** append-only decisions (no UPDATE, DELETE or TRUNCATE); READ COMMITTED only; the Person lock; inside a CLOSED session of the Person on the owner date (allocating decisions); the C2 window against `decided_at`; C1 link history (`attendance_account_ever_linked`, which also fails closed on unattributed history); an ACTIVE, non-volunteer assignment of the Person in effect on the interval's dates; linear supersession of the current head with the same Person and interval; no overlapping current allocating decisions; a pending recompute request for the owner date. DECIDED allocation rows need the derivation flag, a current decision that contains them, an eligible TIMED target and their own local date, and may overlap no other allocation of the Person at commit (deferred constraint trigger). `attendance_approval_authored` counts decision recorders (C1).
- **API-only (B13-5 residual, the production database-role-separation gate):** ORGANIZATION scope, MFA, age protection, the real date behind `decided_at`, the "unscheduled or ambiguous time only" and "TIMED throughout" checks (the dry run; the guard checks assignment status and dates, the derivation re-checks the rest and fails closed).
- **Owner decisions (2026-12-16, PR #62 merge review): APPROVED.** Each confirms the behaviour merged in PR #62; no application logic changed.
  - **OD-4.6C-1:** keep the 62-day historical limit for every decision row, **including supersession and revocation**: a decision whose owner date is more than 62 days in the past can no longer be revoked or replaced through the API. No special override in PR-1.
  - **OD-4.6C-2:** authorized **self-reads** of the decision history are allowed, consistent with the existing attendance read permissions (ORGANIZATION `attendance.read`, MFA, age protection, protected-read audit). Self-decisions and self-approval remain prohibited (C1).
  - **OD-4.6C-3:** when a later schedule publication covers part of an allocated interval, the decision applies **only to the time that remains unscheduled**. The complete decision history is preserved. No new exception type and no API expansion without separate approval. Applicability check and its limitations: BATCH-4.6C-NOTES §9.
  - **OD-4.6C-4:** allocation-decision recording and history stay restricted to **ORGANIZATION-wide** authority; no program-scoped access.
- **Unchanged:** repository public; $0 testing; no deployment; no manual GitHub Actions runs; no merge without separate Owner authorization; PR #50 unchanged; Phase 4.8 not begun; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.
- **Record:** BATCH-4.6C-NOTES.md; API-CONTRACTS §5b; TEST-AND-ACCEPTANCE-PLAN AT85; ATTENDANCE-POLICY-ENGINE §6.

## 0ad. Phase 4.8 attendance frontend: readiness decisions G1–G4 APPROVED; F1 AUTHORIZED (2026-12-17)

After PR #63 merged (main `5102b0e`), the Owner approved the recommended readiness decisions and authorized **F1 (attendance foundation and day views)** only:

- **G1 (APPROVED):** the already-specified daily attendance and timesheet read APIs are implemented in a separate backend batch **A1**, not in F1. Until then the frontend builds no daily list, dashboard or timesheet.
- **G2 (APPROVED):** an optional `personId` filter is added to the existing approvals list in A1, preserving historical scope and protected-Person privacy.
- **G3 (APPROVED):** a read-only `GET /me/attendance/correction-requests`, restricted to the authenticated employee's own requests, is added in A1. Until then the frontend shows no employee correction-request history.
- **G4 (APPROVED):** the proposed exception-linking action is **deferred**; Phase 4.8 uses the existing resolve and dismiss workflows only.
- **F1 scope:** activate the Attendance navigation; typed API helpers and formatting; the Person-day detail page; the day timeline (expected duties, physical sessions, presence); scheduled and worked time shown separately; exception indicators only where the API returns them; My Attendance (today and any day); the employee correction-request form; the self-service kiosk PIN form; loading, empty, error, unavailable and stale states. The API stays authoritative: the UI shows exactly the FULL or CLIPPED data the API returns and reconstructs nothing.
- **Unchanged:** repository public; $0 testing; no deployment; no manual GitHub Actions runs; no merge without separate Owner approval; A1, F2–F6 and Phase 4.9 not begun; PR #50 unchanged; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.
- **Record:** BATCH-4.8-F1-NOTES.md.

## 0ae. Phase 4.8 A1 (attendance read APIs): AUTHORIZED (2026-12-18)

After PR #64 merged (main `1e49bb0`), the Owner authorized **A1** only: G1 (daily list and timesheet reads per API-CONTRACTS §6 and P4-D23), G2 (optional `personId` on the approvals list) and G3 (`GET /me/attendance/correction-requests`, own requests only). G4 (exception linking) is not implemented. API and contracts only; no frontend pages; no migrations.

- **Implementation record:** BATCH-4.8-A1-NOTES.md.
- **A1-Q1 — Owner decision (2026-12-18): APPROVED.** `CLIPPED` daily-list rows keep `status: null`: API-CONTRACTS §6 lists a status for every reader, but `CLIPPED` views never show an open session (Q10, OD-3).
- **A1-Q2 — Owner decision (2026-12-18): APPROVED.** `programId` stays optional on `GET /attendance/day` so ASSIGNED_PEOPLE readers can list supervised Persons; supervision never matches a program filter (no program inference).
- **A1-Q3 — Owner decision (2026-12-18): APPROVED, PROVISIONALLY.** Program timesheets stay capped at 10 Persons per page (review finding M1), below the 50-Person page in TEST-AND-ACCEPTANCE-PLAN's performance target. The 10-Person limit is provisional: it must be reassessed against measurements on reference hardware before production acceptance. The performance target and the performance gate are unchanged, and no gate is closed by this decision.
- **Recorded:** the decisions were first recorded in the PR #65 metadata (merged as `42f8b19`) and are written here by the Phase 4.8 F2 documentation follow-up. No A1 behaviour or performance threshold changed.
- **Unchanged:** repository public; $0 testing; no deployment; no manual GitHub Actions runs; no merge without separate Owner approval; F2–F6 and Phase 4.9 not begun; PR #50 unchanged; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.

## 0af. Phase 4.8 F2 (attendance evidence and review operations frontend): AUTHORIZED (2026-12-18)

After PR #65 merged (main `42f8b19`), the Owner authorized **F2** only: the exception queue, filters and detail; resolution, dismissal, bulk dismissal and reopening where authorized; correction-request review (accept and reject); manual attendance event entry; event history with correction and void; allocation-decision entry and history; reason-required confirmations, errors, loading and success feedback; and refresh and conflict handling for stale versions, hashes and pending recalculation. Existing components and backend APIs only.

- **Not implemented:** the deferred exception-linking action (G4) and WRONG_ASSIGNMENT acceptance.
- **Constraints:** backend authorization stays authoritative; historical program and supervision scope respected; allocation decisions organization-only; protected-Person safeguards preserved; no hidden exceptions, cross-program totals, unauthorized evidence, reasons or identities shown; existing MFA and idempotency helpers; no silent retry of a conflicting mutation; audit and separation of duties unchanged.
- **Also in this PR:** the A1 documentation follow-up (§0ae decisions recorded; A1-Q3 provisional).
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no manual GitHub Actions runs; no merge without separate Owner approval; F3–F6 and Phase 4.9 not begun; PR #50 unchanged; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open.
- **Record:** BATCH-4.8-F2-NOTES.md.

## 0ag. Phase 4.8 F3 (attendance approvals frontend): AUTHORIZED (2026-12-19)

After PR #66 (F2) merged (main `b1771b4`), the Owner authorized **F3** only: the attendance approvals queue (approved API filters including `personId`, paging, loading, empty and error states, approval status and settlement shown separately); the Person-day approval view (current derivation version, links to the Person-day, evidence and exception views, blocking exceptions from backend-authorized data only, pending recalculation distinguished from a completed derivation); approve against the current hash; reject with a reason; reopen with authorization and a reason, showing the existing decision record (no history API invented); backend-authorized separation overrides with a reason and confirmation, never for self-approval; navigation. Existing application, components and backend APIs only.

- **Constraints:** backend authorization authoritative; no self-approval; historical supervision and program scope respected; protected-Person restrictions preserved; no hidden exceptions, identities, assignments or cross-program information; no browser-side totals or eligibility rules; existing MFA and idempotency helpers; `409` and stale hashes refreshed with explicit feedback; no automatic retry of an uncertain mutation; `APPROVED`, `settled` and `recomputePending` shown accurately; an unsettled approval never described as payroll-ready; no sensitive attendance data in browser storage.
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no shared or persistent database resets; no manual GitHub Actions runs; PR #50 unchanged; F4–F6 and Phase 4.9 not begun; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open; Phase 4 not production-ready; no merge without separate Owner approval.
- **Record:** BATCH-4.8-F3-NOTES.md.

## 0ah. Phase 4.8 F4 (attendance policy administration and recalculation frontend): AUTHORIZED (2026-12-20)

After PR #67 (F3) merged (main `c22c70b`), the Owner authorized **F4** only. Scope: the policy list (paging, status, the filters the API supports); policy detail with settings, effective dates and revision history; new-policy and new-revision forms limited to backend-supported fields; bindings with assignment and organization scope; the effective-policy viewer; clear read-only versus manage behaviour; the recalculation preview (estimated Person-day and approval-invalidation counts, labelled as estimates; the 62-day and 500-Person-day limits; token expiry; explicit confirmation); commit with the exact previewed proposal and token; history, detail and recomputation progress; and Attendance navigation. Existing application, components and backend APIs only.

- **Constraints:** backend authorization authoritative; policy changes need the existing organization-level permission and MFA; historical scope and protected-Person privacy respected; no unauthorized bindings or Person information; prospective-only bindings; recalculation never changes TIMED, PRESENCE or NONE modes; the session-rule restriction and the next-eligible-revision rule preserved; recorded evidence never changed; previews never presented as guaranteed; stale or expired previews need a new preview; no automatic retry of uncertain commits with a new key, and the original key reused; pending recomputation and unsettled approvals shown accurately; recalculated attendance never described as payroll-ready.
- **Gaps:** no essential backend API is missing. Not built because no endpoint exists: archiving a policy and an assignment text search. Policy read access: see the Owner decision below.
- **Owner decision, policy read access (APPROVED 2026-12-20; approval record: PR #68):** organization-wide `attendance.read` holders may access read-only policy administration views when authorized by the backend. Policy mutations (creation, revisions, bindings, recalculation) remain restricted to ORGANIZATION `attendance.policies.manage` and its MFA requirement. Program-scoped and unauthorized readers must not gain access to protected policy information through navigation, filters, route handling or response differences. This is the approved interpretation of FRONTEND-AND-UX §1 (BATCH-4.8-F4-NOTES §3).
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no shared or persistent database resets; no manual GitHub Actions runs; PR #50 unchanged; F5, F6 and Phase 4.9 not begun; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open; Phase 4 not production-ready; no merge without separate Owner approval.
- **Record:** BATCH-4.8-F4-NOTES.md.

## 0ai. Phase 4.8 F5 (kiosk and PIN administration frontend): AUTHORIZED (2026-12-20)

After PR #68 (F4) merged (main `7e6ee27`), the Owner authorized **F5** only. Scope: kiosk device registration and management; kiosk status and configuration; suspension, resumption and revocation; employee PIN issuance, reset and suspension (no revoke endpoint exists); confirmation dialogs; loading, empty, success and error states; and navigation from Attendance. Existing backend APIs only, and the existing employee kiosk capture app (`/kiosk`) left unchanged.

- **Constraints:** backend authorization authoritative; organization boundaries and kiosk-device restrictions preserved; the approved kiosk-only, onsite policy respected; existing PINs never shown; new PINs and enrollment codes shown only once, as the API returns them; no PINs, tokens or secrets logged or kept in browser storage; no self-issuance; MFA preserved; Person and device identifiers scoped; existing idempotency handling reused; uncertain credential mutations never retried with a new key; audit and security refusals preserved; kiosk authentication and network restrictions not weakened.
- **Gaps (no endpoint; not built):** PIN revoke or delete (suspend and restore are used instead); an attendance-identity list or search (Person search uses `GET /people`); rotation enrollment codes for active devices (the kiosk app cannot use them, so a lost key means revoke and register again); the REFUSE network mode (not authorized, P4-D7).
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no shared or persistent database resets; no manual GitHub Actions runs; PR #50 unchanged; F6 and Phase 4.9 not begun; TF1–TF6, P4-R4, P4-R5, B13-5 and the four performance gates stay open; Phase 4 not production-ready; no merge without separate Owner approval.
- **Record:** BATCH-4.8-F5-NOTES.md.

## 0aj. Phase 4.8 F6-MVP (daily attendance list and timesheets frontend): AUTHORIZED (2026-12-20)

After PR #70 (MVP readiness audit) merged (main `a76c3c3`), the Owner authorized a narrowly scoped **F6-MVP** only: a daily attendance list (`GET /attendance/day`) and employee timesheets (`GET /attendance/people/:id/timesheet`, `GET /attendance/timesheets`, `GET /me/attendance/timesheet`), integrated into the Attendance navigation. Frontend only, on existing APIs.

- **Constraints:** backend authorization authoritative; historical supervision and program scope respected; protected-Person and minor privacy preserved; no cross-program identities, counts or assignment information; no membership inferred from program filters; no live or open-session status on program-scoped rows; existing cursor and page-size limits respected (the 10-person program timesheet limit unchanged and not described as performance-validated); no aggregation of unavailable or unsettled totals; clock events distinguished from derived attendance and approval state; nothing unapproved or unsettled labelled payroll-ready; attendance evidence never changed; no absent or present classification invented from missing records; no fetching of every Person to calculate hidden counts.
- **Gaps (not built):** payroll, exports and the dashboard (out of scope); an expected-duties column (no field in the daily-list API); approval state on timesheets (none in the timesheet API); names of Persons whose supervision has ended (the people read uses current scope). No backend dependency is reported as missing for the MVP.
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no shared or persistent database resets; no manual GitHub Actions runs; PR #50 unchanged; Phase 4.9 not begun; TF1–TF6, P4-R1–P4-R5, B13-5 and the four attendance performance gates stay open; no pilot or production readiness declared; no merge without separate Owner approval.
- **Record:** BATCH-4.8-F6-NOTES.md.

## 0ak. MVP end-to-end acceptance assessment and gate remediation planning: AUTHORIZED (2026-12-21)

After PR #71 (F6-MVP) merged (main `e7cde81`), the Owner authorized a verification, investigation and planning task only. Scope: the eight MVP requirements (create employees and accounts; edit profiles; assign to programs and schedules; enrol Samsung kiosk tablets; issue and manage PINs; clock in and out; daily attendance and timesheets; missing punches and corrections), an evidence matrix, a gate remediation register, a minimal PR plan, a staged rollout checklist and the remaining Owner decisions. No application change, deployment, gate closure or real-data pilot.

- **Findings:** MVP-ACCEPTANCE-AND-GATE-PLAN.md. Every MVP workflow is implemented with automated evidence. One cross-feature test gap (the whole chain in one deterministic run). Real-data use is blocked by approved gates, not by code.
- **Remaining Owner decisions (unresolved; recommendations in the plan §9):**
  - E1: whether a limited real-employee pilot counts as attendance production for TF1–TF6 and P4-R1–P4-R3;
  - E2: the $0 route to verify the four performance gates;
  - E3: how PR #50's O1 and O2 reach `main`;
  - E4: deployment authorization and hosting budget;
  - E5: pilot cohort (adults only);
  - E6: who links accounts and edits protected details;
  - E7: parallel records;
  - E8: TF6 for a first deployment with no production backup;
  - E9: the attendance number as the MVP employee number (**closed 2026-12-25**, §0ar);
  - E10: RPO, RTO and backup plan;
  - E11: approval of the TF5 remediation procedure.
  - _Status 2026-12-25 (§0ao): E8, E10 and E11 decided; E9 decided by ID-1; E2 and E5 decided earlier; E6 decided by item 18 (§0ap)._
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no tablet enrollment; no live records; no shared or persistent database resets; no manual GitHub Actions runs; PR #50 unchanged; Phase 4.9 not begun; TF1–TF6, P4-R1–P4-R5, B13-5 and the four attendance performance gates stay open; no pilot or production readiness declared; no merge without separate Owner approval.
- **Record:** MVP-ACCEPTANCE-AND-GATE-PLAN.md.

## 0al. MVP chain acceptance test (PR-1): AUTHORIZED (2026-12-21)

After PR #72 merged (main `deb43a6`), the Owner authorized the first task of the MVP acceptance and gate remediation plan: PR-1, one deterministic end-to-end acceptance test, with test code and directly related documentation only.

- **Scope:** `apps/api/test/mvp-acceptance.int-spec.ts`, one API integration spec. It covers the whole chain from first Owner to approved timesheet: synthetic identities, a disposable database, a `ManualClock`, HTTP for every workflow operation and the existing test helpers.
- **Not changed:** production application behaviour, API, contracts, schema, migrations, permissions, dependencies and infrastructure.
- **Result:** MVP-ACCEPTANCE-AND-GATE-PLAN.md §4.1. Matrix row X is VERIFIED at the synthetic API level only.
- **Unchanged:**
  - the repository stays public; testing stays at $0; synthetic data only;
  - no deployment and no production kiosk enrollment;
  - no shared or persistent database resets; no manual GitHub Actions runs;
  - PR #50 unchanged; no other remediation PR started;
  - Phase 4.9 not completed;
  - TF1–TF6, P4-R1–P4-R5, B13-5 and the four performance gates stay open;
  - no pilot or production readiness declared; no merge without separate Owner approval.

## 0am. TF1/TF2 manual attendance security remediation (PR-5): AUTHORIZED (2026-12-21)

After PR #73 merged (main `97dc268`), the Owner authorized one narrowly scoped remediation PR for 4.6B-TF1 and 4.6B-TF2. Its objective: close the underlying security gaps in `POST /attendance/events` without changing attendance functionality, business rules or the external API contract.

- **TF1 (implemented).** A manual entry for a Person age-protected today writes one minimal Person-keyed `attendance.event.protected_viewed` row (`operation: 'record'`) in the same transaction. A failed write is `503`, with nothing recorded. The event-keyed row is unchanged.
- **TF2 (implemented).** An idempotent replay re-runs the first attempt's authorization before returning the stored response: self-entry with history, reachability, minors access, and every date the response relied on. A protected replay is audited with `replayed: true`. A refused replay discloses nothing and writes no evidence.
- **Pattern.** Both mirror correct and void (BATCH-4.6MIN-B-NOTES items 16 and 17).
- **Details and tests:** MVP-ACCEPTANCE-AND-GATE-PLAN.md §5.1 (note after the table) and API-CONTRACTS §5.
- **Not changed:** request and response schemas, status codes, headers, permissions, schema, migrations, dependencies and infrastructure.
- **Independent security review:** no Critical, High or Medium findings. The Low findings were resolved in this PR: the extra tests, these documentation updates, and the wording "no evidence; standard `access.denied` audit only".
- **Status: TF1 and TF2 stay Open** in the §0y table. Proposing closure is for the Owner after merge; writing the code does not close them.
- **Unchanged:**
  - TF3–TF6, P4-R1–P4-R5, B13-5 and the four performance gates stay open;
  - the repository stays public; testing stays at $0; synthetic data only;
  - no deployment and no production kiosk enrollment;
  - no shared or persistent database resets; no manual GitHub Actions runs;
  - PR #50 unchanged; no other remediation PR started; Phase 5 not begun; personal-device clock-in/out deferred;
  - no pilot or production readiness declared; no merge without separate Owner authorization.

## 0an. Initial operational deployment (up to 15 employees): B1 AUTHORIZED, proposal APPROVED IN PRINCIPLE (2026-12-24)

After PR #77 merged (main `0938627`), the Owner received a read-only readiness audit and a scoped initial-deployment proposal.

**Recorded Owner statements (2026-12-24):**

- **Initial workforce.** About 10–12 employees across IOK Foundation and IOK Islamic School. Proposed initial capacity: 15 employees and 3 kiosks.
- **Permanent deletion.** Required only for mistakenly created or unused user accounts and employee profiles with no historical dependencies. Records with employment, attendance, payroll or other historical dependencies are preserved and archived.
  - This states the principle only. The amendment to the approved no-deletion decisions, and the design, remain pending (D-I3).
- **Hosting.**
  - The previous Railway deployment was intentionally removed because of recurring costs; none is active.
  - Production hosting requires separate explicit approval and remains pending until the application is deployment-ready.
  - No Railway or other paid infrastructure is provisioned; none solely for synthetic-data demonstrations.
- **Budget.** Development, testing and verification stay at $0 (permanent).
- **Performance.** The full-scale performance requirements are retained. They are not removed, weakened or silently waived.
- **Approval in principle.** The proposal is approved in principle, subject to revisions R1–R10 (INITIAL-DEPLOYMENT-PLAN.md §2).
- **Initial scope:**
  - account and profile lifecycle;
  - bidirectional linking, before go-live;
  - safe deletion of mistaken or unused records;
  - assignments and scheduling;
  - kiosk registration, configuration and PINs;
  - clock-in/out, attendance administration and timesheets.
- **Device approach.** Chrome; native Android screen pinning is evaluated before any paid device management.
- **PR #50.** Left untouched for now, subject to successful initial-workforce performance acceptance.
- **Target.** As much implementation as possible by December 31, 2026; operational deployment in early January once the applicable requirements are satisfied.
  - **Superseded (later on 2026-12-24):** December 31, 2026 is the hard operational target, subject to the mandatory security and recovery gates. A later date needs a specific, named blocker and an explicit Owner decision (INITIAL-DEPLOYMENT-PLAN.md §11).

**Authorized:**

- **B1:** governance documentation, proposed acceptance criteria, deployment planning and outstanding-decision preparation.
- **B2 preparation:** a specification and the list of physical tablet tests needing the Owner.
- **B2 implementation (later on 2026-12-24):** authorized on its own branch and PR, without merge authorization.

**Approved deferral (2026-12-24):** B4 (bidirectional account-linking UI) and B5 (safe permanent deletion) are deferred until after the initial operational deployment. Existing linking, deactivation and reactivation are sufficient meanwhile. December 31, 2026 is the hard operational deadline (INITIAL-DEPLOYMENT-PLAN.md §11). The Owner's other listed deferrals remain **proposed** (D-I16, D-I17).

**Approved planning decisions (2026-12-25):**

- an initial acceptance workload of 15 employees and 3 kiosks, with full-scale requirements retained;
- at least two weeks of parallel paper attendance;
- D-7 deferred, provided initial-scale performance is verified, and kept recorded for expansion;
- nonessential kiosk enhancements deferred;
- monthly exports as a separate batch before January 31, 2027;
- all attendance records preserved, with no automatic deletion;
- adults only and no volunteers;
- the pilot is production, with all applicable safeguards;
- attendance numbers are used as employee numbers;
- the two Programs are under IOK Foundation as legal employer.

**Owner direction (2026-12-25):**

- B3, the reduced B2, the performance and accuracy tests, and Railway preparation without provisioning are authorized.
- Both tablets are verified against the Railway HTTPS deployment, with no USB, ADB or local HTTPS.
- The reference machine is the Owner's M3 MacBook.
- **Later on 2026-12-25:** superseded in part by the Owner decision "Proportionate, risk-based acceptance" (DECISIONS.md): the MacBook's formal qualification failed (`cpuOutsideFivePercent`); it is used for the initial-release runs with conditions recorded (3 consecutive runs per IP-1 to IP-3 spec, one 30-minute IP-4), not as a qualified reference machine. Full-scale benchmark qualification is deferred and non-blocking; its gates stay open (INITIAL-DEPLOYMENT-PLAN.md §5.1, §5.3).
- One Railway deployment is used for synthetic acceptance and then production. It is reinitialized before real onboarding by replacing the synthetic PostgreSQL service and its volume (INITIAL-DEPLOYMENT-PLAN.md §11.1, identical to RAILWAY-DEPLOYMENT-CHECKLIST.md §5).
- Spending controls are not approved (superseded by §0ao item 14: Option D approved; amended by §0as on 2026-12-26: no hard limit). The options (A–D) are in INITIAL-DEPLOYMENT-PLAN.md §10.3. Owner preference (2026-12-25): Hobby in US East, subject to final expenditure and deployment authorization; nothing provisioned.
- No real data until all applicable production acceptance passes.
- Railway expenditure needs explicit approval before provisioning.
- D-I9 evidence is to be provided before its approval.

**Confirmed requirements (2026-12-24, later message):**

- IOK Foundation is the legal employer; IOK Foundation and IOK Islamic School are Programs.
- The initial workforce is approximately 10–12 employees.
- IOK has two Samsung tablets.
- An existing PC is available for performance testing; it is not yet qualified.
- Production hosting will use Railway, with minimal recurring costs and separate expenditure authorization.
- Monthly exports of complete attendance and timesheet records are required for historical retention. A manual workflow is proposed and automated exports are deferred (INITIAL-DEPLOYMENT-PLAN.md §13).
- Exports do not permit early deletion of legally required employment records.
- The export format and implementation batch remain pending (D-I15).

**Pending.** Every criterion, deferral, threshold, design and recommendation in INITIAL-DEPLOYMENT-PLAN.md is a **proposal**. None is recorded as approved. The pending register is INITIAL-DEPLOYMENT-PLAN.md §12:

- **D-I1:** acceptance criteria and accuracy;
- **D-I2:** performance criteria, deferrals and expansion conditions;
- **D-I3:** safe-deletion amendment and design;
- **D-I4:** linking scope;
- **D-I5:** hosting, RPO and RTO;
- **D-I6:** reference machine;
- **D-I7:** tablets;
- **D-I8:** egress IPs;
- **D-I9:** gate rulings;
- **D-I10:** privacy;
- **D-I11:** people;
- **D-I12:** organization;
- **D-I13:** B2 device-session date and B2 merge;
- **D-I14:** PR #50;
- **D-I15:** monthly export format and batch;
- **D-I16:** D-7 before go-live or deferred;
- **D-I17:** the other proposed deferrals;
- **D-I18:** pilot as production, adults only, paper in parallel, RPO and RTO.

E1–E11 (§0ak) also remain pending.

**Unchanged:**

- **Repository and data:**
  - the repository stays public; testing stays at $0; synthetic data only;
  - no deployment, hosting, paid infrastructure or production kiosk enrollment;
  - no real employee data on any development machine.
- **Process:**
  - no shared or persistent database resets;
  - no manual GitHub Actions runs;
  - PR #50 unchanged;
  - Phase 4.9 not completed; Phase 5 not begun.
- **Gates:** TF1–TF6, P4-R1–P4-R5, B13-5 and the four performance gates stay open.
- **Readiness and merges:** no pilot or production readiness declared; no merge without separate Owner authorization.

**Record:** INITIAL-DEPLOYMENT-PLAN.md.

## 0ao. Owner decision package approvals (2026-12-25)

The Owner approved items 1, 2, 3, 4, 5, 6, 7, 9, 11, 14, 15, 20 and 21 of OWNER-DECISION-PACKAGE.md as recommended, with the qualifications below (recorded in DECISIONS.md, "Owner decision package approvals"). **An approved decision is not a completed technical verification and does not pass any gate.** Each gate still needs its documented evidence or an explicitly authorized disposition.

- **Item 1, TF1/TF2:** closed, on the implementation, tests and review merged in PR #74 (§0am).
- **Item 2, TF3/B13-5:** three residuals accepted: the runtime login can change harmless session settings on itself; any future connection pooler must preserve the required connection options; the migration login-window script is verified by the rehearsal, not CI. Role separation and other controls are not weakened. Not an authorization to merge PR #83 or to mark D-14 complete; TF3 stays Open.
- **Item 3, TF4:** option A, deferred; API enforcement retained; residual risk and deferred improvement recorded.
- **Item 4, TF5 (E11):** the remediation procedure for unverifiable historical accounts is approved; not applicable to the initial fresh production database.
- **Item 5, TF6 (E8):** option A for the initial deployment (the synthetic rehearsal and migrations applied to an empty database); a rehearsal on a restored backup is required for every later migration once real production data exists. Production migration verification and the recovery drill are not waived.
- **Item 6, P4-R1:** the interim retention statement is approved; interim only, not permanent approval of indefinite retention.
- **Item 7, P4-R3 and F3 (4):** privacy sign-off for adult employees, TIMED attendance only, no attendance by minors or volunteers; employee IDs may exist for all workforce profiles but grant no attendance eligibility; further privacy and security review before any expansion.
- **Item 9, kiosk runbook:** KIOSK-SECURITY and KIOSK-TABLET-VERIFICATION approved; aligned by PR #90 (merged 2026-12-25, `c4f4cc7`); physical tablet verification stays mandatory.
- **Item 11, IP-4 drift rule:** option A, last-window p95 ≤ 1.2 × first-window p95, 7.5-minute windows; not changed after release-run results are seen.
- **Item 14, Option D:** US$15 alert, US$25 hard limit, no plan upgrade; the Owner configures billing; no provisioning, deployment, paid testing or extra infrastructure authorized. Billing semantics recorded in RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2. **Superseded 2026-12-26 in part (§0as): no hard limit.**
- **Item 15, RPO/RTO (E10):** RPO 24 h, RTO 4 h, paper attendance in parallel; verified by the recovery drill; reassessed before paper stops.
- **Item 20:** Phases 1 and 2 formally accepted; the employee ID requirement stays mandatory before the initial production deployment; untested functionality is not classified as passed.
- **Item 21:** G1–G10, O1–O7 and the accuracy requirements approved as criteria; no gate is passed by this.
- **Still open:** items 8 (egress IPs), 10 (MacBook release runs), 12–13 (remaining PR merges), 16 (provisioning and deployment), 17 (release-window administrator), 18 (Owners, authorized personnel, second schedule publisher; E6), 19 (Program record names), 22 (physical tablet verification). Items 17–19 decided later the same day (§0ap).
- **Gates:** TF3, P4-R1–P4-R5, B13-5, G1–G10 and the initial-release performance runs stay Open until their evidence exists.

## 0ap. Single-administrator operating model; items 17, 18, 19 (2026-12-25)

DECIDED by the Owner (recorded in DECISIONS.md, "Single-administrator operating model"; INITIAL-DEPLOYMENT-PLAN §12a):

- **Item 17:** Rahil Ashraf is release administrator and migration-window administrator. R-TF3-3's "independently authorized administrator" is amended to the designated administrator. All technical controls are retained; PR #83 unchanged; D-14 mandatory.
- **Item 18 (E6):** Rahil Ashraf is the sole HRMS Owner; a second Owner and a second schedule publisher are optional and deferred; Owners only for account linking and protected details.
- **Item 19:** Program record names "IOK Foundation" and "IOK Islamic School".
- **Owner recovery:** the two-person procedure is replaced by the single-Owner procedure in BACKUP-RECOVERY §6a. Prevention mandatory before go-live; database break-glass PROPOSED, not implemented (superseded the same day by O-SA1, §0aq).
- **Employee ID self-correction:** in-code prohibition retained; procedural rule for the sole Owner's own Person; no implementation needed before launch.
- **New open items:** O-SA1 (break-glass timing), O-SA2 (Owner attendance). Both decided the same day (§0aq).

## 0aq. O-SA1 and O-SA2 (2026-12-25)

DECIDED by the Owner (DECISIONS.md, "O-SA1 and O-SA2"):

- **O-SA1:** minimum viable break-glass database recovery procedure documented and rehearsed before go-live (BACKUP-RECOVERY §6a (d)); scripting and automation deferred to January 15, 2027. Recovery capability, credential security and the recovery drill are not deferred. **Gate: open until the rehearsal is recorded.**
- **O-SA2: RESOLVED.** The Owner does not clock in or out; HRMS administration only. No attendance enrollment, kiosk PIN, schedule, timesheet approval arrangement or workforce profile for the administrative account. Second Owner and second schedule publisher optional and deferred. Prohibitions retained; no new approval workflow. Not to be asked again unless the operational scope changes.

## 0ar. Employee ID (ID-1 to ID-5): DECIDED AND AUTHORIZED (2026-12-25)

After PR #81 merged (main `862d443`), the Owner approved decisions ID-1 to ID-5 (DECISIONS.md, "Employee ID decisions") and authorized one narrowly scoped implementation PR.

- **E9 is closed.** The attendance number is the permanent employee ID; there is no second identifier and no separate HR number. Payroll identifiers remain a Phase 6 decision.
- **Implemented:** 5–10 digit manual IDs required at profile creation, reserved atomically with the profile; zero-equivalence and permanent retirement enforced by the database; Owner-only correction with reason, audit and history; directory column, exact-ID search and a "no employee ID" filter; kiosk keypad of 5–10 digits with an explicit Next key; the separate "assign attendance number" route removed. Record and remediation procedure: EMPLOYEE-ID.md.
- **Migration:** existing 5-digit numbers, PINs, reservations (live and retired) and attendance history are kept unchanged; the migration refuses to run if existing values would collide when compared without leading zeros.
- **Not changed:** attendance eligibility (an ID without a PIN is not kiosk-eligible; an ID gives no assignment or policy), permissions other than the new correction rule, PIN rules other than the ID-repetition check, and payroll.
- **Owner follow-up decisions (2026-12-25) and the remaining operator step:** EMPLOYEE-ID.md §9.
- **Unchanged:** repository public; $0 testing; synthetic data; no deployment; no merge without separate Owner authorization; every gate's status.

## 0as. Item 14 amended: Option D without a hard spending limit (2026-12-26)

DECIDED by the Owner (recorded in DECISIONS.md, "Railway spending controls amended"; RAILWAY-DEPLOYMENT-CHECKLIST.md §1.2, identical to INITIAL-DEPLOYMENT-PLAN.md §10.3). Supersedes the US$25 hard-limit requirement of item 14 (§0ao, 2026-12-25), which stays on record.

- **Decision:** no Railway hard spending limit, because the hard limit applies to the Owner's entire workspace, including the separate existing SIS project, and the Owner does not want either application automatically interrupted because of combined resource usage.
- **Retained:** the existing workspace usage alerts (already configured by the Owner); replica limits on each HRMS service (proposed: `api`, `web` and PostgreSQL each 1 vCPU and 1 GB, adjusted from synthetic-phase usage); minimal infrastructure (three services, one environment); the existing Hobby subscription with no plan upgrade; regular usage monitoring.
- **Monitoring:** HRMS resource usage checked on the HRMS project's own usage page daily during the first two weeks of actual production operation, then weekly. The alerts are workspace-wide and include SIS, so they cannot isolate HRMS and may fire because of SIS usage.
- **Residual financial risk (recorded):** no automatic spending cutoff; an anomaly is stopped only by the Owner acting on an alert or a usage check. Compute is bounded only by the replica limits, at most about 3 × ($20 + $10) = US$90 a month if all three services ran at their caps for a whole billing cycle; storage and backups add a few dollars; network egress is not capped ($0.05 per GB; for example, 1 TB is about US$50). Expected usage stays about US$6–12 a month. Taxes and card fees extra.
- **Response:** on an alert or unexpected usage the Owner checks HRMS project usage the same day; stopping or scaling down an HRMS service is the Owner's manual decision, with the paper attendance procedure while it is down; SIS is never modified.
- **Not authorized:** provisioning, deployment, paid testing, a subscription upgrade, SIS changes or Railway setting changes. All other mandatory release and acceptance gates are unchanged; no gate is passed by this decision.

## 1. Decisions

### P4-D1 — Is there a program level in policy precedence? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (b).** Whole-policy precedence ASSIGNMENT → POSITION → PROGRAM → ORGANIZATION (DEPARTMENT skipped while inactive). Assignment overrides remain available for program-specific exceptions. No field-level merging.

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
- **Consequence to weigh** (review F12): resolution is whole-policy (§4 of the policy engine), so under (b) any POSITION binding hides every PROGRAM default for that position. A program-specific rule for a position that already has a binding then needs an assignment override or a dedicated position. Field-level merge is not proposed.
- **Database and API:** a PROGRAM level enum value and its resolution order (ATTENDANCE-POLICY-ENGINE §3).

### P4-D2 — Who manages policies and bindings? (Blocks: 4.1)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** Organization-level policy management only.

- **Options:**
  - **(a)** the organization only (`attendance.policies.manage` at ORG);
  - **(b)** organization for policies, with program managers allowed to bind existing policies to positions and assignments within their program.
- **Recommended:** (a) at first. Policies affect pay-relevant evidence across programs.
- **Database and API:** the permission scopes.

### P4-D3 — How do employees identify themselves at the kiosk? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (A).** Attendance number plus PIN.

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

- **Owner decision (2026-11-18):** **APPROVED, option (c).** Administrator-issued random six-digit PINs, and employee PIN selection through appropriately secured linked accounts (password plus TOTP step-up). Plaintext PINs are never stored, emailed or logged.

- **Options:**
  - **(a)** an administrator issues a random 6-digit PIN, shown once;
  - **(b)** employees set their own PIN through a web account;
  - **(c)** both.
- **Recommended:** (c): (a) for everyone, (b) for Persons with linked accounts after re-authentication and MFA.
- **Length:** 6 digits, with trivial patterns refused. _(Amended by Owner decision 2026-12-30: an Owner may set a custom 4- to 6-digit PIN; random and self-set PINs stay 6 digits; device locks escalate, a success lifts device locks everywhere, and 25 wrong PINs in 30 days (notice at the 10th) lock the Person until an administrator acts. See KIOSK-SECURITY §4.2a and §4.4a. The §4.4a availability trade-off, including deliberate lockouts affecting multiple employees, was explicitly accepted by the Owner on 2026-12-30; all lockout protections, administrator recovery, notifications and audit controls are retained.)_
- **Security:** never emailed or logged; replay-safe issuance.

### P4-D5 — What are the lockout and throttle values? (Blocks: 4.2)

- **Owner decision (2026-11-18):** **APPROVED** as corrected by review F15: lockout per (device, Person) first, then per Person across devices, then device and organization limits. Targeted-lockout abuse protections must be verified (AT6, AT81).

- **Recommended** (as corrected by review F15; KIOSK-SECURITY §4.4):
  - 5 consecutive failures for one Person on one device lock that Person on that device for 15 minutes; 10 across devices lock the Person on every device, doubling up to 4 h;
  - 20 failures per device in 10 minutes throttle the device;
  - more than 100 failures an hour organization-wide trigger an alert.
- **Operational:** a locked employee asks a PIN manager to unlock.
- **Security:** database-backed limits. The current in-memory limiter is insufficient.

### P4-D6 — What is the device credential mechanism? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (A).** Non-extractable WebCrypto device keys, signed requests with single-use server nonces, and server-side revocation.

- **Options:**
  - **(A)** a WebCrypto non-extractable key with signed requests;
  - **(B)** an HttpOnly device cookie secret;
  - **(C)** mutual-TLS client certificates.
- **Recommended:** (A), with a kiosk-mode or MDM lock of the tablets (Samsung Knox if available, otherwise screen pinning).
- **Operational:** re-enrol a device if its browser storage is cleared.
- **Security:** resists cloning of exported data; replay protection.
- **Database and API:** public key, nonce table, signature headers.

### P4-D7 — How is on-site use enforced? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (b).** Registered-device possession plus a network allowlist in **flag** mode initially. Off-network evidence raises the approval-blocking `NETWORK_UNEXPECTED` exception. Moving to refuse mode (c) requires **separate Owner authorization**.

- **Options:**
  - **(a)** device possession only;
  - **(b)** possession plus an IOK network allowlist in **flag** mode;
  - **(c)** possession plus an allowlist in **refuse** mode.
- **Recommended:** (b) at first, then (c) once IOK's egress IPs are confirmed stable.
- **Operational:** IOK provides its public IPs, and must update them when the ISP changes.
- **Security:** nothing proves physical presence. Geolocation and IP addresses are not proof.
- **Flag-mode trade-off** (review F7): in (b), an off-network capture is accepted **and** raises a `NETWORK_UNEXPECTED` attendance exception that blocks approval of that day, so it is always reviewed. Evidence is never lost, at the cost of reviewer work. In (c) the capture is refused and must be entered manually.

### P4-D8 — What happens to offline or delayed kiosk submissions? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** No offline attendance submission. The kiosk clearly shows that an unsuccessful punch was **not recorded**; the recovery path is an audited manual entry or correction. Residual (Batch 4.6-min B, B-10, R-4.6B-1): until 4.6B, a back-dated missing punch that precedes later evidence is recoverable only through a correction request, which needs the Person's own web account.

- **Options:**
  - **(a)** refuse while offline (show "not recorded") and rely on manual entry;
  - **(b)** queue on the device and submit later with the client time, flagged `DELAYED_SUBMISSION` for review.
- **Recommended:** (a). It is simpler, involves no untrusted timestamps, and needs no local personal data.
- **Operational:** network outages need supervisors to enter punches manually.

### P4-D9 — Should identity be confirmed before an action commits? (Blocks: 4.7)

- **Owner decision (2026-11-18):** **APPROVED.** Identity confirmation ("Yes, it's me") is required before any attendance action.

- **Recommended:** yes. Show the first name and last initial (first name only for age-protected Persons, P4-D10), and require "Yes, it's me".
- **Trade-off:** about one second per interaction; fewer mistakes and less casual buddy-punching.

### P4-D10 — How should the kiosk display age-protected Persons, and how do safeguarding restrictions apply? (Blocks: 4.2, 4.7)

- **Owner decision (2026-11-18):** **APPROVED.** First name only for age-protected Persons; first name and last initial for others. Restrictions are expressed through policy and device actions; reasons are never shown at the kiosk.

- **Options for the display:** (a) first name and initial; (b) first name only; (c) initials only.
- **Recommended:** (b) for protected Persons, (a) for others.
- **Restrictions:** safeguarding restrictions are expressed through policy and device actions, and the kiosk never displays reasons.

### P4-D11 — What are the presence windows, and what happens outside them? (Blocks: 4.4)

- **Owner decision (2026-11-18):** **APPROVED.** Configurable presence windows, initially 30 minutes before and 60 minutes after the scheduled start. Out-of-window and unscheduled confirmations are recorded and flagged.
- **Owner decision (2027-01-01, Imam PRESENCE exception):** the initial window is **30 minutes before and 10 minutes after** the scheduled Salah start, both inclusive. It stays editable in the policy admin UI without a deployment or database work, through the existing policy scope, inheritance, effective-dated revisions, permissions and audit. Past confirmations keep the window and revision they were judged under. This supersedes "60 minutes after" below. See `docs/phase-4/IMAM-PRESENCE-EXCEPTION.md`. Out-of-window confirmations stay recorded and flagged (D5 option A). A TIMED session covering the scheduled start at the same location satisfies the duty (D1–D3 option A), as recorded in that document's §3.

- **Recommended:**
  - the window opens 30 minutes before the start and closes 60 minutes after it, configurable per policy;
  - outside the window, the confirmation is **flagged**, not refused;
  - unscheduled presence is allowed and flagged.
- **Alternative:** refuse outside the window, which risks lost evidence.

### P4-D12 — How long can a session last, and what happens at the next clock-in after a stale one? (Blocks: 4.3)

- **Owner decision (2026-11-18):** **APPROVED.** Default maximum session length 16 h. No end time is ever invented; unresolved evidence is preserved and recovered through audited correction.

- **Recommended:**
  - a maximum length of 16 h. Over it, the session is UNRESOLVED with an exception, and no end time is invented;
  - at the next clock-in, the kiosk offers "Clock out now" (only within the maximum length) or "Start new session".

### P4-D13 — Grace periods, rounding and early arrival (Blocks: 4.5)

- **Owner decision (2026-11-18):** **APPROVED.** Grace periods affect exception classification only. No rounding in Phase 4.

- **Recommended:**
  - grace periods affect exception classification only;
  - **no rounding** in Phase 4; any rounding would be a Phase 6 compensation rule;
  - early arrival is unscheduled time, never attributed automatically.

### P4-D14 — How should breaks work? (Blocks: 4.3)

- **Owner decision (2026-11-18):** **APPROVED.** Explicit breaks classified as paid or unpaid (per allocation, P4-D29). No automatic deduction for missing breaks. A presence confirmation never ends a break.

- **Recommended:**
  - kiosk breaks are a single "Start break" / "End break" action, classified as paid or unpaid by policy;
  - a policy-required break produces an exception only, with **no automatic deduction**;
  - a presence confirmation does not end a break.
- **Alternative:** automatic deduction of an unpaid break when none is recorded. This is a new policy and needs explicit Owner approval.

### P4-D15 — May employees declare which assignment unscheduled time belongs to? (Blocks: 4.5)

- **Owner decision (2026-11-18):** **APPROVED.** Employee assignment declarations may assist review but never allocate unscheduled time automatically.

- **Recommended:**
  - the kiosk may ask "Which work is this for?" when the time is ambiguous or unscheduled;
  - the answer is stored as a declaration that pre-fills the reviewer's choice;
  - it is never applied without review (the approved rule: do not guess).

### P4-D16 — What severities should exceptions have, and which block approval? (Blocks: 4.6)

- **Owner decision (2026-11-18):** **APPROVED.** The proposed severities and approval-blocking rules (ARCHITECTURE §8). General device and security incidents stay out of employee attendance records, except event-specific attendance exceptions such as `NETWORK_UNEXPECTED`.

- **Recommended:** the defaults in ARCHITECTURE §8.
- **Device and security events** are never placed on an employee's record.

### P4-D17 — What is the approval unit, who approves, and what do they see? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED.** Assignment-day approval unit; the supervisor relationship in force on the duty date; clipped program visibility; per-assignment-day derivation hash; correction authority covering all affected programs. **Condition:** cross-program aggregate visibility must not expose protected Persons or permit sensitive whereabouts inference (PERMISSIONS-AND-SCOPES §3).

- **Approval unit:** recommended (Person, assignment, date). Alternatives: (Person, date) for all assignments; or a period.
- **Approvers:**
  - `attendance.approve` covering the assignment, or ASSIGNED_PEOPLE supervisors;
  - for supervisors, use the relationship **current on the duty's date** (Phase 3 left this "to be confirmed in Phase 4"; recommended for auditability).
- **Visibility across programs:** a reviewer sees only the Person-level totals of other programs, without names. Alternative: nothing about other programs. Session and break times are clipped to the reviewer's covered allocations (review F6). _Superseded for reads by Q10/Q11 and OD-3 (§0j, §0k): a PROGRAM or ASSIGNED_PEOPLE reader never receives Person-level totals; it receives only the covered time and, on completed days of non-protected Persons with fully reliable attribution, one `otherAssignmentsMs` figure without intervals, programs or identities._
- **Hash per assignment-day** (review F6): each approval binds the hash of its assignment-day, which includes the Person-level inputs (session and break intervals) it depends on. A change to a shared clock-in therefore invalidates every affected program's approval, and none other.
- **Person-level corrections** (review F6): correcting a shared clock-in, clock-out or break, or resolving a Person-level exception, needs `attendance.manage` covering every affected assignment, or ORG. A single-program manager files a correction request instead.
- **Partial approval** (review F18): a Person-day is fully approved only when all its assignment-days are; Phase 6 reads `fullyApproved`.

### P4-D18 — Who may reopen approved records? (Blocks: 4.6)

- **Owner decision (2026-11-18):** **APPROVED.** Reopening at ORGANIZATION level only, with a required reason.

- **Recommended:** `attendance.reopen` at ORGANIZATION only, not part of ADMIN by default, and always with a reason.
- **Automatic invalidation** after any change to the derivation is not a decision; it is required for correctness.

### P4-D19 — How much employee self-service is in Phase 4? (Blocks: 4.6, 4.8)

- **Owner decision (2026-11-18):** **APPROVED.** Read-only My Attendance plus employee correction requests. Leave and wider self-service remain Phase 8.

- **Evidence:** IMPLEMENTATION-PLAN places self-service timesheets in Phase 8 (REQUIREMENTS N1).
- **Recommended:**
  - Phase 4 delivers **read-only My Attendance** plus correction requests for Persons with web accounts;
  - reviewers are shown by role ("your supervisor"), not by name;
  - Phase 8 keeps leave and wider self-service.

### P4-D20 — Should occurrences be locked once attendance evidence exists? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (B).** Acknowledge and reconcile, with durable transactional recompute requests; approval is refused while recomputation is pending.

- **Evidence:** Phase 3 §14.1 says Phase 4 "will add an occurrence lock once evidence exists".
- **Options:**
  - **(A)** a hard lock;
  - **(B)** acknowledge and reconcile: a publication warning `ATTENDANCE_EVIDENCE_AFFECTED`, recomputation and approval invalidation;
  - **(C)** silent recomputation.
- **Recommended:** (B). See PHASE-3-INTEGRATION §4.
- **Database and API:** one additive warning code in Phase 3 publication, plus a same-transaction insert of recompute requests (review F5), so recomputation after commit is durable. Approval of an affected day is refused until its recompute completes.

### P4-D21 — Do Payroll Staff get attendance access in Phase 4? (Blocks: 4.1)

- **Owner decision (2026-11-18):** **APPROVED.** No Payroll Staff attendance access in Phase 4; read access is decided separately in Phase 6.

- **Recommended:** none in Phase 4. Read access to approved attendance is decided in Phase 6, together with P25 (minors).

### P4-D22 — How do background jobs run? (Blocks: 4.3)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** In-process scheduling with a database leader lock, durable job state (the recompute queue and detection records) and idempotent processing.

- **Options:**
  - **(a)** an in-process scheduler with a database leader lock;
  - **(b)** a Railway cron calling an authenticated internal endpoint;
  - **(c)** no jobs: detection only when data is read.
- **Recommended:** (a). No Redis, consistent with CLAUDE.md. Detection runs every 15 minutes and is idempotent.

### P4-D23 — What periods do timesheets use? (Blocks: 4.8)

- **Owner decision (2026-11-18):** **APPROVED.** Monday–Sunday weekly timesheets and custom ranges up to 31 days. Pay periods remain Phase 6.

- **Recommended:** a calendar week (Monday to Sunday) and custom ranges of up to 31 days. Pay periods come with Phase 6 pay groups.

### P4-D24 — How long is attendance data kept? (Blocks: 4.2, 4.3)

- **Owner decision (2026-11-18):** **APPROVED in part.** The short-lived authentication and replay data periods are approved (kiosk authentication attempts 90 days; nonces 5 minutes; interaction tokens until expiry; kiosk request keys 24 h). **Attendance-evidence retention is not decided:** it must follow a documented IOK records and privacy policy approved before production. Phase 4 neither declares indefinite retention as final policy nor deletes evidence automatically (ROADMAP §3).

- **Recommended:**
  - attendance evidence and audit: per a documented IOK records and privacy policy, approved before production (not decided here, and never deleted automatically);
  - kiosk request keys (replay): 24 hours;
  - kiosk authentication attempts: 90 days;
  - nonces: 5 minutes;
  - interaction tokens: until expiry.

### P4-D25 — Should direct time corrections of slot duties (SM5, "revisit before Phase 4") be built? (Blocks: 4.4)

- **Owner decision (2026-11-18):** **APPROVED.** The existing direct slot-duty correction restrictions are kept.

- **Recommended:**
  - keep direct edits refused. Corrections use cancel-and-create, handled by P4-D20 (B);
  - no new slot-correction workflow in Phase 4.

### P4-D26 — Are the performance targets acceptable? (Blocks: 4.9)

- **Owner decision (2026-11-18):** **APPROVED.** The Phase 4 performance targets in TEST-AND-ACCEPTANCE-PLAN §3. Every Phase 3 threshold is preserved.

- See TEST-AND-ACCEPTANCE-PLAN §3. No Phase 3 threshold changes.

### P4-D27 — What happens when a device's location differs from the assignment's work location? (Blocks: 4.5)

- **Owner decision (2026-11-18):** **APPROVED.** A work-location mismatch creates an INFO exception only.

- **Recommended:** an INFO exception only. Work locations are informational, and IOK staff move between buildings.

### P4-D28 — Must the author of a correction be different from the approver? (Blocks: 4.6)

- **Owner decision (2026-11-18):** **APPROVED.** Correction authors cannot approve the affected attendance, except through an explicitly authorized organization-level override with a documented reason. Employee self-approval remains prohibited without exception.

- **Recommended:** yes. The author of a manual entry or correction cannot approve the affected day, with an Owner or organization-level override that requires a reason.

### P4-D29 — Where do session-wide rules come from when a session spans different policies? (Blocks: A)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** Whole-session rules use the ORGANIZATION policy revision in force at the session start. Break classification remains assignment-specific.

- **Question:** maximum session length, the long-session threshold and required-break rules apply to one physical session, but a session can cover assignments with different policies (review F2).
- **Evidence:** the approved single-clock-in rule (one session for several assignments); whole-policy resolution is per assignment (ATTENDANCE-POLICY-ENGINE §4).
- **Options:**
  - **(a)** the ORGANIZATION default revision in force at the session start;
  - **(b)** the most restrictive value among the assignments' policies on the session date;
  - **(c)** the policy of the assignment whose segment contains the clock-in, falling back to (a).
- **Recommended:** (a). One predictable rule for all sessions; it does not change when a schedule is published mid-session. Paid or unpaid break classification is still per allocation (ARCHITECTURE §5), so pay-relevant detail is not lost.
- **Operational:** IOK sets these values once, in the organization default.
- **Security:** none.
- **Database and API:** `timed_sessions.session_rules_revision_id`; the detection job reads it.

### P4-D30 — May Phase 2 assignment mutations take the Person row lock? (Blocks: 4.3)

- **Owner decision (2026-11-18):** **APPROVED, option (a)**, in Batch 4.3, subject to lock-order analysis, deterministic concurrency tests and Phase 2 regression verification.

- **Question:** race 4.4 (CONCURRENCY) is cleanest if ending, transferring or cancelling an assignment locks the Person row, but that changes accepted Phase 2 code (review F13).
- **Evidence:** Phase 3 publication already locks Persons `FOR UPDATE` ascending; Phase 2 paths lock assignment and engagement rows.
- **Options:**
  - **(a)** add `persons FOR UPDATE` (ascending, before assignment rows) to Phase 2 assignment mutations, with a lock-order audit and a barrier test;
  - **(b)** no Phase 2 change: capture re-validates eligibility under its own lock, and the recompute request written by the assignment change reconciles afterwards (an event can briefly be captured for an assignment ending at the same instant, then flagged).
- **Recommended:** (a), as a separately reviewed item in 4.3. It gives a deterministic outcome; the lock analysis finds no new cycle.
- **Operational:** none.
- **Security:** none.
- **Database and API:** no schema change; a lock change in Phase 2 services, covered by the Phase 2 regression suites.

### P4-D31 — Do `attendance.manage` and `attendance.approve` keep their reserved meanings? (Blocks: 4.1)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** The proposed `attendance.manage` and `attendance.approve` semantics, with the approved separation-of-duties controls. The catalogue descriptions change in Batch 4.1, not before.

- **Question:** the reserved catalogue says manage = "propose corrections" and approve = "approve corrections". This package proposes manage = record and correct evidence directly, and approve = approve attendance days (review F16).
- **Options:**
  - **(a)** adopt the proposed meanings and update the catalogue descriptions;
  - **(b)** keep the reserved meanings: a manager's correction is a pending proposal until an approver accepts it, and day approval is a separate step.
- **Recommended:** (a), with P4-D28 (the correction author cannot approve the day) supplying the four-eyes control. (b) doubles the review steps for every missed punch.
- **Operational:** (b) adds a queue for supervisors.
- **Security:** both keep separation of duties; (b) is stricter.
- **Database and API:** catalogue description text; under (b), a correction-proposal state.

### P4-D32 — How do volunteer hours avoid two approval paths? (Blocks: 4.6)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** Phase 5 volunteer-service approval is the single approval path for volunteer hours. No duplicate attendance approval or payroll attribution.

- **Question:** Phase 5 adds volunteer service records with supervisor approval; Phase 4 approves attendance days. The same time must not be approved twice (review F18).
- **Evidence:** approved: designated supervisor approves volunteer service; prevent self-approval and double counting; walk-ins supported.
- **Options:**
  - **(a)** volunteer assignments are excluded from Phase 4 approvals; the Phase 5 service record is the only approval, referencing Phase 4 events and sessions; walk-ins without an assignment are Phase 5 records;
  - **(b)** Phase 4 approves the attendance and Phase 5 only certifies hours.
- **Recommended:** (a). It keeps one approval per hour of volunteer service.
- **Operational:** none in Phase 4.
- **Security:** prevents a double path for self-approval avoidance.
- **Database and API:** an engagement-type check in the approval service; the Phase 6 read objects exclude volunteer assignments.

### P4-D33 — Does PRESENCE scheduled time count in SA24's "unique scheduled" total? (Blocks: 4.5)

- **Owner decision (2026-11-18):** **APPROVED, option (a).** SA24 scheduled-hour totals include TIMED segments only; PRESENCE responsibilities are reported separately, as counts.

- **Question:** SA24 reports scheduled time; PRESENCE duties (Salah) have no worked duration (review F20).
- **Options:**
  - **(a)** count only TIMED segments in scheduled totals, and show PRESENCE duties as a count;
  - **(b)** count all published segments of any mode, as Phase 3 SA24 described.
- **Recommended:** (a). Scheduled and worked figures are then comparable, and an Imam's Salah duties do not inflate "scheduled hours". SA24's scenario (School and Hifdh) is unaffected.
- **Operational:** none.
- **Security:** none.
- **Database and API:** the read-model formula only.

## 1a. P4-O1 (decided 2026-11-19)

### P4-O1 — Do kiosk credentials need their own effective dates? (Blocks: 4.2)

- **Owner decision (2026-11-19):** **APPROVED, option (a).** No separate credential effective dates. PIN eligibility follows the Person's current eligible assignments and attendance policies. In addition, administrators must be able to **suspend and restore** PIN usability independently of assignment dates; suspension, credential reset and failed-attempt unlocking are distinct operations. Recorded in Batch 4.1; implemented in Batch 4.2.

- **Question:** HRMS-SPEC's KioskCredential lists "effectiveDates". The design instead makes a PIN usable only while the Person has a current assignment whose policy allows kiosk recording (KIOSK-SECURITY §4.6; REQUIREMENTS N4). No Owner decision addresses this explicitly (re-review finding 15).
- **Options:**
  - **(a)** no separate credential dates: eligibility follows assignments and policy; administrators can still suspend a PIN by resetting or unlocking;
  - **(b)** add optional `valid_from` and `valid_to` on the identity, checked in addition to (a).
- **Recommended:** (a). It cannot drift from assignment dates. (b) is additive and can be added later without migration risk.
- **Operational, security, database and API:** (b) adds two nullable columns and one check in identification; no other change.

## 2. Carried-forward Phase 3 restrictions (deadlines unchanged)

The Phase 3 restrictions are preserved: F8, F3, D-5, D-7, D-8, D-10, D-G13, P38C-L2 and D-4, together with the accepted residuals and the operational restrictions. Their deadlines are unchanged.

How each applies to Phase 4 is mapped in [`ROADMAP.md`](ROADMAP.md) §3:

- **before Phase 4 development:** none;
- **before attendance production:** F8, F3, D-5, D-7, D-10, P38C-L2 and the operational restrictions, plus the kiosk secrets and the Phase 4 production prerequisites P4-R1 to P4-R3 (ROADMAP §3);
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
