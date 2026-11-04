# IOK-HRMS — Phase 2 Design Package: Organization & Workforce (Revision 2)

Status: **architecture approved 2026-11-04 (PR #13 review), with the Batch 2.1 decisions and
specification deviations D1–D6. Later-batch decisions remain open. Nothing is implemented.**

- No migration, endpoint, page or permission activation exists for Phase 2.
- Implementation starts only after IOK explicitly approves this design and the decisions it
  depends on.

|            |                                                                                       |
| ---------- | ------------------------------------------------------------------------------------- |
| Baseline   | `main` at `8f6cf23` (Phase 1 complete and merged)                                     |
| Revision 1 | `2f349a9`                                                                             |
| Revision 2 | Incorporates IOK's review and the approved organizational clarification of 2026-11-04 |

## Start here

[`DESIGN-REVIEW-SUMMARY.md`](DESIGN-REVIEW-SUMMARY.md): what changed, the six specification
deviations, the decisions needed before Batch 2.1, and the readiness recommendation.

## Documents

| #   | Deliverable                                                                                                                                                                   | File                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| —   | Design review summary                                                                                                                                                         | [`DESIGN-REVIEW-SUMMARY.md`](DESIGN-REVIEW-SUMMARY.md)       |
| 1   | Architecture: Phase 1 audit, organization and programs, Person, engagements, assignments, supervision, scopes, documents, qualifications, frontend, cross-phase compatibility | [`ARCHITECTURE.md`](ARCHITECTURE.md)                         |
| 2   | Proposed Prisma schema, constraints, indexing, locking, migration strategy                                                                                                    | [`DATA-MODEL.md`](DATA-MODEL.md)                             |
| 3   | API contract matrix                                                                                                                                                           | [`API-CONTRACTS.md`](API-CONTRACTS.md)                       |
| 4   | Permission and scope matrix                                                                                                                                                   | [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md)     |
| 5   | Test and acceptance plan (A1–A21)                                                                                                                                             | [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md) |
| 6   | Batch roadmap and dependency graph                                                                                                                                            | [`ROADMAP.md`](ROADMAP.md)                                   |
| 7   | Decision register (confirmed, before 2.1, later) and spec deviations                                                                                                          | [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                     |

## Labels

| Label             | Meaning                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| **[Confirmed]**   | Stated in `CLAUDE.md`, `HRMS-SPEC.md`, `DECISIONS.md`, `IMPLEMENTATION-PLAN.md`, or IOK's approved clarifications |
| **[Existing]**    | Phase 1 behaviour in `main`, preserved                                                                            |
| **[Proposal]**    | A design choice awaiting approval                                                                                 |
| **[Decision Pn]** | An open decision in [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md)                                                      |
| **Dn**            | One of the six specification deviations                                                                           |

## Naming used consistently across the package

| Concept                           | Name                                                                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Organization                      | `Organization` (singleton: Institute of Knowledge Foundation)                                                                                                                                                                                          |
| Legal employer                    | `LegalEmployer` (one seeded row: Institute of Knowledge Foundation)                                                                                                                                                                                    |
| Operational units                 | `Program`, `ProgramWorkLocation`, `ProgramOversight`                                                                                                                                                                                                   |
| Jobs and sites                    | `Position`, `WorkLocation`                                                                                                                                                                                                                             |
| People                            | `Person` (+ `PersonProtectedDetails`, `PersonContactPoint`, `PersonEmergencyContact`)                                                                                                                                                                  |
| Relationships and work            | `Engagement`, `Assignment`, `SupervisionRelationship`                                                                                                                                                                                                  |
| Documents                         | `DocumentCategory`, `WorkforceDocument`, `WorkforceDocumentVersion`, `DocumentVerification`                                                                                                                                                            |
| Qualifications                    | `QualificationType`, `PersonQualification`, `QualificationVerification`, `EligibilityRequirement`                                                                                                                                                      |
| Permissions (new)                 | `organization.read`, `organization.manage`, `organization.manage_identity` (OWNER only), `workforce.read_protected`, `workforce.read_minors`, `documents.read`, `documents.read_restricted`, `documents.manage`, `documents.verify`, `workforce.merge` |
| Permissions (reserved, activated) | `workforce.read`, `workforce.manage` (narrowed to Org), `assignments.manage`                                                                                                                                                                           |
| Active scopes in Phase 2          | ORGANIZATION, SELF, PROGRAM, ASSIGNED_PEOPLE (DEPARTMENT inert)                                                                                                                                                                                        |
