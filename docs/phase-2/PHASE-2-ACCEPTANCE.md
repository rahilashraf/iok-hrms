# Phase 2 Acceptance Report (Batch 2.13)

**Status: evidence report for owner review. Phase 2 is NOT formally accepted.** Acceptance and
the merge of the Batch 2.13 PR are separate owner decisions.

**Security status:**

- **H1 is fixed.** H1 (an Administrator could link an account they controlled and read an
  adult's protected details and self-visible documents) is fixed under owner decision **B13-1**
  (approved 2026-11-08), with an attack-chain regression test that fails without the fix.
  Decisions B13-1 to B13-5 are approved and recorded.
- **A1 is fixed.** The re-review found a related High (A1): an Administrator could take over an
  already-linked account by recovering it. It is fixed under owner decision **B13-6** (approved
  2026-11-08). For a linked account, password reset, MFA reset, reactivation, invitation reissue
  and a new invitation now need organization-wide `workforce.read_protected`. The rule is enforced
  before any token exists, and the attack chains are tested. A second independent re-review found
  **no remaining High or Critical** (`BATCH-2.13-SECURITY-REVIEW.md`, "B13-6").
- **Pre-link credentials are closed (B13-8, approved 2026-11-08).** Linking ends every session,
  revokes and expires pending links, and stops a password whose provenance is not trusted
  together with its MFA factors. The database enforces it; unknown provenance fails closed.
- **Identity verification is enforced (B13-7).** Every recovery of a linked account records how
  identity was verified, before any link exists.
- **Independent re-review of B13-7/B13-8:** no Critical or High administrator escalation remains.
  Its Medium and Low findings were fixed and mutation-checked
  (`BATCH-2.13-SECURITY-REVIEW.md`, "B13-7 and B13-8").
- **Not production-ready (blocks production use, not Phase 2 code acceptance):** recovery links
  for linked accounts are delivered manually to the authorized Owner or HR Officer. This is a
  **High operational risk**: an authorized operator could impersonate the employee. It is accepted
  only as an interim process for controlled testing (B13-7). Production requires delivery to a
  previously verified, employee-controlled channel, which is not built.
- **Phase 2 acceptance criteria:** no open Blocker, Critical or High **code** finding remains;
  the remaining High is operational and explicitly gated before production. Everything is ready
  for the owner's acceptance review. Phase 2 is **not** formally accepted: that is the owner's
  decision.

| Item            | Value                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline        | `main` at `a29225a8c4066db59f10c46595e1e87d9aba6f64` (15/15 checks passed before any change)                                                                            |
| Verified commit | `c4aeb3d` (after decision B13-6; 15/15 checks); see `BATCH-2.13-LOCAL-VERIFICATION.md`                                                                                  |
| Plan            | `TEST-AND-ACCEPTANCE-PLAN.md` §3 (A1–A21), §4 (races), §5–§7. This report lives in `docs/phase-2/` as the Batch 2.13 instruction requires (the plan's §7 named `docs/`) |
| Data            | Synthetic only (generated names, `example.test` emails, generated PDF/PNG/JPEG); disposable local `*_test` databases                                                    |
| Statuses        | PASS (supporting automated evidence cited), FAIL, BLOCKED, DEFERRED, NOT YET VERIFIED                                                                                   |

**Evidence keys:**

- **Browser tests** are in `apps/web/e2e/`.
- **API integration tests** (`*.int-spec`) are in `apps/api/test/`, against real PostgreSQL. Short
  names used below:

| Key      | File                                                |
| -------- | --------------------------------------------------- |
| `work`   | `work.int-spec.ts`                                  |
| `scoped` | `scoped-access.int-spec.ts`                         |
| `people` | `people.int-spec.ts`                                |
| `org`    | `organization.int-spec.ts`                          |
| `qual`   | `qualifications.int-spec.ts`                        |
| `docs`   | `documents.int-spec.ts`                             |
| `link`   | `account-link.int-spec.ts`                          |
| `accept` | `phase2-acceptance.int-spec.ts` (new in Batch 2.13) |

## 1. Acceptance scenarios A1–A21

| #   | Scenario (decisions)                                            | Implementation                                                                                                             | API evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Browser evidence                                                                                                                                                                                           | Result                                                                                            |
| --- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| A1  | One Person, simultaneous assignments in two programs (P15, P20) | `work.service.ts`; workforce directory and profile                                                                         | `work` "A1/A2/A3: one Person, one employment, current assignments in two programs and positions"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `workforce.e2e` "A1–A3, A20 …"; `workforce-lifecycle.e2e` step "one Person, one engagement, two programs"                                                                                                  | **PASS**                                                                                          |
| A2  | One employment engagement covering two programs                 | as A1                                                                                                                      | `work` A1/A2/A3 (one engagement id shared)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `workforce-lifecycle.e2e` (engagement list = one engagement)                                                                                                                                               | **PASS**                                                                                          |
| A3  | Different positions across programs                             | as A1                                                                                                                      | `work` A1/A2/A3 (position filter)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `workforce.e2e` "A1–A3, A20 …"                                                                                                                                                                             | **PASS**                                                                                          |
| A4  | Paid staff who also volunteer (P15)                             | Engagement kinds; volunteer has no employer (DB check)                                                                     | `work` "A4: employment and volunteering at once, without a warning; volunteers have no employer" (employer → `400`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `workforce.e2e` "A4–A6 …"                                                                                                                                                                                  | **PASS**                                                                                          |
| A5  | Supply work alongside permanent teaching; no pay fields         | SUPPLY_POOL under EMPLOYMENT and TEMPORARY_PAID                                                                            | `work` "A5 …" (no pay columns; `hourlyRate` refused); **`accept` "A5: … carry no pay, rate or compensation field"** (recursive key scan of 7 workforce responses)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `workforce.e2e` "A4–A6 …"                                                                                                                                                                                  | **PASS**                                                                                          |
| A6  | Concurrent engagements with justification (P15)                 | `409 POSSIBLE_DUPLICATE`, justification audited, idempotent replay                                                         | `work` "A6: a concurrent same-kind engagement needs a justification, audited; replays never duplicate"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `workforce.e2e` "A4–A6 …"                                                                                                                                                                                  | **PASS**                                                                                          |
| A7  | Person without an HRMS account                                  | Persons independent of users                                                                                               | **`accept` "A7: a volunteer without an account is fully manageable, with general supervision"** (volunteer, no employer, assignment, general supervision by S, no `users` row, `hasAccount=false`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `workforce.e2e` "A7: an unlinked volunteer with an assignment; directory account filter"                                                                                                                   | **PASS**                                                                                          |
| A8  | Explicit linking and unlinking (Batch 2.5, amended by B13-1)    | `account-link.service.ts`; SELF via `/me/*`                                                                                | `link` "A8: explicit linking and unlinking" (an HR Officer links via an exact suggestion; B13-8: sessions end at link, SELF after signing in again; unlink revokes identity grants, unlinked account keeps working; own protected-detail read audited) and "link refusals" (ordinary Admin `403` (B13-1), self-link, Owner/Payroll account, deactivated, hidden Person, double link); **`account-link-escalation.int-spec`** (B13-1 attack chain: Admin-controlled account cannot be linked, cannot replace a genuine link, reaches no protected details or self-visible/restricted documents; Owner and HR Officer link and unlink; constraints hold; audit without values); `scoped` "unlink revokes the supervisor grant…" | `workforce.e2e` "A8: link through a suggestion, My Record, deactivation warning and unlink" (ordinary Admin is offered no link action; the HR Officer links); `workforce-lifecycle.e2e` (link → My Record) | **PASS** (as amended by B13-1 and B13-8)                                                          |
| A9  | Program-scoped directory and profile (P22, Q1)                  | `scope-coverage.ts` PROGRAM predicates                                                                                     | `scoped` "A9: program-scoped directory and profile (cross-program isolation)" (4 tests incl. history)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `scoped-ui.e2e` "A9: program-scoped isolation" (3 tests); `workforce-lifecycle.e2e` "scoped readers see only their part of the same Person"                                                                | **PASS**                                                                                          |
| A10 | Supervisor-specific access (P40, P45)                           | ASSIGNED_PEOPLE predicates; designations give no access                                                                    | `scoped` "A10: supervisor-specific access (ASSIGNED_PEOPLE)" (3 tests); `supervision.int-spec` "self-designation … (audited)"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `scoped-ui.e2e` "A10 …"; `workforce-lifecycle.e2e` (coordinator designation adds nothing)                                                                                                                  | **PASS**                                                                                          |
| A11 | Access revocation after assignment changes (P22)                | Coverage evaluated per request; transfer needs both programs                                                               | `scoped` "A11 …" (the labelled test cancels; the end-date case is `scoped-concurrency` "assignment ending vs PROGRAM access: ended yesterday is outside the scope today" and `scoped-dates.int-spec`); `scoped` "transfers need both programs: refused and audited as cross_program_transfer"; "revoked and expired grants stop working on the next request"; "finding 1: PROGRAM manage never changes ended work"                                                                                                                                                                                                                                                                                                            | `scoped-ui.e2e` "A11 …" and "revoked and expired grants …"; `workforce-lifecycle.e2e` (transfer, revocation, expiry, deactivation)                                                                         | **PASS**                                                                                          |
| A12 | Minor and unknown-age protection (P39)                          | `person_age_protected` SQL function everywhere                                                                             | `people` "lists visible Persons only; totals, search and paging never reveal hidden ones", "hidden and missing Persons both give 404", "a date of birth that would change the age status needs read_minors" (`ageConflict`), "a KNOWN_MINOR with an adult date of birth stays protected" (Admin reclassification `403`); `scoped` "age protection: a program grant does not reveal minors…"                                                                                                                                                                                                                                                                                                                                   | `workforce.e2e` "A12 …"; `scoped-ui.e2e` "protected minor …"                                                                                                                                               | **PASS**                                                                                          |
| A13 | Restricted documents (P23, P12c, Decision 12)                   | `document-access.ts`                                                                                                       | `docs` "A13: restricted documents and scoped visibility" (incl. `/me`, download authorization, audit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `workforce-documents.e2e` "A13 …" (7 tests); `workforce-lifecycle.e2e` "documents follow assignment and category visibility"                                                                               | **PASS**                                                                                          |
| A14 | Historical qualification verification kept (D4, Decision 13)    | Append-only decisions tied to versions; derived eligibility                                                                | `qual` "A14: qualification history across expiry" (clock advanced); **`accept` "A14: the plan sequence …"** (verify v1 → clock past 2027-01-31 → EXPIRED with decision kept → expiry corrected → v2 unverified, stale v1 `409` → re-verify tied to v2; **the Person** refused as self-verification). The uploader/recorder refusal under separation of duties: `qual` "verification needs the current version, separation of duties and same-person evidence"                                                                                                                                                                                                                                                                 | `workforce-documents.e2e` "A14: qualifications, evidence and eligibility …"                                                                                                                                | **PASS**                                                                                          |
| A15 | Duplicate detection (P13) **and** optional merge (P14)          | Detection: deterministic, token, review row. Merge: **not implemented** (no route; `workforce.merge` not in the catalogue) | Detection: `people` "duplicate detection (P13)" (3 tests); `people-duplicate-privacy.int-spec`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `workforce.e2e` "duplicate confirmation …"                                                                                                                                                                 | Detection **PASS**; merge **DEFERRED** (P14 open; Batch 2.12 not authorized)                      |
| A16 | Concurrent administrative edits                                 | Optimistic versions; advisory locks                                                                                        | **`accept` "A16: two Admins editing the same Person version at once"**; `people-concurrency` "two simultaneous identical creations"; `qual` "concurrent verifiers: exactly one decision is recorded"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `workforce.e2e` "a stale edit is not saved …"                                                                                                                                                              | **PASS** (edits and creations); the verifier race covers identical decisions only (pending B13-2) |
| A17 | No Phase 1 regressions; `person_id` NULL; MFA for unit grants   | Phase 1 suites unchanged                                                                                                   | Full Phase 1 integration suites green (`BATCH-2.13-LOCAL-VERIFICATION.md`); Phase 1 tests changed only additively (`a11y.e2e` reflow now creates a long role name) and Phase 1 UI changed only in reflow CSS; `account-link-migration` (no account linked by migration); **`accept` "A17: PROGRAM and ASSIGNED_PEOPLE grants require MFA at sign-in; SELF-only does not"**                                                                                                                                                                                                                                                                                                                                                    | `phase1.e2e`, `auth.e2e`, `admin.e2e`, `a11y.e2e`, `links.e2e`, `proxy.e2e`, `shell.e2e` green; backup rehearsal 15th check                                                                                | **PASS**                                                                                          |
| A18 | No payroll, scheduling or attendance                            | Permissions RESERVED only                                                                                                  | `permissions.spec` (catalogue); **`accept` "A18 …"** (whole-schema table/column scan; later-phase permissions RESERVED); **`route-protection` "A18/A19: no payroll … or department route exists, and no route enforces a RESERVED permission"**                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Navigation never offers them as working links (`auth.e2e`, Batch 7 decision)                                                                                                                               | **PASS**                                                                                          |
| A19 | No Department records required                                  | No department table or route                                                                                               | `scoped` "PROGRAM grants need an active program; DEPARTMENT and malformed scopes are refused"; `access-administration`; `organization-migration` (no department tables); **`route-protection` A18/A19** (no department route)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Every browser world has no department                                                                                                                                                                      | **PASS**                                                                                          |
| A20 | One legal employer across programs                              | Seeded singleton employer                                                                                                  | `work` "A20: paid engagements use the sole legal employer; unknown employers are refused; it cannot be deactivated"; `org` (deactivate route `404`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `workforce.e2e` "A1–A3, A20 …"                                                                                                                                                                             | **PASS**                                                                                          |
| A21 | Protected legal identity                                        | Identity routes, trigger backstop, non-delegable permission                                                                | `org` "lets Admin change the ordinary display and short names…", "rejects protected fields on the ordinary route", "refuses Admin, Employee and Payroll Staff on both identity routes, audited", "validates the typed confirmation…", Owner changes (audited old→new), "cannot be given to ADMIN or a custom role (non-delegable)", "database backstop …"                                                                                                                                                                                                                                                                                                                                                                     | `organization.e2e` "Admin manages ordinary organization information but not the protected legal name", "Owner completes a protected identity change …"                                                     | **PASS**                                                                                          |

**Summary:** 20 scenarios PASS. A15 is split: detection PASS, merge DEFERRED. No FAIL. A8 is
assessed under the amended rule (B13-1).

## 2. Concurrency (§4)

| Race                                  | Evidence                                                                                                      | Result                                                                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two Admins editing one Person         | `accept` A16 (two ADMIN accounts); `people-concurrency` "two edits of the same version: exactly one succeeds" | **PASS**                                                                                                                                                                                                                         |
| Two identical Person creations        | `people-concurrency` "two simultaneous identical creations: one Person, one POSSIBLE_DUPLICATE" (+2 variants) | **PASS**                                                                                                                                                                                                                         |
| Two concurrent EMPLOYMENT creations   | `work-concurrency` "two simultaneous same-kind engagements…"                                                  | **PASS**                                                                                                                                                                                                                         |
| End engagement vs add assignment      | `work-concurrency` "ending an engagement while an assignment is added…"                                       | **PASS**                                                                                                                                                                                                                         |
| Transfer vs PROGRAM grant revocation  | `scoped-concurrency` "grant revocation vs transfer…"                                                          | **PASS**                                                                                                                                                                                                                         |
| Link one account to two Persons       | `account-link-concurrency` "1. two administrators link one account to different Persons: exactly one wins"    | **PASS**                                                                                                                                                                                                                         |
| Unlink vs ASSIGNED_PEOPLE in use      | `scoped-concurrency` "account unlink vs ASSIGNED_PEOPLE access…"; `account-link-concurrency` 8 and 10         | **PASS**                                                                                                                                                                                                                         |
| Program deactivation vs PROGRAM grant | `scoped-concurrency` "program deactivation vs grant creation…" and "a grant created first blocks…"            | **PASS**                                                                                                                                                                                                                         |
| Concurrent supervision cycle          | `supervision-concurrency` "two simultaneous general relationships forming a 2-cycle…" and the 3-Person case   | **PASS**                                                                                                                                                                                                                         |
| Two verifiers on one version          | `qual` "concurrent verifiers: exactly one decision is recorded"; stale version `409`                          | **PASS** under B13-2 (ratified): identical decisions `409` (concurrent and consecutive), a change appended; tested for qualifications and document versions (`accept` "B13-2 …"). Concurrent _differing_ decisions are not raced |
| Merge vs edit                         | —                                                                                                             | **DEFERRED** (no merge; P14)                                                                                                                                                                                                     |

## 3. Cross-module integration

`apps/web/e2e/workforce-lifecycle.e2e.ts` runs one Person's whole Phase 2 life against the real
API, checked at every step for:

- every reader: Owner, Admin, verifier, two PROGRAM managers, an ASSIGNED_PEOPLE supervisor and
  the Person;
- lists, counts, profile pages, the expiring report, self-service and navigation.

**Steps:**

1. Creation; one EMPLOYMENT engagement; assignments in two programs.
2. Explicit account link: My Record and `/me/assignments`.
3. Assignment supervision, plus a program-coordinator designation that adds no access.
4. PROGRAM and ASSIGNED_PEOPLE grants through `POST /access/grants`, with MFA enrolment at
   sign-in.
5. Documents:
   - person-level (not program-visible);
   - assignment-linked;
   - program-visible with expiry, visible to exactly the right readers and in the expiring report.
6. A qualification verified with evidence; a program requirement derived as **Met**.
7. A transfer between programs. The Weekend manager loses the Person (`404`, directory total 0).
   The supervision continues, the requirement no longer applies, and `/me` follows.
8. Grant revocation (next request refused; navigation drops My Team).
9. Grant expiry (works until `validUntil`, then refused).
10. Account deactivation. Sessions end (`401`); the records, supervision history and the transfer
    revision remain for organization readers.

**Result: PASS.** It also passes twice in a row in the same database.

## 4. Accessibility (target WCAG 2.2 A/AA)

| Check                                                                                                               | Evidence                                                                                                                                                                        | Result                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| axe (wcag2a/aa, 21a/aa, 22aa), every Phase 1 page and dialog                                                        | `a11y.e2e` desktop and mobile                                                                                                                                                   | **PASS**                                                                                                                          |
| axe, every Phase 2 page as its reader (19 page/reader pairs)                                                        | **`a11y-phase2.e2e`** desktop and mobile                                                                                                                                        | **PASS** (0 violations)                                                                                                           |
| axe, Phase 2 dialogs                                                                                                | `organization.e2e` (desktop, tablet, mobile), `workforce.e2e`, `scoped-ui.e2e`, `workforce-documents.e2e` (upload, review, decision, category, requirement dialogs)             | **PASS**                                                                                                                          |
| Reflow at 320 CSS px (1.4.10)                                                                                       | `a11y.e2e` (Phase 1, now with a long custom role name); `a11y-phase2.e2e` (every Phase 2 page)                                                                                  | **PASS after fixes:** legal employer, My Team and long role names in Users and user detail overflowed; fixed and mutation-checked |
| Keyboard, focus order, dialog focus                                                                                 | Every browser suite drives dialogs by keyboard-accessible roles; dialogs are native modal `<dialog>` elements (the page behind is inert); file picker focus return (Batch 2.11) | **PASS (automated)**                                                                                                              |
| Labels, instructions, error messages, status messages, upload progress                                              | Form labels and `aria-describedby` checked by axe; `role="alert"`/`aria-live` for errors and summaries; progress bar with `aria-valuenow`                                       | **PASS (automated)**                                                                                                              |
| Contrast                                                                                                            | axe `color-contrast` on every page above                                                                                                                                        | **PASS**                                                                                                                          |
| Reduced motion                                                                                                      | `globals.css` `prefers-reduced-motion: reduce` shortens every animation and transition                                                                                          | **PASS (inspection)**                                                                                                             |
| Screen readers (NVDA, JAWS, VoiceOver, TalkBack), Windows High Contrast, real devices, browsers other than Chromium | —                                                                                                                                                                               | **NOT YET VERIFIED** (manual; `DEPLOYMENT.md` D-12)                                                                               |

## 5. Performance (approved workload)

`docs/perf/phase-2-batch-2.13.md` (generated by `e2e/perf-phase2.ops.ts`). The workload:

- 5,000 Persons (10% minors, 10% unknown age);
- 15,000 assignments across 10 programs;
- 3,000 supervision rows;
- 10,000 documents and 5,000 qualifications.

Times are p50 through the web forwarder on one development machine:

| Operation                                                      | Result                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Owner directory page 25 / last page 100 / search               | 12 / 18 / 16 ms                                                                                                         |
| PROGRAM and ASSIGNED_PEOPLE directory and assignments          | 15–27 ms                                                                                                                |
| Profile sub-resources (documents, qualifications, eligibility) | 8–12 ms                                                                                                                 |
| Expiring report (Owner / PROGRAM)                              | 18–21 / 47 ms                                                                                                           |
| Expiring report (ASSIGNED_PEOPLE)                              | **1,331 ms before** (earlier run of the same harness, before the fix; regenerated since) **→ 235 ms after (final run)** |
| Full page loads (directory, profile, expiring, My Team)        | 133–243 ms                                                                                                              |

**Gate (DATA-MODEL §6), PASS:**

- Page p50 must be within 2× the Phase 1 directory page (242 ms, so a limit of 484 ms): measured
  133–243 ms (final run, `f2baff5`).
- Scoped predicates are index-driven (`EXPLAIN ANALYZE` in the report; the API performance suites
  assert the indexes).

**Regression found and fixed.** The supervisor expiring report took 1.3 s. The query plan showed
PostgreSQL **JIT compilation** taking 390 of 517 ms, for a query that executes in about 0.1 s,
twice per page. JIT is now off for that report's transaction (one line, no SQL change). Production
`jit = off` is recommended in `DEPLOYMENT.md`.

**Residual:**

- The ASSIGNED_PEOPLE expiring report still evaluates coverage per candidate row (235 ms at this
  volume). This is acceptable for the smoke gate; revisit if supervisors' teams grow.
- Startup, migration integrity, API outages (`503`/`502` paths, the interrupted-upload test) and
  stale client state (`409` reload tests) are covered by the existing suites; see the
  verification report.

## 6. Security

The full review is in `BATCH-2.13-SECURITY-REVIEW.md`:

| Severity          | Findings                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Blocker, Critical | 0                                                                                                 |
| **High**          | 1, **fixed** (H1, decision B13-1), with an attack-chain regression test                           |
| Medium            | M1 fixed (TRUNCATE guards)                                                                        |
| Low               | L1 (replay visibility) and L2 (forwarder streaming) fixed; L3 (rehearsal) and L4 (docs) corrected |
| Informational     | I1–I5 documented                                                                                  |

The Batch 2.11 `document-options` restricted-name fix was re-verified. Documentation and the
access matrices now agree with the code (`ACCESS-CONTROL.md` corrected).

## 7. Backup, recovery and database operations

| Check                                         | Result                                                                                                                                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rehearsal (15th check), extended to documents | **PASS:** fingerprints match (including the eleven documents and qualifications tables and idempotency keys); guards and TRUNCATE refusals hold after restore; metadata consistent; no drift; migrate status up to date |
| Migration consistency and drift               | **PASS:** 23 migrations (new: `20261114120000_documents_truncate_guards`, additive)                                                                                                                                     |
| Constraints, protected records, audit         | **PASS:** append-only audit and history, protected identity, undeletable people, work, supervision and documents                                                                                                        |
| Runtime vs migration role                     | **Approved (B13-5), not applied**: permissions and rollout procedure in `SECURITY-OPERATIONS.md` "Database roles"                                                                                                       |
| Document files                                | **Not in the database backup.** Independent Drive backup and post-restore reconciliation required before enabling storage (`BACKUP-RECOVERY.md`)                                                                        |

## 8. Documents and Google Drive: production readiness

**Local functional acceptance: PASS.** These hold:

- A13 and A14;
- restricted permissions;
- integrity-checked downloads (SHA-256 and size);
- immutable versions;
- append-only verification and evidence;
- orphan tracking and reconciliation (`BATCH-2.10-NOTES.md`, `GOOGLE-WORKSPACE-SETUP.md`);
- `503` handling in the UI.

**Production readiness: NOT READY (by design; P43 gate holds).** The current state:

- Production refuses memory and local storage.
- Document routes answer `503` until an approved provider **and** an approved scanner exist.
- The Drive adapter uses backend-only service-account credentials, and the browser never contacts
  Drive.

Each of the following is **NOT YET VERIFIED** and needs an owner decision or an operator action;
none was resolved by assumption:

| Requirement                                                | Status                             |
| ---------------------------------------------------------- | ---------------------------------- |
| Live Shared Drive integration test                         | NOT YET VERIFIED (no credentials)  |
| `drive.file` scope sufficiency on IOK's Shared Drive       | NOT YET VERIFIED                   |
| IOK Workspace edition and configuration                    | Open (P28)                         |
| Canadian data-residency review                             | Open (P28)                         |
| Malware scanning                                           | Open (P30); production stays `503` |
| Encryption and credential management (service-account key) | Open (P28)                         |
| Independent document backup and recovery                   | Open (P28)                         |
| Retention and deletion policy                              | Open (P16)                         |
| Operational monitoring and incident response for the store | Open                               |

## 9. Deferred capabilities and open decisions

- **Deferred:** Person merge (P14, Batch 2.12, A15 merge); eligibility assessments (P44, Phase 3
  or 5); self-edits (P10); program associations (P37); departments (P35).
- **Owner decisions B13-1 to B13-5:** approved 2026-11-08 (`DECISIONS.md`). B13-1 to B13-4 are
  implemented and tested; B13-5 is documented (no credential change).
- **B13-6, B13-7 and B13-8** approved (2026-11-08) and implemented:
  - B13-6: recovery of linked accounts needs protected-details authority.
  - B13-7: a recorded identity check is enforced. Verified-channel delivery is required before
    production and is not built; the manual procedure is interim, for controlled testing only.
  - B13-8: sessions end and untrusted pre-link passwords stop at link (provenance, fail closed).
- **Still open:** P16, P25 (Phase 6), P28 and P30 (production documents only).

## 10. Recommended Phase 3 prerequisites

1. Formal Phase 2 acceptance and merge approval by the owner (separate gates).
2. Before production recovery of linked accounts: build and verify delivery to a previously
   verified, employee-controlled channel (B13-7). Before applying the B13-8 migration to real data,
   follow `SECURITY-OPERATIONS.md` ("Credential provenance migration").
3. Before production: review existing custom roles with the B13-4 query (`ACCESS-CONTROL.md`);
   adopt the B13-5 database roles on a staging restore, then in production.
4. Grant account-linking only to Owners and HR Officers (B13-1); brief Administrators that
   linking moved, and that linking now signs the account out (B13-8).
5. Production deployment checklist `DEPLOYMENT.md` D-1 to D-14 on an authorized environment,
   including the manual screen-reader pass (D-12).
6. Keep document storage disabled until P28 and P30 are approved and the readiness table above
   is complete.
7. Phase 3 (scheduling) must reuse the Phase 2 coverage predicates and add its own performance
   smoke at the approved volumes.
