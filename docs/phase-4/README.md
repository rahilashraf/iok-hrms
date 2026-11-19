# IOK-HRMS — Phase 4 Planning Package: Attendance, Policy Engine and Kiosks

**Status: architecture formally APPROVED by the Owner on 2026-11-19 ([`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0a), with decisions P4-D1–P4-D34 and P4-O1.** **Batch 4.1 (attendance domain and policy foundation) is authorized and implemented on its feature branch** ([`BATCH-4.1-NOTES.md`](BATCH-4.1-NOTES.md)). Every other batch needs separate authorization. Production deployment and safeguarding activation are not authorized.

|               |                                                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline      | `main` at `f64d9bba881ec9183b82c45b0f82ef01a61c8078` (tree `df7b817910f9ee63a91785667e591ca174c285d0`, rahilashraf/iok-hrms#38)        |
| Phase 3       | Functionality **accepted** by the Owner on 2026-11-18 ([`../phase-3/PHASE-3-ACCEPTANCE.md`](../phase-3/PHASE-3-ACCEPTANCE.md) §00)     |
| Authorization | Phase 4 architecture approved (2026-11-19); Batch 4.1 authorized; later batches not authorized                                         |
| Production    | Not approved. Every Phase 3 pre-production and safeguarding restriction remains in force ([`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §2) |

## How to read this package

Each document separates three kinds of statement:

- **[Approved]**: an Owner requirement or decision already on record, with its source (CLAUDE.md, HRMS-SPEC, DECISIONS, IMPLEMENTATION-PLAN, the Phase 2/3 decision registers). These are not reopened.
- **[Existing]**: something already built in Phases 1–3 that Phase 4 reuses.
- **[Proposed]**: this package's design. Since the Owner's approval of 2026-11-18, every [Proposed] item is the **approved design baseline**, as decided in OPEN-DECISIONS §0. Exact table, column and route names remain candidates until each batch's review.

Owner decisions are recorded once, in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md), as `P4-D*`. Other documents refer to them by id.

## Documents

| #   | Document                                                         | Contents                                                                                                                                                                                                         |
| --- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | [`README.md`](README.md)                                         | This index and the summary                                                                                                                                                                                       |
| 2   | [`REQUIREMENTS.md`](REQUIREMENTS.md)                             | Approved requirements with sources; the reconciliation of existing capabilities, approved requirements, proposals and decisions; the IOK operating model                                                         |
| 3   | [`ARCHITECTURE.md`](ARCHITECTURE.md)                             | Module structure, the three data layers (evidence, derivation, review), the timed and presence models, allocations, breaks, exceptions, corrections, approvals, timesheets, the threat model summary, operations |
| 4   | [`ATTENDANCE-POLICY-ENGINE.md`](ATTENDANCE-POLICY-ENGINE.md)     | Policy content, versions, bindings, precedence, conflict rules, resolution, reproducibility, recalculation                                                                                                       |
| 5   | [`KIOSK-SECURITY.md`](KIOSK-SECURITY.md)                         | Device lifecycle and credentials, on-site enforcement, PIN design, kiosk interaction tokens, the threat model and controls                                                                                       |
| 6   | [`DATA-MODEL.md`](DATA-MODEL.md)                                 | Proposed tables, relationships, constraints, indexes, state diagrams, immutability, the migration sequence                                                                                                       |
| 7   | [`API-CONTRACTS.md`](API-CONTRACTS.md)                           | Proposed endpoints with contracts, authorization, idempotency, errors, privacy, transactions and audit                                                                                                           |
| 8   | [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md)         | The permission matrix, role defaults, scopes, protected data, separation of duties                                                                                                                               |
| 9   | [`FRONTEND-AND-UX.md`](FRONTEND-AND-UX.md)                       | Navigation, pages, kiosk flows and wireframes (portrait and landscape), states, accessibility                                                                                                                    |
| 10  | [`CONCURRENCY-AND-INVARIANTS.md`](CONCURRENCY-AND-INVARIANTS.md) | Invariants (database and API), lock ordering, races, idempotency and replay, deterministic concurrency tests                                                                                                     |
| 11  | [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md)     | The numbered acceptance matrix (AT1–AT87) with assertions and verification layers; performance targets                                                                                                           |
| 12  | [`ROADMAP.md`](ROADMAP.md)                                       | The proposed batches, dependencies and authorization gates                                                                                                                                                       |
| 13  | [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                         | The consolidated Owner decision register; carried-forward Phase 3 restrictions                                                                                                                                   |
| 14  | [`PHASE-3-INTEGRATION.md`](PHASE-3-INTEGRATION.md)               | How Phase 4 consumes the accepted scheduling contract (`ExpectedWorkSegment`), schedule changes after capture, SA24                                                                                              |
| —   | [`ARCHITECTURE-REVIEW.md`](ARCHITECTURE-REVIEW.md)               | The independent read-only architecture review of this package and its dispositions                                                                                                                               |

## Summary of the proposed architecture

1. **Evidence is append-only.** Every captured attendance fact is an immutable `attendance_events` row, timestamped by the server. This covers clock-in, clock-out, break start and end, presence confirmations, manual entries, corrections and voids. Corrections and voids are new events that point at the event they change. Nothing is deleted automatically; retention follows the IOK policy required before production (P4-R1).
2. **State is derived and replaceable.** Physical timed sessions, breaks and presence confirmations are maintained from the events. The same transaction that appends an event updates them, so the current state is always consistent and can be rebuilt from the evidence.
3. **One physical session per Person.** A partial unique index allows at most one open timed session per Person, satisfying the single-clock-in rule. Presence confirmations are a separate record and never open, close or interrupt a timed session.
4. **Allocations attribute time; they never create it.** A session is intersected with the Person's published `ExpectedWorkSegment`s for TIMED assignments. Each overlapping segment receives an allocation. Unique worked time is the union of the physical intervals minus breaks, computed at Person level, so attributed time can exceed unique time (School 08:30–15:30 plus Hifdh 11:00–13:00 gives 7 h unique and 9 h attributed). Time that matches no TIMED segment, or matches ambiguously, stays **unallocated and flagged**. It is never guessed.
5. **Policy is versioned and resolved per assignment.** It is resolved through the approved precedence (assignment, then position, then department, which is skipped because departments do not exist, then organization). A program level sits below position (P4-D1, approved). Each derived record stores the policy revision it used, so history is reproducible. Changing a policy never rewrites approved history without an explicit, audited recalculation.
6. **Kiosks are registered devices, not URLs.** An administrator with `kiosks.manage` enrols a tablet with a one-time code. The device holds a credential that the server can rotate and revoke (P4-D6). Employees identify themselves with an attendance number plus PIN (P4-D3). PINs are hashed with Argon2id and a server pepper, and rate-limited per Person and per device. A successful PIN yields a short-lived, single-purpose interaction token, never a web session.
7. **Review is separate from evidence.** Exceptions, employee correction requests, administrator corrections and attendance approvals are their own records. An approval is bound to the exact derived state of one assignment-day, including the Person-level session times it depends on, and any later change invalidates it. Every change to a derivation input writes a durable recompute request in the same transaction, and a day cannot be approved while one is pending.
8. **Integration boundaries.** Phase 4 consumes Phase 3 published schedules only. Phase 5 volunteer attendance will reuse the evidence and session layers through a defined boundary. Phase 6 compensation consumes approved attendance and never reads raw kiosk events. Phase 8 leave will supply absence context.

## Implementation batches (approved for planning; each batch needs separate authorization)

| Batch | Scope                                                                                                                       |
| ----- | --------------------------------------------------------------------------------------------------------------------------- |
| 4.1   | Attendance domain foundation: permissions, policy model and resolution, shared contracts, invariants, device actor in audit |
| 4.2   | Registered kiosks and PIN credentials                                                                                       |
| 4.3   | Raw events, timed sessions and breaks                                                                                       |
| 4.4   | Presence confirmations                                                                                                      |
| 4.5   | Expected work and shared allocations; SA24 totals                                                                           |
| 4.6   | Exceptions, corrections and approvals                                                                                       |
| 4.7   | Kiosk frontend                                                                                                              |
| 4.8   | Administration and employee frontend                                                                                        |
| 4.9   | Integration and final acceptance                                                                                            |

See [`ROADMAP.md`](ROADMAP.md) for dependencies and gates.

## What this package does not do

- It does not implement anything, create migrations or change configuration.
- It does not invent business policy. The policies it relies on are Owner decisions (OPEN-DECISIONS §0). The values IOK chooses for its policies (grace periods, break rules, presence windows per policy) are configuration set by IOK, and attendance-evidence retention awaits an IOK records and privacy policy (P4-R1).
- It does not change any Phase 3 threshold or restriction. It plans two approved, additive changes to earlier phases, each made only in its authorized batch: the `ATTENDANCE_EVIDENCE_AFFECTED` publication warning and recompute requests (P4-D20), and the Person lock in Phase 2 assignment mutations (P4-D30).
