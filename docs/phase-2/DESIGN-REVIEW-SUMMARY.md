# Phase 2 Design Review Summary (Revision 2)

Status: **architecture approved by IOK on 2026-11-04 (PR #13 review)**, with the Batch 2.1
decisions, the D1–D6 deviations and the protected-legal-identity safeguard. Later-batch decisions
remain open. Documentation only; nothing is implemented.

## 1. Approved business clarifications (2026-11-04)

These are recorded in `docs/DECISIONS.md`, and the factual correction is applied to
`docs/HRMS-SPEC.md` §2–§3 and §10:

1. One organization: **Institute of Knowledge Foundation (IOK)**.
2. Institute of Knowledge Foundation is the **sole current legal employer**. Programs are not
   employers.
3. **Programs are the primary operational units:** IOK Masjid, IOK Islamic School, Weekend
   School, Full-Time Hifdh and future programs, all configured rather than hardcoded.
4. **Departments are optional.** Nothing requires them.
5. Staff may work across multiple programs with one Person.
6. One employment engagement may hold assignments in several programs.
7. Programs never create separate employment relationships.

## 2. Major design revisions

| Area                         | Revision 1                                                                   | Revision 2                                                                                                                                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operational units            | Departments and programs equal; assignments needed a department or a program | **Program-centric.** Assignments require a program. **Departments deferred** (no table, API or UI); the DEPARTMENT scope stays inert                                                                                                                              |
| Legal employer               | Unseeded; full CRUD                                                          | One **seeded** Institute of Knowledge Foundation row, used by default for paid engagements. View and edit only. The abstraction is kept                                                                                                                           |
| Organization                 | Unconfirmed display name                                                     | Seeded "Institute of Knowledge Foundation"; singleton invariants documented; no tenant columns                                                                                                                                                                    |
| Concurrent engagements (P15) | Same kind and employer with overlapping dates **refused**                    | **Never refused for overlap.** Same-kind concurrency needs a confirmation and stored justification; idempotency keys stop replays; different kinds need no warning                                                                                                |
| Minors (P7)                  | Minor if declared, or by date of birth; otherwise visible                    | **Explicit age category required; UNKNOWN treated as protected**; contradictions resolve protectively; reclassification needs `read_minors`; date of birth not collected for every worker                                                                         |
| Supervision (P21)            | Assignment-only                                                              | **Assignment supervision + person (general) supervision + program oversight**, effective-dated, with cycle and self safeguards; none confers access                                                                                                               |
| Built-in Admin (P12)         | Protected details, minors, merge, verify and documents                       | **Least privilege:** organization structure, adult tier-1 records and non-restricted documents only. Sensitive powers come through explicit custom roles (HR Officer, Safeguarding Officer…)                                                                      |
| Scopes                       | DEPARTMENT, PROGRAM, ASSIGNED_PEOPLE                                         | **PROGRAM and ASSIGNED_PEOPLE** (DEPARTMENT inert). Cross-program isolation through assignment-level narrowing everywhere (lists, profile, engagements, history, documents)                                                                                       |
| Race protection              | Person row locks                                                             | Plus a **shared advisory lock** for workforce mutations against the existing **exclusive** lock for grant changes, so permission changes never interleave with scoped mutations                                                                                   |
| Documents                    | Verification columns on versions; storage provider open                      | Fully immutable versions + **append-only verification decisions**; per-category self-visibility and program visibility; **production refuses local storage and returns `503` until an approved provider exists**; malware scanning required before real documents |
| Eligibility (P27)            | Derived only                                                                 | Qualifications + **append-only verification decisions tied to qualification versions** + effective-dated requirements + derived current state; historical assessments deferred to the first phase that makes decisions                                            |
| Navigation                   | Mixed                                                                        | Workforce (Directory, People, Engagements & assignments, My team, My record); Administration (Programs, Positions, Work locations, Legal employer, Users and roles, Audit log)                                                                                    |
| Roadmap                      | 12 batches                                                                   | 13 batches. Supervision (2.7) is split from scope authorization (2.8); merge is optional (2.12)                                                                                                                                                                   |
| Acceptance                   | 16 scenarios                                                                 | **21 scenarios** (A21: protected legal identity) matching IOK's list, with positive and negative checks                                                                                                                                                           |

## 3. Six specification deviations

| ID  | Deviation                       | Disposition                                                                                                                                                              | Spec update on approval |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| D1  | `Location` → `WorkLocation`     | ✅ Approved and applied. Recommend approval: a genuine clash with the contracts' validation `location` and the HTTP `Location` header                                    | Yes                     |
| D2  | No `organizationId` columns     | ✅ Approved and applied. Recommend approval: the singleton is enforced by CHECK + unique index; no API takes an organization id; the employer is explicit on engagements | Yes                     |
| D3  | Supervision                     | ✅ Approved and applied. **Revised:** assignment and person supervision + program oversight; never access                                                                | Yes                     |
| D4  | Eligibility                     | ✅ Approved and applied. **Revised:** append-only verification evidence kept separately; current eligibility derived                                                     | Yes                     |
| D5  | Calendar-date effective periods | ✅ Approved and applied. Recommend approval: immune to daylight saving; Toronto local-date attribution for later timestamps                                              | Yes                     |
| D6  | Document + immutable versions   | ✅ Approved and applied. Recommend approval, subject to the storage decisions (P28, P30, P43)                                                                            | Yes                     |

The D1–D6 amendments are applied to `HRMS-SPEC.md` §2, §3 and §7 and recorded in `DECISIONS.md`.
Departments are marked optional and deferred.

## 4. Remaining unresolved decisions

The full register, with alternatives and consequences, is in
[`OPEN-DECISIONS.md`](OPEN-DECISIONS.md).

| Group                                          | IDs                                                                                  | Blocks                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------- |
| **Before Batch 2.1** (all approved 2026-11-04) | P34, P35, P5, P6, P36, P38, P47, P3, P12a                                            | 2.1                             |
| People and privacy                             | P7, P39, P8, P9, P13, P31, P32, P12b                                                 | 2.3                             |
| Self-edits                                     | P10                                                                                  | 2.6                             |
| Engagements and assignments                    | P15, P17, P18, P20, D5                                                               | 2.4                             |
| Supervision and access                         | P21, P33, P41, P45 (2.7); P40, P22, P11, P24 (2.8)                                   | 2.7, 2.8                        |
| Documents and qualifications                   | P23, P26, D6, P27, P44, P29, P43, P12c                                               | 2.10                            |
| Production only                                | P28 (storage provider and residency), P30 (scanning and encryption), P16 (retention) | Production use, not development |
| Optional or later                              | P14 (merge), P25 (Phase 6 payroll access)                                            | 2.12; Phase 6                   |

## 5. Recommended implementation sequence

| Batch | Scope                                          |
| ----- | ---------------------------------------------- |
| 2.1   | Organization and program API                   |
| 2.2   | Organization and program UI                    |
| 2.3   | Person core API                                |
| 2.4   | Engagements and assignments API                |
| 2.5   | Account linking API                            |
| 2.6   | Workforce UI                                   |
| 2.7   | Supervision and oversight API                  |
| 2.8   | Program and supervisor scope authorization API |
| 2.9   | Supervision and scoped-access UI               |
| 2.10  | Documents and qualifications API               |
| 2.11  | Documents and qualifications UI                |
| 2.12  | Merge (optional)                               |
| 2.13  | Integration and acceptance                     |

Each batch is backend → frontend → integration → tests → review, with an approval gate.
Details and the dependency graph are in [`ROADMAP.md`](ROADMAP.md).

## 6. Security and privacy considerations

- **Phase 1 guarantees preserved:**
  - authentication, Google Authenticator MFA (now required for every scoped grant), activation
    and recovery;
  - effective-dated grants, delegation, session revocation, last-Owner protection;
  - audit immutability, deny-by-default, optimistic concurrency;
  - the secure forwarder, redaction, and production configuration validation.
- **Five information tiers,** never mixed in a response, with a contract test that scans for
  leaks.
- **Age protection fails safe:** unknown age is protected; hidden records give `404`; list
  totals exclude them.
- **Cross-program isolation:** one predicate drives lists and single-resource checks (the
  parity test proves it), down to assignment level.
- **No self-acts:** no self-grant, self-link, self-supervision, self-designation,
  self-verification or self-merge. Transfers need coverage of both programs; reinstatement is
  organization-wide only.
- **Linking is privileged:**
  - it defines SELF, so it needs organization-wide `workforce.manage` + `users.manage` + account
    control;
  - unlinking immediately revokes grants anchored to the old Person;
  - existing accounts are unaffected.
- **Data minimization:**
  - no SIN, address, banking, medical data or photographs;
  - a date of birth only where needed;
  - emergency contacts optional and protected.
- **Documents are not production-ready.** Magic-byte checks are not safety. Real documents need
  an approved Canadian-resident provider, backups, encryption and malware scanning first.
- **Known gap:** Payroll Staff cannot see age-protected employees until P25 is decided in
  Phase 6.

## 7. Decisions for Batch 2.1: approved 2026-11-04

1. **P34:** the 13-batch roadmap.
2. **P35:** departments deferred entirely.
3. **P5 / D1:** `WorkLocation`.
4. **P6 / D2:** no organization ids; singleton organization.
5. **P36:** one seeded legal employer; no create or deactivate path.
6. **P38:** program operational dates and program–location links.
7. **P47:** single time zone (America/Toronto).
8. **P3:** free-text position category.
9. **P12a:** Admin holds `organization.read` and `organization.manage` for ordinary configuration.

**Approved safeguard: protected legal identity** (ARCHITECTURE §2.5):

| Item                                  | Rule                                                                                                                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Legal names                           | The organization's legal name and the legal employer's legal name change only through `organization.manage_identity`, a **non-delegable, OWNER-only** permission, with a reason, typed confirmation and audit (old and new values) |
| Employer status, time zone, singleton | Change only by reviewed migration                                                                                                                                                                                                  |
| Defence in depth                      | Strict contracts reject protected fields on ordinary routes; database triggers refuse protected-column changes on any other path                                                                                                   |
| Ordinary names                        | ADMIN edits display, short and operating names                                                                                                                                                                                     |
| Tests                                 | Acceptance scenario A21 and the Batch 2.1 tests cover each rule                                                                                                                                                                    |

## 8. Recommendation

The design is the **approved Phase 2 baseline**. Batch 2.1 (Organization and program structure
API) has every decision it needs, and may begin **only when IOK explicitly authorizes it**. It:

- adds new tables, two confirmed seed rows and three new permissions (one Owner-only);
- changes no Phase 1 behaviour.

Later-batch decisions stay open until their gates (§4). No implementation has begun.
