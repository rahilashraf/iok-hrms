# Phase 2 Test and Acceptance Plan (Revision 2)

Status: **proposal for review.** Only synthetic data is used: invented names, `example.test`
emails, `+1 555 01xx` phones, and fake PDF and PNG fixtures. **No real IOK personnel data**
appears anywhere: tests, screenshots, seeds or fixtures **[Confirmed]**.

## 1. Test layers

| Layer                             | Phase 2 additions                                                                                                                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract (Vitest)                 | Every schema is strict. A **tier scan** fails if tier-2, 4 or 5 field names appear in lower-tier schemas. Date formats                                                                                         |
| API unit                          | Resolvers (`covers`); age-status evaluation; today in Toronto (instants around midnight and both DST changes); duplicate normalization; upload sniffing and filename sanitization; supervision cycle detection |
| API integration (real PostgreSQL) | Every endpoint, success and refusal. Constraints and triggers are exercised **directly with SQL**. Migrations run on a fresh database and on a database with existing Phase 1 data                             |
| Resolver parity                   | A seeded random world: list inclusion equals `covers` at the person **and** assignment level, for every scope, permission and age state (fixed seeds plus one rotating seed printed on failure)                |
| Matrix                            | Every endpoint × every built-in and recommended custom role × in-scope, other-program, out-of-scope, age-protected and self targets → the expected 200, 403 or 404                                             |
| Concurrency                       | Two connections with controlled interleavings **[Existing pattern]** (§4)                                                                                                                                      |
| Browser E2E (Playwright)          | Organization and program administration; the workforce flows; scoped users; self view; uploads                                                                                                                 |
| Accessibility                     | axe-core WCAG 2.2 A+AA, desktop, mobile and 320 px, on every new page and dialog **[Existing suite]**                                                                                                          |
| Performance smoke                 | ARCHITECTURE and DATA-MODEL §6 volumes; `EXPLAIN` on scoped lists                                                                                                                                              |
| Backup rehearsal                  | Fingerprint extended to the new tables and append-only triggers                                                                                                                                                |
| Security                          | gitleaks, `pnpm audit`, route-protection and catalogue tests **[Existing]**                                                                                                                                    |

## 2. Synthetic world

Built by `test/fixtures/workforce-world.ts` (deterministic).

**Organization and reference data:**

- **Organization:** "Institute of Knowledge Foundation"; legal employer `LE` (the seeded row).
- **Programs:** `P-School`, `P-Weekend`, `P-Masjid`, `P-Hifdh` (synthetic labels, created by
  the fixture, not seeded).
- **Positions:** Teacher, Weekend Teacher, Imam, Office Administrator, Volunteer Helper.
- **Locations:** `WL-Main`, `WL-Annex`.
- **No department records exist anywhere in the world.**

**People:**

| Person                     | Records                                                                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T** (adult, KNOWN_ADULT) | EMPLOYMENT (LE) → Teacher @ P-School + Weekend Teacher @ P-Weekend; TEMPORARY_PAID (LE) → SUPPLY_POOL Teacher @ P-School; VOLUNTEER → Volunteer Helper @ P-Masjid |
| **I** (adult)              | EMPLOYMENT (LE) → Imam @ P-Masjid; Office Administrator @ P-Masjid                                                                                                |
| **V**                      | VOLUNTEER only; no account                                                                                                                                        |
| **M**                      | KNOWN_MINOR, VOLUNTEER @ P-Weekend; no account                                                                                                                    |
| **U**                      | UNKNOWN age, VOLUNTEER @ P-Masjid                                                                                                                                 |
| **S**                      | Supervisor: EMPLOYMENT; assignment supervision of T's P-Weekend assignment; general supervision of V                                                              |
| **C**                      | Program coordinator designation for P-School, with **no** PROGRAM grant                                                                                           |
| **X**                      | Former staff: ended engagement and assignments                                                                                                                    |

**Accounts:**

- Owner A; Owner B;
- Admin;
- Payroll Staff;
- Employee T (linked to T); an unlinked account `E0`;
- School Manager (PROGRAM P-School); Weekend Manager (PROGRAM P-Weekend);
- Supervisor S (ASSIGNED_PEOPLE, linked to S);
- HR Officer; Safeguarding Officer.

## 3. Acceptance scenarios (Batch 2.13)

Each scenario runs as a UI E2E test where a UI exists, **and** as an API integration test.
Both positive (✓) and negative (✗) assertions are listed.

| #   | Requirement                                           | Scenario                                                                                                                                                 | Expected                                                                                                                                                                                                                                                                                                       |
| --- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | One Person, multiple simultaneous program assignments | Admin creates T and gives them assignments in P-School and P-Weekend from 2026-09-01                                                                     | ✓ one Person; two current overlapping assignments; the directory lists T once. ✗ no overlap error                                                                                                                                                                                                              |
| A2  | One employment engagement covering two programs       | Add the P-Weekend assignment to T's existing EMPLOYMENT engagement                                                                                       | ✓ both assignments share one engagement id; no second engagement created or suggested                                                                                                                                                                                                                          |
| A3  | Different positions across programs                   | Teacher @ P-School, Weekend Teacher @ P-Weekend                                                                                                          | ✓ positions recorded per assignment; the directory shows both                                                                                                                                                                                                                                                  |
| A4  | Paid staff who also volunteer                         | Add VOLUNTEER → Volunteer Helper @ P-Masjid to T                                                                                                         | ✓ accepted without a warning; the volunteer engagement has no legal employer. ✗ a volunteer engagement with an employer is refused (`400`)                                                                                                                                                                     |
| A5  | Supply work alongside permanent teaching              | TEMPORARY_PAID + SUPPLY_POOL for T; separately, SUPPLY_POOL under T's EMPLOYMENT                                                                         | ✓ both accepted; no pay fields in any response                                                                                                                                                                                                                                                                 |
| A6  | Concurrent engagements when legitimately required     | Create a second EMPLOYMENT for I overlapping the first                                                                                                   | ✓ `409 POSSIBLE_DUPLICATE` listing the existing engagement; resubmitting with a justification creates it; justification audited. ✓ EMPLOYMENT + VOLUNTEER needs no confirmation. ✓ an idempotent replay returns the original                                                                                   |
| A7  | Person without an HRMS account                        | Create V with a VOLUNTEER engagement, assignment and general supervision by S                                                                            | ✓ fully manageable; no user row; "No account" shown                                                                                                                                                                                                                                                            |
| A8  | Explicit linking and unlinking                        | Admin links Employee T's account to Person T; T opens My record; Admin unlinks; `E0` stays unlinked and keeps working as a Phase 1 account               | ✓ link via an exact email suggestion with a reason; My record works; after unlink `404`; S's ASSIGNED_PEOPLE grant is revoked when S is unlinked. ✗ self-link; Admin linking an Owner account; linking a deactivated account; double link; linking to a Person the actor can't see; no name-based auto-link    |
| A9  | Program-scoped directory and profile                  | School Manager lists the directory and opens T and I                                                                                                     | ✓ sees T with **only** the P-School assignments (REGULAR and SUPPLY_POOL), the engagements those belong to, and no P-Weekend or P-Masjid data. ✗ I gives `404`; T's P-Weekend assignment id gives `404`; history shows no P-Weekend revisions                                                                  |
| A10 | Supervisor-specific access                            | Supervisor S opens My team, T and V                                                                                                                      | ✓ T with only the supervised P-Weekend assignment; V (general supervision) with all of V's current assignments. ✗ T's P-School assignment gives `404`; I gives `404`. ✗ S cannot create supervision naming themselves (`403`, audited). ✓ coordinator C's designation gives C no access                        |
| A11 | Access revocation after assignment changes            | End T's P-School assignment (end = today − 1); revoke the School Manager's grant; transfer an assignment from P-School to P-Masjid as the School Manager | ✓ the next request after the end date: the School Manager no longer sees T (unless other P-School assignments). ✓ grant revocation applies on the next request. ✗ the transfer is refused (no P-Masjid coverage), audited `cross_program_transfer`. ✗ the School Manager cannot reinstate the ended assignment |
| A12 | Minor and unknown-age protection                      | Admin, School Manager, Payroll Staff and the Safeguarding Officer each list and open M and U                                                             | ✓ the Safeguarding Officer sees both. ✗ Admin, managers and Payroll get `404`, and both are excluded from lists and totals. ✓ U is treated as protected. ✓ a date of birth contradicting KNOWN_ADULT gives the protective result and `ageConflict`. ✗ reclassification by Admin is refused                     |
| A13 | Restricted documents                                  | Upload a restricted "Police check" for T; Admin, the HR Officer, the Safeguarding Officer, T (self) and the School Manager list and download it          | ✓ only the Safeguarding Officer (and Owners) see it. ✓ T sees it only if the category is `VISIBLE`. ✗ others get `404` on the download; every successful download audited                                                                                                                                      |
| A14 | Historical qualification verification kept            | Add a First Aid qualification (expires 2027-01-31); the HR Officer verifies it; the clock moves past expiry; the expiry date is corrected; re-verify     | ✓ the first verification remains, tied to version 1, with its expiry at decision time. ✓ current state EXPIRED and then UNVERIFIED (new version). ✓ the new verification is tied to version 2. ✗ the uploader or the Person cannot verify                                                                      |
| A15 | Duplicate detection and optional merge                | Create "Amina Testperson" twice with the same work email; with merge approved, merge T′ into T                                                           | ✓ `409 POSSIBLE_DUPLICATE`, then token confirmation, then a review row. ✓ merge moves the records and marks T′ MERGED. ✗ merging two Persons linked to different accounts; a hidden candidate is not revealed                                                                                                  |
| A16 | Concurrent administrative edits                       | Two Admins `PATCH` T; two concurrent identical Person creations; two verifiers on the same version                                                       | ✓ exactly one wins each race; the others get `409`                                                                                                                                                                                                                                                             |
| A17 | No Phase 1 authentication regressions                 | The full Phase 1 suite (integration, E2E, axe, first-run, backup rehearsal)                                                                              | ✓ green, unchanged; existing users have `person_id = NULL`; MFA required for PROGRAM and ASSIGNED_PEOPLE grants                                                                                                                                                                                                |
| A18 | No premature payroll, scheduling or attendance        | Catalogue and schema scan                                                                                                                                | ✓ those permissions stay RESERVED; no such tables, columns, routes or response fields                                                                                                                                                                                                                          |
| A19 | No Department records required                        | The entire world above has none                                                                                                                          | ✓ every scenario passes; the DEPARTMENT scope cannot be granted (`400`); no department route exists                                                                                                                                                                                                            |
| A20 | One legal employer across programs                    | T's and I's paid engagements in four programs                                                                                                            | ✓ all reference the seeded legal employer by default; no picker needed. ✗ supplying an unknown employer is refused; the legal employer cannot be deactivated                                                                                                                                                   |

## 4. Concurrency tests

| Race                                                             | Expected                                                                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Two Admins editing one Person                                    | One succeeds; the other gets `409`                                                                                                     |
| Two simultaneous identical Person creations                      | One is created; the other gets `409 POSSIBLE_DUPLICATE`                                                                                |
| Two concurrent EMPLOYMENT creations for one Person               | Serialized by the person lock; the second receives `POSSIBLE_DUPLICATE`                                                                |
| Ending an engagement while an assignment is added                | Serialized: the assignment is refused (outside the dates) or it is ended with the engagement                                           |
| Assignment transfer while the manager's PROGRAM grant is revoked | The shared and exclusive locks serialize them: refused (`403`) or the revocation waits; never a transfer by an actor without authority |
| Linking one account to two Persons                               | One succeeds; the other gets `409`                                                                                                     |
| Unlinking while S's ASSIGNED_PEOPLE grant is in use              | Requests after the commit are refused; no partial state                                                                                |
| Program deactivation while a PROGRAM grant is created for it     | One wins; never an unrevoked grant on an inactive program                                                                              |
| Two supervision rows forming a cycle, created concurrently       | The person locks (ascending id) serialize them; the second is refused                                                                  |
| Two verifiers on one qualification version                       | Both decisions appended in order; the latest is current; each tied to the version (a stale version gives `409`)                        |
| Merge racing an edit of the source                               | The merge waits, then gets `409` (version) or merges the committed state                                                               |

## 5. Phase 1 regression

On every Phase 2 PR, the full Phase 1 suite runs unchanged. The catalogue test pins built-in
role contents to exactly the approved additions. The migration test proves:

- existing users, grants and roles are unchanged;
- no existing grant gains coverage.

## 6. Per-batch exit criteria

Every batch must meet all of these before review:

1. Prettier, ESLint, typecheck, and unit, contract and integration tests pass.
2. `prisma validate`, a fresh `migrate deploy` and the drift check pass.
3. Both builds and the full Playwright suite (with axe) pass.
4. gitleaks (git history) and `pnpm audit --prod` are clean.
5. The Phase 1 regression is green.
6. Each new endpoint has success, validation, authorization (in scope, other program, out of
   scope, age-protected, self) and concurrency tests where relevant.
7. Screenshots are recaptured only for new or changed screens, with synthetic data.
8. The PR summary includes actual commands and results, risks, migration impact and reviewer
   steps.
9. CI is green on the final commit.

## 7. Phase 2 acceptance report

`docs/PHASE-2-ACCEPTANCE.md` (Batch 2.13) uses the Phase 1 format:

- statuses PASS, FAIL, BLOCKED, DEFERRED and NOT YET VERIFIED;
- A1–A20, concurrency, accessibility, performance, security and open risks.

Production-only items (for example document storage) stay NOT YET VERIFIED unless actually
performed.
