# IOK-HRMS — Phase 2 Design Package: Organization & Workforce

Status: **proposal for review (Phase 2, Task 1: design gate).** Nothing here is implemented.
No migration, endpoint or page exists for Phase 2. Implementation starts only after IOK
explicitly approves this plan and the decisions it depends on.

Baseline: `main` at `8f6cf23` (Phase 1 complete and merged).

## Documents

| #   | Deliverable                                                                                                                | File                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 1   | Architecture and design (audit of Phase 1, organization, person, engagement, assignment, supervision, documents, frontend) | [`ARCHITECTURE.md`](ARCHITECTURE.md)                         |
| 2   | Proposed Prisma schema and relationship design                                                                             | [`DATA-MODEL.md`](DATA-MODEL.md)                             |
| 3   | API contract matrix                                                                                                        | [`API-CONTRACTS.md`](API-CONTRACTS.md)                       |
| 4   | Permission and scope matrix                                                                                                | [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md)     |
| 5   | Test and acceptance plan                                                                                                   | [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md) |
| 6   | Batch-by-batch implementation roadmap                                                                                      | [`ROADMAP.md`](ROADMAP.md)                                   |
| 7   | Unresolved business decisions                                                                                              | [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                     |

## How to read these documents

Every statement is labelled with where it comes from:

| Label             | Meaning                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| **[Confirmed]**   | Stated in `CLAUDE.md`, `HRMS-SPEC.md`, `DECISIONS.md`, `IMPLEMENTATION-PLAN.md`, or the Phase 2 authorization |
| **[Existing]**    | Phase 1 behaviour already in `main`; Phase 2 must preserve it                                                 |
| **[Proposal]**    | A design choice made here; it becomes binding only once approved                                              |
| **[Decision Pn]** | Needs an IOK business decision, listed in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                            |

Where a proposal differs from the conceptual entities in `HRMS-SPEC.md` §3, the difference is
called out as a **spec deviation**. The specification says its entity names are "conceptual,
not a final Prisma migration".

## Summary of the proposal

- **One organization.**
  - A singleton `organizations` row holds the organization-wide settings (name, time zone).
  - Legal employers, departments, programs, positions and work locations are reference data
    for that one organization. There is no tenant column or tenant plumbing.
- **One Person per human being.**
  - People without accounts are first-class.
  - `users.person_id` is added as a nullable, unique, explicitly linked column. It is never
    matched automatically.
  - Personal details are split into tiers:
    - the **directory profile**;
    - **protected details**: date of birth, personal contacts and emergency contacts;
    - **documents**.

    Each tier needs its own permission.
- **Engagements, assignments and supervision are separate.**
  - **Engagement:** the relationship (employment, temporary paid, volunteer), with a legal
    employer when paid.
  - **Assignment:** the work (position, department and/or program, work location), with
    calendar-date effective periods.
  - **Assignment supervision:** effective-dated.
  - Overlapping assignments are allowed. Overlap authorization is Phase 3.
- **Scoped access.**
  - The DEPARTMENT, PROGRAM and ASSIGNED_PEOPLE scope resolvers are registered.
  - Each resolver checks a single target and also filters SQL lists. A parity test proves the
    two give the same answers.
  - Person and engagement changes stay organization-wide. Scoped managers manage assignments
    and supervisors inside their own unit.
- **Reserved permissions** (`workforce.read`, `workforce.manage`, `assignments.manage`) are
  activated one at a time, each in the batch whose endpoints enforce it, by an explicit
  migration. A small set of new permissions is proposed for the organization, protected
  details, minors, record merging and documents.
- **Documents.** Metadata and authorization live in PostgreSQL. File content sits behind a
  provider-neutral storage interface. The production provider is an IOK decision.
- **No pay, attendance, scheduling or eligibility decisions** are introduced in Phase 2.
- **12 small batches**, each backend → frontend → integration → tests → review, with an
  approval gate after every batch.
