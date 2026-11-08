# Phase 2, Batch 2.13 — Final Integration, Security, Accessibility and Acceptance

Branch `feature/phase-2-batch-2.13-final-acceptance`, from `main` at `a29225a` (Batch 2.11
merge).

## Scope

- **Authorized:** final acceptance and stabilization.
- **Not authorized and not done:**
  - Batch 2.12: Person merge stays unimplemented; P14 stays open; `workforce.merge` is not in the
    catalogue.
  - Merging; deploying; Google Workspace configuration; production document storage.
  - Phase 3.
- **No new product capability.** Every change is a test, a documentation correction, or a fix for
  a defect found by this batch's checks.

## Method

1. **Baseline:** the 15-check suite on clean `main` (all passed; see the verification report).
2. **Acceptance matrix:** every A1–A21 assertion and every §4 race mapped to existing tests (an
   independent read-only mapping, spot-checked). Gaps were filled with new tests rather than
   assumed (`PHASE-2-ACCEPTANCE.md`).
3. **Independent security review:** a separate read-only reviewer covered all of Phase 2. Each
   finding was confirmed against the running API before it was fixed or escalated
   (`BATCH-2.13-SECURITY-REVIEW.md`).
4. **Accessibility, performance, backup and isolation:** new sweeps and smoke tests. Every defect
   found was fixed with a test that fails without the fix.

## Changes

### Tests (new)

| File                                                           | Covers                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/test/phase2-acceptance.int-spec.ts` (9 tests)        | A5 (recursive pay-field scan of responses), A7 (volunteer without account, general supervision), A14 (the plan's exact sequence; the Person cannot verify), A16 (two Admins), A17 (MFA for PROGRAM and ASSIGNED_PEOPLE grants; not for SELF), A18 (schema scan) |
| `apps/api/test/route-protection.int-spec.ts` (+1)              | A18/A19: no payroll, scheduling, attendance, leave, compensation, volunteer-hours or department route; no route enforces a RESERVED permission                                                                                                                  |
| `apps/api/test/documents-migration.int-spec.ts` (+1)           | M1: TRUNCATE refused on the eleven documents and qualifications tables                                                                                                                                                                                          |
| `apps/api/test/scoped-supervision-visibility.int-spec.ts` (+1) | L1: replays of general supervision and oversight no longer name a now-hidden Person                                                                                                                                                                             |
| `apps/web/src/lib/server/forward.spec.ts` (+1)                 | L2: a streamed body without Content-Length stops at the limit                                                                                                                                                                                                   |
| `apps/web/e2e/workforce-lifecycle.e2e.ts`                      | Cross-module lifecycle of one Person (see the acceptance report, §3)                                                                                                                                                                                            |
| `apps/web/e2e/a11y-phase2.e2e.ts`                              | axe on every Phase 2 page as its reader, desktop and phone; 320 px reflow                                                                                                                                                                                       |
| `apps/web/e2e/perf-phase2.ops.ts` (ops project)                | Phase 2 performance smoke at the approved volumes → `docs/perf/phase-2-batch-2.13.md`                                                                                                                                                                           |

### Fixes

| Area              | Change                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database (M1)     | Migration `20261114120000_documents_truncate_guards`: statement-level TRUNCATE guards on the eleven Batch 2.10 tables. Additive; no data change; runs instantly                             |
| API (L1)          | `supervision.service.ts`: general supervision and oversight check the named Person's visibility before any idempotent replay                                                                |
| API (performance) | `documents.service.ts` `expiring()`: `SET LOCAL jit = off` for the report's transaction. JIT compilation took about 0.4 s per query for a query that runs in about 0.1 s. Results unchanged |
| Web (L2)          | `forward.ts` `readBounded()`: request bodies are counted while streaming and refused past the limit                                                                                         |
| Web (WCAG 1.4.10) | `CardHeader` wraps its action; `StatusBadge` has an opt-in `wrap`, used for role names (Users, user detail) and My Team access labels                                                       |
| Ops (L3)          | `scripts/backup-restore-rehearsal.sh` fingerprints and probes documents and qualifications, checks metadata consistency, and states that files are not in the dump                          |

### Test isolation (browser)

- **Organization suite.** The Batch 2.11 workaround (renaming the documents suite so it ran after
  `organization.e2e.ts`) is no longer the guarantee. The programs empty-state test now takes the
  API's real response and empties its list in transit. It passes in any order and with programs
  present. (Programs cannot be deleted, so the empty state cannot be produced by cleanup.)
- **Doubled run.** The whole suite was run twice in one database (`--repeat-each=2`). That
  exposed tests assuming they were alone:
  - a work-location row, matched while the search was still debounced;
  - eligibility checks that counted other suites' organization-wide requirements;
  - and, through the new sweep's data, a real Phase 1 reflow defect with long role names.
- **Fixes.** Assertions are now scoped to each test's uniquely named data. The reflow test creates
  its own long role name.
- **Worker restarts.** A failed test restarts the worker and rebuilds the fixture world. This is
  safe because every fixture name is unique per run (Batch 2.11 fix), and the doubled run passes.

### Documentation

**Created:** `PHASE-2-ACCEPTANCE.md`, this file, `BATCH-2.13-LOCAL-VERIFICATION.md`,
`BATCH-2.13-SECURITY-REVIEW.md` and `docs/perf/phase-2-batch-2.13.md`.

**Updated:**

- `ACCESS-CONTROL.md`: the `documents.*` permissions; Admin and Employee document grants; the
  Owner holds 38 permissions.
- `FRONTEND.md`.
- `SECURITY-OPERATIONS.md`: database roles, document storage readiness, Phase 2 review.
- `BACKUP-RECOVERY.md`: document files are not in the database backup; reconciliation after
  restore; the rehearsal extension.
- `DEPLOYMENT.md`: `NODE_ENV`, the document gate, JIT, checks D-13 and D-14.
- `ROADMAP.md`: statuses.
- `OPEN-DECISIONS.md`: B13-1 to B13-5; the stale P44 note.

## Migration impact

- One additive migration: statement triggers only. `CREATE TRIGGER` takes a brief SHARE ROW
  EXCLUSIVE lock on each of the eleven tables (writes wait for a moment; reads continue). Apply it
  in the normal pre-deploy migration step.
- Rollback: drop the eleven triggers in a reviewed forward migration, if ever needed.
- No data, column or index change.

## Known limitations and risks

- **H1 (High) is fixed** under owner decision B13-1 (2026-11-08): linking needs organization-wide
  `workforce.read_protected`, and own protected-detail reads are audited. See "Owner decisions"
  below.
- **A1 (High) is fixed** under owner decision B13-6 (2026-11-08). The fix covers password reset,
  MFA reset, reactivation, invitation reissue and (re-review F1) a new invitation for a linked
  pending account. A second re-review found no remaining High or Critical.
- **B13-8 (approved):** credentials and sessions from before a link no longer open protected
  self-service information (provenance, fail closed, DB CHECK). The bootstrap CLI refuses linked
  accounts (Low-1 fixed).
- **Not production-ready (B13-7, approved):** recovery-link delivery for linked accounts is manual
  to the authorized operator. It is interim, for controlled testing only, until delivery to a
  verified, employee-controlled channel is built.
- **Documents in production are disabled** (P28, P30). The readiness list is in the acceptance
  report, §8.
- **Manual and other-platform checks are NOT YET VERIFIED:**
  - screen readers, other browsers and real devices;
  - live Google Drive;
  - the production deployment checks.
- **Expiring report residual cost.** The ASSIGNED_PEOPLE expiring report still evaluates coverage
  per candidate row: 235 ms at the approved volume.
- **Screenshots.** Earlier screenshot sets were not recaptured. `CardHeader` now wraps its action
  below the title whenever both do not fit on one line. That also applies at desktop width when
  a title or description is long, so some card headers (Phase 1 and Phase 2) may lay out
  differently from older screenshots. The badge `wrap` is opt-in and used only for free-text
  labels.

## Owner decisions applied (2026-11-08)

| Decision | Change                                                                                                                                                                                                                                                                                                                                                  | Evidence                                                                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B13-1    | Link and unlink need organization-wide `workforce.read_protected` (guard and transaction); own protected-detail reads audited; profile hides linking from others                                                                                                                                                                                        | `account-link-escalation.int-spec.ts` (attack chain; mutation-checked), `account-link.int-spec.ts`, `account-link-concurrency.int-spec.ts`, `workforce.e2e.ts` A8, route protection |
| B13-2    | Ratified: identical consecutive decisions `409`; a change is appended                                                                                                                                                                                                                                                                                   | `phase2-acceptance.int-spec.ts` "B13-2 (qualification)", "B13-2 (document version)"                                                                                                 |
| B13-3    | Ratified: the author of a correction cannot verify it                                                                                                                                                                                                                                                                                                   | `phase2-acceptance.int-spec.ts` "B13-3"                                                                                                                                             |
| B13-4    | `PERMISSION_DEPENDENCIES` (contracts): `workforce.manage` requires `workforce.read`; validated on role create, edit and (re-review A2) reactivation; older roles confer no `workforce.manage` until corrected                                                                                                                                           | `role-dependencies.int-spec.ts`, `permission-dependencies.spec.ts`; role editor hint                                                                                                |
| B13-5    | Documentation only: two database roles, permissions and rollout procedure                                                                                                                                                                                                                                                                               | `SECURITY-OPERATIONS.md` "Database roles"                                                                                                                                           |
| B13-6    | For a linked account, password reset, MFA reset, reactivation, invitation reissue and a new invitation need organization-wide `workforce.read_protected` (`AccountControl.assertRecoveryAuthority`); linking revokes pending reset links and expires pending invitation links; user detail hides recovery from Admins                                   | `account-recovery-escalation.int-spec.ts` (attack chains 1–10 and 4b; mutation-checked)                                                                                             |
| B13-7    | Recovery of a linked account requires `identityVerification.method` (`IN_PERSON`, `VIDEO_WITH_PHOTO_ID`), refused `400` and audited before any link; the method is audited; verified-channel delivery is required before production and is **not built** (manual procedure interim, for controlled testing only)                                        | `account-link-credentials.int-spec.ts` 4, 5, 9; `identity-verification.spec.ts`; `workforce.e2e` "B13-7/B13-8"                                                                      |
| B13-8    | Provenance on links and accounts (`issuer_trusted`, `credential_trusted`; fail closed); linking ends sessions (`ACCOUNT_LINKED`) and challenges, revokes and expires links, and sets `RESET_REQUIRED` for an untrusted password; CHECK `users_linked_credential_trusted`; migration fails closed with an Owner guard; bootstrap refuses linked accounts | `account-link-credentials.int-spec.ts` (10 tests, races; mutation-checked), `credential-provenance-migration.int-spec.ts`, `identity-bootstrap.int-spec.ts`                         |

Test fixtures that linked accounts as an ordinary Administrator now link as an HR Officer
(ADMIN plus organization-wide `workforce.read_protected`), as the amended rule requires. No
assertion about who may link was weakened: the Administrator's refusal is now asserted
explicitly.
