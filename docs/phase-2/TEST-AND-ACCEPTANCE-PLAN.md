# Phase 2 Test and Acceptance Plan

Status: **proposal for review.** All fixtures are synthetic. No real IOK people, names, emails,
phone numbers, dates of birth or documents appear in tests, screenshots or seed scripts
**[Confirmed]**.

## 1. Test layers

The layers follow the Phase 1 practice **[Existing]**.

| Layer             | Tooling                                                                                                    | Phase 2 additions                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contract          | Vitest (`packages/contracts`)                                                                              | Every new request and response schema: strictness, tier separation (no tier-2 field names in tier-1 schemas), date formats                                                           |
| API unit          | Vitest                                                                                                     | Scope resolvers (`covers`), duplicate-rule normalization, date-phase derivation in the organization time zone, effective-date containment, upload sniffing and filename sanitization |
| API integration   | Vitest + real PostgreSQL (`iok_hrms_test`), serial                                                         | Every endpoint, success and refusal; database triggers and constraints exercised **directly with SQL** as well as through the API; migrations on a fresh database                    |
| Resolver parity   | Vitest integration, seeded random generator (fixed seeds in CI plus one rotating seed, printed on failure) | `listPredicate` inclusion = `covers` for every scope, permission and minor state                                                                                                     |
| Concurrency       | Vitest integration with two connections and controlled interleavings **[Existing pattern]**                | §4                                                                                                                                                                                   |
| Browser E2E       | Playwright against the real API (`iok_hrms_e2e_test`)                                                      | Workforce and organization flows, scoped users, self view, uploads                                                                                                                   |
| Accessibility     | axe-core 4.14, WCAG 2.2 AA, desktop, mobile and 320 px **[Existing]**                                      | Every new page, tab and dialog                                                                                                                                                       |
| Performance smoke | `ops` project **[Existing]**                                                                               | Directory and scoped lists at about 5,000 people and 15,000 assignments; `EXPLAIN` checks                                                                                            |
| Backup rehearsal  | `scripts/backup-restore-rehearsal.sh` **[Existing]**                                                       | Fingerprint extended to the new tables, triggers and the revision table's append-only behaviour                                                                                      |
| Security          | gitleaks, `pnpm audit`, route-protection and catalogue tests **[Existing]**                                | Pinned requirements for every new route; catalogue equality with new keys and built-in role contents                                                                                 |

## 2. Synthetic fixture set ("Phase 2 world")

A deterministic builder (`test/fixtures/workforce-world.ts`) creates the following. All names
are invented (for example "Amina Testperson") and all emails use `example.test`.

| Fixture         | Contents                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization    | Display name "Synthetic Org"; time zone `America/Toronto`                                                                                                                                               |
| Legal employers | `LE-A`, `LE-B`                                                                                                                                                                                          |
| Departments     | `D-School`, `D-Masjid`, `D-Admin` (`D-Admin` has child `D-Admin-Finance`)                                                                                                                               |
| Programs        | `P-FullTime`, `P-Weekend`, `P-Hifdh` (`P-Weekend` associated with `D-School`)                                                                                                                           |
| Positions       | Teacher, Imam, Office Administrator, Volunteer Helper                                                                                                                                                   |
| Work locations  | `WL-Main`, `WL-Annex`                                                                                                                                                                                   |
| **Person T**    | EMPLOYMENT (LE-A), Teacher in D-School/P-FullTime; TEMPORARY_PAID (LE-A), SUPPLY_POOL Teacher in D-School; VOLUNTEER, Volunteer Helper in P-Weekend; Teacher in P-Hifdh under the EMPLOYMENT engagement |
| **Person I**    | EMPLOYMENT (LE-B), Imam in D-Masjid; Office Administrator in D-Admin                                                                                                                                    |
| **Person V**    | VOLUNTEER only; no account                                                                                                                                                                              |
| **Person M**    | A minor volunteer (`minorDeclared`), P-Weekend; no account                                                                                                                                              |
| **Person S**    | Supervisor: EMPLOYMENT, Office Administrator; supervises T's Hifdh assignment                                                                                                                           |
| **Person X**    | Former staff: an ended engagement and assignments                                                                                                                                                       |

Accounts:

- Owner A; Owner B; Admin;
- Payroll Staff;
- Employee T (linked to Person T); Employee V-less (an account linked to nobody);
- a Department Lead for D-School (custom role, DEPARTMENT);
- a Program Coordinator for P-Hifdh (PROGRAM);
- Supervisor S (ASSIGNED_PEOPLE, linked to Person S);
- a Records Clerk (organization, without verify).

## 3. Acceptance scenarios (end to end, Batch 2.12)

Each scenario runs as a Playwright test through the UI where a UI exists, plus an API-level
integration test asserting the same outcome. Statuses are recorded in the Phase 2 acceptance
report.

| #   | Scenario                                                         | Steps (synthetic)                                                                                                                                                                                                                                                 | Expected outcome                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | **One Person, multiple concurrent assignments**                  | Admin creates Person T; adds EMPLOYMENT (LE-A); adds a Teacher assignment in D-School/P-FullTime 2026-09-01→ and a Teacher assignment in P-Hifdh 2026-09-01→                                                                                                      | One Person row; two current overlapping assignments; no overlap error; directory shows T once with both assignments                                                                                                                                                                                                                                                                                                                                         |
| A2  | **Employee working for multiple programs**                       | View Person T as the D-School Department Lead, then as the P-Hifdh Program Coordinator                                                                                                                                                                            | The Department Lead sees T with **only** the D-School assignment; the Coordinator sees T with **only** the Hifdh assignment; neither sees the other's assignment or T's volunteer engagement                                                                                                                                                                                                                                                                |
| A3  | **Paid staff who is also a volunteer**                           | Add a VOLUNTEER engagement and a Volunteer Helper assignment (P-Weekend) to T                                                                                                                                                                                     | Accepted; one Person, kinds EMPLOYMENT, TEMPORARY_PAID and VOLUNTEER concurrently; the volunteer engagement has no legal employer; a second overlapping VOLUNTEER engagement is refused (`409`)                                                                                                                                                                                                                                                             |
| A4  | **Supply teacher with a permanent assignment**                   | Add TEMPORARY_PAID (LE-A) + SUPPLY_POOL Teacher (D-School) to T                                                                                                                                                                                                   | Accepted alongside the REGULAR assignment; no pay data anywhere in responses; separately, a SUPPLY_POOL assignment under the EMPLOYMENT engagement is also accepted ("included in salary" case)                                                                                                                                                                                                                                                             |
| A5  | **Historical changes without losing records**                    | End T's Hifdh assignment (2027-06-30, COMPLETED); correct the EMPLOYMENT start date with a reason; cancel a mistaken assignment                                                                                                                                   | Ended assignment shown as ENDED and still in history; the correction appears as a revision with the old and new values (organization reader); the cancelled assignment is excluded from current views but retained; audit events have field names only; `DELETE` on any of these tables fails                                                                                                                                                               |
| A6  | **Account linking and unlinking**                                | Admin links Employee T's account to Person T (reason), via an exact work-email suggestion; T signs in and opens "My record"; Admin unlinks                                                                                                                        | Before the link "My record" is unavailable; after it, T sees their own record, protected details and assignments; after unlinking it is `404`. Audit `workforce.account.linked` and `.unlinked`. Refused: the Admin linking **their own** account; linking an Owner's account by an Admin; linking a deactivated account; linking a second account to the same Person; automatic linking by name (no endpoint exists, and suggestions use exact email only) |
| A7  | **Person without an HRMS account**                               | Create Person V with a VOLUNTEER engagement and assignment; designate V as a supervisor of nothing                                                                                                                                                                | V is fully manageable; no user row is created; the directory shows "No account"                                                                                                                                                                                                                                                                                                                                                                             |
| A8  | **Department and program scoped access**                         | The D-School Department Lead lists the directory, opens T, I and M, and tries to add an assignment for I in D-Masjid, and to move T's School assignment to D-Masjid                                                                                               | The list contains only people with D-School assignments; I gives `404`; M gives `404` (minor, no `read_minors`); creating in D-Masjid gives `403`; moving out of D-School gives `403` (needs coverage of D-Masjid); creating in D-School succeeds                                                                                                                                                                                                           |
| A9  | **Supervisor sees only authorized people**                       | Supervisor S lists "My team" and opens T, then T's School assignment, then I                                                                                                                                                                                      | Sees T with **only** the Hifdh assignment S supervises; the School assignment gives `404`; I gives `404`. After the supervision row ends, T disappears on the next request. If S's account is unlinked, the ASSIGNED_PEOPLE grant is revoked and covers nothing. S cannot add themselves as a supervisor (`403`, audited)                                                                                                                                   |
| A10 | **Payroll Staff limited to permitted profile information**       | Payroll Staff opens the directory, Person T, T's protected details, T's documents, Person M, and the history                                                                                                                                                      | Directory and tier-1 profile: OK (engagements with legal employer; assignments); protected details `403`; documents `403`; M `404`; history `403`; every write `403`. The responses contain no tier-2 field names                                                                                                                                                                                                                                           |
| A11 | **Unauthorized access to sensitive personal information denied** | Admin (without `documents.read_restricted`) lists T's documents, including a restricted-category police check; an Employee requests another person's record; a scoped lead requests protected details without `read_protected`; direct API calls bypassing the UI | Restricted document hidden from the list; its download `404`; other person `404`; protected `403`; every refusal audited (`access.denied`, throttled); the UI never reveals hidden data                                                                                                                                                                                                                                                                     |
| A12 | **No premature payroll or attendance**                           | Static and runtime checks                                                                                                                                                                                                                                         | No compensation, rate, pay type, schedule, attendance or kiosk table, column, endpoint or permission is activated (catalogue test: those keys remain RESERVED); the response schemas contain none of those field names; `GET /people/:id` has no pay-related field                                                                                                                                                                                          |
| A13 | Duplicate detection                                              | Create "Amina Testperson" twice with the same work email                                                                                                                                                                                                          | The second attempt gives `409 POSSIBLE_DUPLICATE` with the candidate; resubmitting with the token creates a distinct Person and records a review; a reused or expired token is refused                                                                                                                                                                                                                                                                      |
| A14 | Minors protection                                                | Admin with `read_minors` sees M; the Department Lead without it does not; Payroll Staff does not; M (if linked) sees own record                                                                                                                                   | As stated; directory counts never include hidden minors                                                                                                                                                                                                                                                                                                                                                                                                     |
| A15 | Documents and verification                                       | The Records Clerk uploads a teaching certificate for T (PDF, expiry 2027-08-31); the Department Lead verifies it; the clerk tries to verify their own upload; T tries to verify their own                                                                         | Upload OK (magic bytes checked; a renamed `.exe` is refused); the Lead's verification OK; self-verification refused (`403`, audited); the new version resets to UNVERIFIED; the download is audited; the expiring list shows the document within 30 days of expiry                                                                                                                                                                                          |
| A16 | Merge (if approved, [Decision P14])                              | Create duplicate Persons T and T′ (T′ with a VOLUNTEER engagement); merge T′ into T                                                                                                                                                                               | T′ becomes MERGED and points to T; the engagement moves to T; history is kept; merging two Persons linked to different accounts is refused                                                                                                                                                                                                                                                                                                                  |

## 4. Concurrency tests

| Race                                                                 | Expected                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Two administrators edit the same Person                              | The second gets `409` (version)                                                                                          |
| Two concurrent `POST /people` with the same name and email           | Exactly one is created; the other gets `409 POSSIBLE_DUPLICATE` (advisory lock on the name key)                          |
| Two concurrent overlapping engagements of the same kind and employer | One succeeds; the other gets `409` (persons lock; exclusion constraint if approved)                                      |
| Ending an engagement while an assignment is being added to it        | Serialized: either the assignment is refused (outside the engagement dates) or it is ended with the engagement           |
| Linking the same account to two Persons at once                      | One succeeds; the other gets `409` (unique index + lock)                                                                 |
| Linking while the account is being deactivated                       | Serialized by the access lock: the link is refused, or the deactivation proceeds normally (link retained but no session) |
| Unlinking while the supervisor's scoped grant is being used          | The request after the unlink commits is refused; no partial state                                                        |
| Unit deactivation while a scoped grant is being created for it       | One wins; never an active grant on an inactive unit                                                                      |
| Moving an assignment while the actor's scoped grant is revoked       | Refused (`403`); nothing changes                                                                                         |
| Two verifiers deciding the same version                              | One decision; the other gets `409`                                                                                       |
| A merge racing an edit of the source Person                          | The merge waits for the lock, then gets `409` (version) or merges the committed state                                    |

## 5. Regression of Phase 1

- **Full suite.** The whole Phase 1 suite runs unchanged on every Phase 2 PR: 368+ integration
  tests, 51+ E2E tests, axe, the first-run test, the backup rehearsal and the performance
  smoke test.
- **Specific checks:**
  - Owner, Admin, Employee and Payroll Staff Phase 1 permissions are unchanged except approved
    additions (catalogue test);
  - existing users have `person_id = NULL` after migration;
  - MFA becomes required for every scoped grant;
  - the last-Owner trigger and delegation rules are unchanged (existing tests).

## 6. Per-batch exit criteria

Every batch must meet all of these before review:

1. **Code checks:** Prettier, ESLint, typecheck, and unit, contract and integration tests pass.
2. **Database checks:** `prisma validate`, `migrate deploy` on a fresh database, and the drift
   check pass.
3. **Builds and browser tests:** both builds pass, and the full Playwright suite passes
   (including axe).
4. **Security scans:** gitleaks (git history) and `pnpm audit --prod` are clean.
5. **Phase 1 regression:** green (§5).
6. **New behaviour:** each new endpoint has success, validation, authorization (in scope, out
   of scope, hidden minor) and concurrency tests where applicable.
7. **Screenshots:** recaptured only for new or changed screens, with synthetic data only.
8. **PR summary:** the actual commands and results, risks, migration impact, and reviewer
   steps.
9. **CI** is green on the final commit.

## 7. Phase 2 acceptance report (Batch 2.12)

`docs/PHASE-2-ACCEPTANCE.md` follows the Phase 1 format:

- statuses PASS, FAIL, BLOCKED, DEFERRED and NOT YET VERIFIED;
- results for A1–A16, the concurrency table, a11y, performance and security;
- the open decisions and residual risks.

Deployment-only checks stay NOT YET VERIFIED unless actually performed **[Existing rule]**.
