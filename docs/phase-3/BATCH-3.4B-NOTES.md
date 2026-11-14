# Phase 3, Batch 3.4B — Supply Coverage (Backend)

**Status:** the design reconciliation was written **before coding**, as the brief requires. The implementation follows it. Each choice the approved documents do not settle is listed under "Design choices" for owner confirmation.

**Scope:**

- coverage requirements (requests) with the R12 lifecycle;
- coverage assignments (`PROPOSED` / `DRAFT` / `CONFIRMED` / `RELEASED`), with staging (Q2) and staged release (Q4);
- eligibility for substitutes (3.4A engine), with the snapshot taken at confirmation;
- atomic publication of requirements and coverage with their duty;
- the published-state projections (R12.3), computed internally only;
- `ONE_TIME` overlap authorizations naming coverage (Q3);
- the board, candidates and pay terms;
- workforce-impact categories H2, H3 and S1 (R4.3).

**Authorization and baseline:**

- authorized by the owner on 2026-11-12 as the second half of Batch 3.4 (Q1);
- baseline `main` at `815a013effb807dca0f98fce890176a68de6d34e`, the Batch 3.4A squash merge, PR #31;
- branch `feature/phase-3-batch-3.4b-coverage`.

**Not in this batch:**

- notifications and `/me/schedule` (3.5, S20);
- the frontend (3.6/3.7);
- the Phase 4 `ExpectedWorkSegment` API;
- payroll, rates and QuickBooks;
- activating enforcement in production;
- Batch 3.5.

## 1. Sources and precedence

**Read for this batch:**

- ARCHITECTURE §4.3–4.5 and §6;
- REFINEMENTS R2, R3, R4 and R6;
- CLARIFICATIONS R10–R12;
- DATA-MODEL §2.6, §2.7, §5.1, §5.3 and §6.1–6.3;
- API-CONTRACTS §4, §8, §9 and §10.2;
- PERMISSIONS-AND-SCOPES §1–§7;
- OPEN-DECISIONS: S12–S15, S20, S22, S28, S39, S42, and §13 (Q1–Q4);
- TEST-AND-ACCEPTANCE-PLAN: SA35–SA57, SA36 (r/r3), SA45 (r), SA65, SA66, SA68, SA69, SA71–SA76, SA91 and SA92;
- the 3.2, 3.3 and 3.4A notes and reviews.

**Precedence:** later revisions govern. R12 (Revision 3, S42) supersedes R4.1 (Revision 2), which superseded the original §4 table of API-CONTRACTS and DATA-MODEL §2.6/2.7. Q1–Q4 (2026-11-11) refine R12.

## 2. API contract reconciliation (§4 vs R12/§10.2 vs Q2/Q4)

| Route                                                   | Original (§4)                                                                                                | Governing rule                                                                                   | As implemented                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /schedules/coverage?programId&from&to&state`       | Board with covered and uncovered intervals                                                                   | R12.2: fill status only for `RELEASED`                                                           | Unchanged route. `state` filters by `EXPLORING`, `RELEASED`, `OPEN`, `PARTIALLY_COVERED` or `COVERED`. The working fill status and the published uncovered intervals are both returned. Paginated. |
| `POST /schedules/occurrences/:id/coverage-requirements` | `{localStartTime?, localEndTime?, reasonCategory, note?}`                                                    | §10.2: `releaseState`, default `EXPLORING`; R6/R12: the holder may create only `EXPLORING`       | As §10.2. `RELEASED` at creation needs a non-involved actor.                                                                                                                                       |
| `POST /schedules/coverage-requirements/:id/release`     | —                                                                                                            | §10.2 (R12): `EXPLORING` → `RELEASED`, pending                                                   | As §10.2: `{version, reasonCategory, note?}`.                                                                                                                                                      |
| `POST /schedules/coverage-requirements/:id/withdraw`    | —                                                                                                            | §10.2 (R12): immediate from `EXPLORING`; "reinstate" (pending) from published `RELEASED`         | As §10.2, plus `{version, reason}` (see P34B-3 for a never-published `RELEASED`).                                                                                                                  |
| `POST /schedules/coverage-requirements/:id/cancel`      | `{version, reason}`; the requirement status `CANCELLED`                                                      | R12: `CANCELLED` is reserved for a cancelled **duty**; a request the manager ends is `WITHDRAWN` | **Kept as an alias of `withdraw`**, with the same result (`WITHDRAWN`) and audit `via: "cancel"`. **P34B-2, owner choice.**                                                                        |
| `GET /schedules/coverage-requirements/:id/candidates`   | Eligible assignments with eligibility, warnings, conflicts and overlap needs                                 | S12, S13, S14, S29, R3                                                                           | As §4, paginated (`cursor`, `limit` ≤ 100).                                                                                                                                                        |
| `POST /schedules/coverage-requirements/:id/assignments` | `{substituteAssignmentId, localStartTime, localEndTime, payArrangement, acknowledgeWarnings?}` → `201 DRAFT` | §10.2: `status: PROPOSED\|DRAFT`; DRAFT needs `RELEASED`; R6: the substitute may prepare         | As §10.2, plus `eligibilityAcknowledgementReason` (P34A-16). `status` defaults to `PROPOSED` while `EXPLORING` and to `DRAFT` while `RELEASED` (P34B-4).                                           |
| `POST /schedules/coverage-assignments/:id/stage`        | —                                                                                                            | Q2: `PROPOSED` → `DRAFT`, working `RELEASED` requirement, re-runs eligibility and exclusions     | As Q2: `{version, acknowledgeWarnings?, eligibilityAcknowledgementReason?}`.                                                                                                                       |
| `POST /schedules/coverage-assignments/:id/release`      | `{version, reasonCategory, note?}`: `CONFIRMED` → `RELEASED` (immediate)                                     | **Q4: staged until published**                                                                   | As §4's body. The result is a **pending** release; the published state stays `CONFIRMED` until publication.                                                                                        |
| `POST /schedules/coverage-assignments/:id/cancel`       | `DRAFT` only                                                                                                 | R12 adds `PROPOSED`                                                                              | `PROPOSED` or `DRAFT` (never published), immediate: `{version, reason?}`.                                                                                                                          |
| `POST /schedules/overlaps/authorizations`               | `occurrenceIds` for `ONE_TIME`                                                                               | Q3: may also name coverage assignments                                                           | New optional `coverageAssignmentIds` (additive). Each needs a ≥ 2-item total.                                                                                                                      |
| `POST /schedules/publications`, preview                 | Duties and slots                                                                                             | DATA-MODEL §2.4 and R12: `subject_type = COVERAGE`; requirements are published too (R12.4)       | Requirements and coverage publish **in their duty's unit**. New subject types `COVERAGE_REQUIREMENT` and `COVERAGE`. New problems and warnings: §6.                                                |
| `scheduleResolution` (Phase 2 changes)                  | P32-14 refused `partlyCovered`, `fullyCovered` and `providedCoverage` "until 3.4/3.5"                        | R4.3                                                                                             | **Accepted now**: H2, H3 and S1 per R4.3. `acknowledgeWarnings` stays refused (notifications are 3.5).                                                                                             |

**No other routes are added.** In particular:

- no edit route for intervals: requirements and coverage are immutable apart from their lifecycle (to change an interval, withdraw or release it and create a new one);
- no discard route: R12's `RELEASED*` → `EXPLORING` "discard" is not in §10.2 (P34B-3);
- no history route: history is in the append-only revision tables, the publication items and the audit log; the board returns revision numbers.

## 3. Lifecycles

Each requirement and coverage row has a **working** state and a **published** state, exactly as duties do (S7). `revision` is the working revision, and `published_revision` points to the revision the last publication published. A change is pending while `revision ≠ published_revision`, except for rows that were never published and are already terminal.

### 3.1 Requirement (`release_state`)

| From (working)              | Action                                           | To (working) | Published?                                                                            |
| --------------------------- | ------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------- |
| —                           | create `EXPLORING` (holder allowed, R12)         | `EXPLORING`  | never published                                                                       |
| —                           | create `RELEASED` (not involved)                 | `RELEASED`   | pending                                                                               |
| `EXPLORING`                 | `release` (not involved)                         | `RELEASED`   | pending                                                                               |
| `EXPLORING`                 | `withdraw` / `cancel`                            | `WITHDRAWN`  | immediate (nothing was published); its `PROPOSED` coverage → `CANCELLED`              |
| `RELEASED`, never published | `withdraw` / `cancel` (not involved)             | `WITHDRAWN`  | immediate; refused while `DRAFT` coverage exists (P34B-3)                             |
| `RELEASED`, published       | `withdraw` = reinstate the holder (not involved) | `WITHDRAWN`  | **pending**; refused while any coverage is `CONFIRMED` or `DRAFT` in the working copy |
| live                        | the duty is cancelled                            | `CANCELLED`  | pending if it was published, with the duty                                            |
| live                        | workforce impact (R4)                            | `SUPERSEDED` | published by the impact publication                                                   |

`EXPLORING` is never published and never enters the projections. `WITHDRAWN`, `CANCELLED` and `SUPERSEDED` are terminal.

### 3.2 Coverage assignment (`status`)

| From (working)       | Action                                                    | To (working)                                 | Published                                     |
| -------------------- | --------------------------------------------------------- | -------------------------------------------- | --------------------------------------------- |
| —                    | create `PROPOSED` (requirement `EXPLORING` or `RELEASED`) | `PROPOSED`                                   | never published                               |
| —                    | create `DRAFT` (requirement working `RELEASED`)           | `DRAFT`                                      | pending: confirmation                         |
| `PROPOSED`           | `stage` (Q2)                                              | `DRAFT`                                      | pending                                       |
| `PROPOSED` / `DRAFT` | `cancel`                                                  | `CANCELLED`                                  | immediate (never published)                   |
| `DRAFT`              | publication                                               | `CONFIRMED`                                  | `CONFIRMED`, with the eligibility snapshot    |
| `CONFIRMED`          | `release` (Q4)                                            | `RELEASED`                                   | **pending**; published `CONFIRMED` until then |
| `CONFIRMED`          | the duty is cancelled (SA43)                              | `RELEASED`                                   | pending, with the duty                        |
| live                 | workforce impact                                          | `SUPERSEDED`, or `RELEASED` for S1 `RELEASE` | impact publication                            |

Nothing confirms automatically:

- `DRAFT` becomes `CONFIRMED` only through a publication by a non-involved publisher (§6);
- the S1 `REASSIGN_COVERAGE` exception follows P34A-7; see P34B-9.

When a substitute's coverage is released, the interval reopens as **uncovered**. The holder stays released, so the holder is **never** automatically responsible again; reinstatement is a separate, explicit, published action (R12, Q4).

### 3.3 Projections (R12.3; published state only; internal, no Phase 4 API)

For a published, live duty O:

- **holder expected** = O.published − ⋃ (published `RELEASED` requirements of O);
- **substitute S expected** = ⋃ (S's published `CONFIRMED` coverage);
- **uncovered** = ⋃ (published `RELEASED` requirements) − ⋃ (published `CONFIRMED` coverage).

They are computed with `tstzmultirange` in one SQL function (`coverage_projection(occurrence_ids)`). The board and the tests use it. `EXPLORING`, `PROPOSED`, `DRAFT`, `WITHDRAWN`, `CANCELLED` and any unpublished change never enter it.

## 4. Data model (two additive migrations)

1. **`20261123120000_coverage_enums`** (`ALTER TYPE … ADD VALUE` must commit before use):
   - `schedule_publication_subject` gains `COVERAGE_REQUIREMENT` and `COVERAGE`;
   - new enums:
     - `coverage_reason_category` (S22);
     - `coverage_release_state`;
     - `coverage_assignment_status`, with `PROPOSED`;
     - `coverage_pay_arrangement` (S15);
     - `coverage_change_reason`.
2. **`20261123130000_supply_coverage`:**
   - **`coverage_requirements`:**
     - the occurrence, plus the occurrence's frozen program, holder assignment and holder Person (denormalized, immutable, checked by trigger);
     - `start_at`/`end_at` (immutable);
     - `reason_category`, `reason_note` (≤ 300, redacted by the API);
     - `release_state`, `self_prepared`;
     - `revision`, `published_revision`, `published_release_state`, `published_start_at`, `published_end_at`;
     - `version` and audit columns.
   - **`coverage_requirement_revisions`:** append-only.
   - **`coverage_assignments`:**
     - the requirement, occurrence, program and holder Person (denormalized);
     - `substitute_assignment_id` and `substitute_person_id` (composite FK to `assignments(id, person_id)`);
     - `start_at`/`end_at` (immutable);
     - `pay_arrangement`;
     - `status`, `published_status`, `revision`, `published_revision`;
     - `eligibility_snapshot` (set once, at confirmation);
     - `acknowledged_warnings` and `acknowledgement_reason` (the preparer's acknowledgement, informational);
     - `released_reason_category` and `released_note`;
     - `self_prepared`, `version` and audit columns.
   - **`coverage_assignment_revisions`:** append-only.
   - **`overlap_authorization_coverages`** (Q3): `authorization_id`, `coverage_assignment_id`, `approved_start_at`, `approved_end_at`; immutable, mirroring `overlap_authorization_occurrences`.
   - **`shift_occurrences.succeeds_coverage_id`** (DATA-MODEL §5.3), and the same column on revisions. Set only for `SUCCESSION` duties created by `ATTRIBUTE_TO_SUBSTITUTE`.
   - **The permission `schedules.read_coverage_terms`** (S15): Org and Program scopes, SENSITIVE, delegable; OWNER automatically, ADMIN as proposed in PERMISSIONS §2; not PAYROLL_STAFF.
   - **`schedule_invariant_violations`** is replaced with I3–I5 rows added (DATA-MODEL §6.1).

**Database guarantees** (Option A; deferrable GiST exclusions and deferred constraint triggers; DATA-MODEL §5.1/§6.3):

| Invariant                                                                                                                                                           | Mechanism                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| I3 working: live (`EXPLORING`, `RELEASED`) requirements of one occurrence do not overlap                                                                            | `EXCLUDE (occurrence_id =, tstzrange &&) WHERE release_state IN (…)` deferrable                               |
| I3 published: published `RELEASED` requirements do not overlap                                                                                                      | `EXCLUDE … WHERE published_release_state = 'RELEASED'`                                                        |
| I3 containment: working live ⊆ the occurrence's working interval (occurrence live); published `RELEASED` ⊆ the occurrence's published interval (`published_live`)   | deferred constraint triggers on both tables (occurrence changes re-check), locking the occurrence `FOR SHARE` |
| I4: `DRAFT`/`CONFIRMED` coverage of one requirement does not overlap; containment in the requirement                                                                | exclusion + `CHECK`-by-trigger at insert (intervals are immutable)                                            |
| I4 published: published `CONFIRMED` coverage of one requirement does not overlap                                                                                    | exclusion                                                                                                     |
| I5 working: `DRAFT`/`CONFIRMED` coverage of one substitute assignment does not overlap other such coverage, nor that assignment's live duties                       | exclusion + deferred triggers on both tables, locking the substitute assignment `FOR SHARE`                   |
| I5 published: published `CONFIRMED` coverage vs other published `CONFIRMED` coverage and published live duties of that assignment                                   | exclusion + the same triggers                                                                                 |
| Status vs requirement: `PROPOSED` needs a live requirement; `DRAFT`/`CONFIRMED` (working) need working `RELEASED`; published `CONFIRMED` needs published `RELEASED` | deferred trigger on both tables                                                                               |
| I6 for coverage: the substitute assignment is `ACTIVE`, in the occurrence's program (S12), and current on the duty's local date                                     | deferred trigger on coverage and on `assignments` (an end or transfer that would strand live coverage fails)  |
| Not the holder                                                                                                                                                      | `CHECK (substitute_person_id <> holder_person_id)`                                                            |
| No volunteer for paid (S14)                                                                                                                                         | trigger: a `VOLUNTEER` substitute engagement needs a `VOLUNTEER` holder engagement                            |
| Transitions, immutable fields, snapshot set once                                                                                                                    | `BEFORE UPDATE` triggers; `DELETE`/`TRUNCATE` refused                                                         |
| Revisions are append-only; the working and published copies equal their revisions; a published revision has its publication item                                    | triggers mirroring the 3.1A `schedule_revision` and 3.2 `schedule_publication` guards                         |

No existing migration is modified. Functions and triggers created by earlier migrations are left untouched. New behaviour on existing tables, such as the occurrence-side containment and I5 checks and the assignment-side I6 check, is added as **new** triggers.

## 5. Access (PERMISSIONS §4–§6, R6)

**Reading:**

- **The board, a requirement and its coverage:** `schedules.read` covering the **holder's** duty (the assignment predicate with age protection). A substitute is named only when `schedules.read` also covers the substitute's assignment with age protection. That is normally true under S12, because it is the same program. Otherwise the substitute is withheld: `substitute: null`, `substituteWithheld: true`.
- **Reason:**
  - the category is shown to readers with working access (`schedules.manage`) to the duty;
  - the note is never shown on read endpoints. It is stored redacted, kept in the revisions and the audit log, and never returned to the substitute or to employees (PERMISSIONS §4).
- **Pay arrangement:** returned only with `schedules.read_coverage_terms` covering the program; otherwise `null` and `termsWithheld: true`.

**Writing:**

- **Requirement writes:** `schedules.manage` with working access to the duty (the 3.1A write path), under the Person locks.
  - **Holder involved:** only create `EXPLORING`, and withdraw an `EXPLORING` request. `release`, creation as `RELEASED`, reinstatement, and withdrawal of a `RELEASED` request are refused `403`, audited `own_schedule`.
- **Coverage writes:** working access to the duty, **and** `schedules.manage` covering the substitute's assignment, **and** `workforce.read` covering the substitute, with age protection (PERMISSIONS §5).
  - **The substitute or the holder may prepare** (`PROPOSED`, `DRAFT`, `stage`, cancel), marked `self_prepared` (R6).
  - **Release of confirmed coverage** is a decision, so an involved actor is refused `403`.
- **Organization-managed slot duties:** coverage needs organization-scope `schedules.manage` and organization-wide `workforce.read` (R-M3).
  - **An age-protected substitute may cover a slot duty only if the slot is organization-managed** (the SM4 rule applied to coverage; SM5 stays open).

## 6. Eligibility, overlap and publication

**At creation and staging,** each with fresh locks:

- **Structural (always enforced; `422 NOT_ELIGIBLE`, no override):**
  - the substitute assignment is missing, `CANCELLED`, not current on the duty's date, or in another program (S12);
  - the substitute is the holder;
  - a volunteer would cover paid work (S14).
- **Qualifications (3.4A engine, unchanged semantics):** the substitute Person and engagement kind are evaluated against the requirements that apply to the **duty's** frozen program and position, on the duty's dates (P34A-4).
  - **Once enforcement is active:**
    - `BLOCKING` or unclassified unmet → `422 NOT_ELIGIBLE`;
    - `ADVISORY` unmet or expiring → acknowledgement plus reason (`409 WARNINGS_UNACKNOWLEDGED`, P34A-16).
  - **Before activation:** findings are displayed only.
  - PP-L4 (`issued_on`) is unchanged and unresolved.
- **Position suitability (S13 tier 3):** a substitute assignment whose position differs from the duty's frozen position raises `POSITION_DIFFERENT`, which needs acknowledgement plus reason. It applies **whether or not enforcement is active**, because it does not depend on the R11 classification (P34B-6).
- **Overlap (I7):**
  - The substitute's coverage is compared with their other assignments' live duties and live coverage.
  - An unauthorized overlap is a **flag** on `PROPOSED`/`DRAFT`, never a refusal. At publication it blocks (`OVERLAP_UNAUTHORIZED`).
  - Same-assignment collisions are I5: `409 CONFLICT` from the service pre-check, or at commit.
- **Busy details:** a substitute's other commitments are returned only as time ranges (`startAt`, `endAt`, `authorized`), with no program, duty or location detail. This applies to every other assignment, not only other programs, which is stricter than S29. There is no separate `BUSY` marker in the coverage contract, although a contract comment still uses that word.

**At publication** (the 3.2 path, extended):

- **The unit** is a duty plus its pending requirements and coverage (and its slot, as before). Naming the duty publishes its coverage changes, and vice versa: the board lists `occurrenceId`.
- **Persons locked:** the holder's and every substitute's Person is locked `FOR UPDATE`, in ascending order, with the duties' Persons.
- **Problems** (`422 PUBLICATION_BLOCKED`, nothing published):
  - **`SELF_INVOLVED`:** the caller is the holder or the substitute of a pending coverage item.
  - **`COVERAGE_REQUIREMENT_NOT_RELEASED`:** `DRAFT` coverage would be confirmed without its requirement being published `RELEASED` (defence in depth; the unit normally prevents it).
  - **`OVERLAP_UNAUTHORIZED`:** for coverage, with the coverage id.
  - **`SAFEGUARDING_REQUIREMENT_UNMET` / `REQUIREMENT_UNCLASSIFIED`:** the substitute, re-evaluated now. A stale acknowledgement or an earlier evaluation is never reused.
  - **`NOT_ELIGIBLE_SUBSTITUTE`:** a structural failure that appeared after drafting, such as an assignment that ended or was cancelled.
- **Warnings:** `ELIGIBILITY_ADVISORY_UNMET`, `QUALIFICATION_EXPIRING` and `POSITION_DIFFERENT` for coverage. Each needs acknowledgement by the **publisher**, with a reason.
- **Writes:**
  - requirements' and coverage's published pointers and states;
  - `DRAFT` → `CONFIRMED`, with the immutable **eligibility snapshot** written on the coverage row and on its publication item;
  - published intervals;
  - items `COVERAGE_REQUIREMENT` and `COVERAGE`;
  - all in the same transaction. The deferred constraints are checked at commit.

## 7. Workforce impact (R4.2–R4.7; P32-14 lifted for coverage)

**Categories:**

| Category | Definition                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1       | No published or working `RELEASED` requirement with confirmed coverage                                                                                     |
| H2       | Some, but not all, of the interval is covered by `CONFIRMED` coverage                                                                                      |
| H3       | The whole interval is covered by `CONFIRMED` coverage                                                                                                      |
| S1       | Coverage the subject assignment provides after the cut-off (`DRAFT` or `CONFIRMED`; `PROPOSED` is cancelled automatically, because it is only a candidate) |

**Resolutions:**

- **H2 `ATTRIBUTE_TO_SUBSTITUTE` (covered part), plus `CANCEL`/`REASSIGN` for the uncovered part:**
  - each confirmed coverage interval becomes a `SUCCESSION` one-off on the substitute's assignment, with `succeeds_occurrence_id` and `succeeds_coverage_id`;
  - the requirement and the coverage become `SUPERSEDED`;
  - `REASSIGN` creates one successor per uncovered piece on the target.
- **H3:** `ATTRIBUTE_TO_SUBSTITUTE` or `CANCEL`.
- **S1:**
  - **`RELEASE`:** the coverage becomes `RELEASED` and is published by the impact publication. The covered duty's interval reopens as uncovered, and its holder stays released.
  - **`REASSIGN_COVERAGE`:** see P34B-9.
- **Duties cancelled by H1 `CANCEL`:** their requirements become `CANCELLED`, and their coverage is released or cancelled, as in SA43.
- **`REASSIGN` / `MOVE_WITH_ASSIGNMENT`:** the original's requirements and coverage become `SUPERSEDED`. A transfer never carries coverage, which is re-requested in the new program (R4.5).
- **The token** includes every affected requirement's and coverage's id and version (SA73).
- **Successors** follow P34A-7: they are published only if no blocking problem and no unacknowledgeable warning applies; otherwise they stay drafts.

## 8. Design choices (✅ Owner-approved 2026-11-14, with the P34B-11 and P34B-13 clarifications in `OPEN-DECISIONS.md` §14)

| ID      | Choice                                                                                                                                                                                                                                                                                                                  | Why                                                                                                                                                                                                                                                                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P34B-1  | **Intervals are immutable.** Requirements and coverage have no edit route; a change is a withdrawal or release plus a new row. The only interval movement is the duty's own (§9).                                                                                                                                       | §4 and §10.2 define no edit route. Immutability makes "approved interval" and history unambiguous, and keeps Q3 bounded.                                                                                                                                                                                                       |
| P34B-2  | **`POST …/coverage-requirements/:id/cancel` is kept as an alias of `withdraw`** (result `WITHDRAWN`).                                                                                                                                                                                                                   | R12 reserves `CANCELLED` for a cancelled duty. The brief lists both routes. The owner may remove the alias.                                                                                                                                                                                                                    |
| P34B-3  | **A pending, never-published `RELEASED` request is withdrawn immediately** (nothing was published). R12's "discard → `EXPLORING`" has no route; re-create an `EXPLORING` request instead.                                                                                                                               | §10.2 defines only `release` and `withdraw`; no new route is invented.                                                                                                                                                                                                                                                         |
| P34B-4  | **The coverage `status` default** follows the requirement: `PROPOSED` while `EXPLORING`, `DRAFT` while `RELEASED`. An explicit `DRAFT` on `EXPLORING` is `409`.                                                                                                                                                         | §10.2 makes `status` a request field without a default.                                                                                                                                                                                                                                                                        |
| P34B-5  | **R6 for coverage:** the holder and the substitute may prepare (create, stage, cancel), marked `self_prepared`. Releasing a request or a coverage, reinstating the holder, and publishing need someone else.                                                                                                            | PERMISSIONS §5 and §7 (R6) supersede §4's "substitute not oneself".                                                                                                                                                                                                                                                            |
| P34B-6  | **`POSITION_DIFFERENT` warns even before activation.**                                                                                                                                                                                                                                                                  | S13 tier 3 does not depend on R11 classification. Qualification tiers still follow P34A-5.                                                                                                                                                                                                                                     |
| P34B-7  | **The holder's overlap detection is unchanged:** it still uses the duty's full interval, even when part of it is released.                                                                                                                                                                                              | Conservative: it can only ask for more authorizations, never fewer. Changing it would alter 3.3 semantics.                                                                                                                                                                                                                     |
| P34B-8  | **`moveFutureDuties`** (position change) is **refused** (`409 COVERAGE_ON_MOVED_DUTIES`) while a moved duty has a live requirement or coverage.                                                                                                                                                                         | SA47 says "re-validates coverage" without a rule. Refusal is fail-safe and never silently drops a substitute.                                                                                                                                                                                                                  |
| P34B-9  | **S1 `REASSIGN_COVERAGE`** creates the new coverage and confirms it in the impact publication **only if** it has no blocking problem, no warning and no unauthorized overlap. Otherwise it stays `DRAFT` and the old coverage is still released.                                                                        | The same rule as successors (P34A-7). It never widens the P32-10/F1 exception.                                                                                                                                                                                                                                                 |
| P34B-10 | **The board** is paginated (`limit` ≤ 200). Notes and pay are withheld as §5 describes.                                                                                                                                                                                                                                 | S31 and PERMISSIONS §4.                                                                                                                                                                                                                                                                                                        |
| P34B-11 | **The payment arrangement is required at creation** (§4), even for a manager without `read_coverage_terms`, who then cannot read it back.                                                                                                                                                                               | S15 gates reading only.                                                                                                                                                                                                                                                                                                        |
| P34B-12 | **The successor link is stored on the coverage** (`coverage_assignments.successor_occurrence_id`), not as `shift_occurrences.succeeds_coverage_id` (DATA-MODEL §5.3). The successor duty keeps `succeeds_occurrence_id` (3.2).                                                                                          | R4.3 says "coverage SUPERSEDED, linking to the successor occurrence". This gives the same two-way linkage without changing every writer of duty revisions. A **minor DATA-MODEL deviation**.                                                                                                                                   |
| P34B-13 | **The Batch 3.3 overlap list, busy view and revocation "affected" list stay duty-only.** Coverage overlaps (I7) are reported on coverage responses and candidates (`conflicts`, busy time ranges only), and are **blocked at publication** (`OVERLAP_UNAUTHORIZED` with `subjectType: COVERAGE`).                       | This keeps the 3.3 contracts unchanged. Q3 authorizations still classify coverage everywhere a decision is made.                                                                                                                                                                                                               |
| P34B-14 | **Started intervals:** a request or coverage whose **interval** has started cannot be created, released, staged or reinstated (`409 OCCURRENCE_STARTED`). There is no exception path in 3.4B. Coverage drafted before the start but published after it raises `STARTED_DUTY_CHANGE`.                                    | The S24 analogue. It uses the interval, not the duty, so cover for the rest of a duty that has begun is still possible.                                                                                                                                                                                                        |
| P34B-15 | **Only a single-duty cancellation and impact resolutions cascade to coverage.** Template, timetable and slot changes that would cancel, move or shrink a duty with live coverage are refused (`409 COVERAGE_OUTSIDE_DUTY`, by the database check for every path).                                                       | Fail-safe: no silent loss of a substitute. The manager withdraws or releases first.                                                                                                                                                                                                                                            |
| P34B-16 | **Slot duties under impact:** attribution successors keep their slot (the 3.2 succession rule). A **single**-holder slot cannot take two live successors, so H2 with `REASSIGN` is refused there (`SLOT_HOLDER_LIMIT`, the I9 check).                                                                                   | Existing invariant; documented, not changed.                                                                                                                                                                                                                                                                                   |
| P34B-17 | **S1 at the cut-off:** coverage the assignment provides that has started blocks `END` and `START_LATER` like a started duty (`ASSIGNMENT_HAS_STARTED_DUTIES`). Published or started coverage blocks `CANCEL` (the S37 analogue). A transfer strands only coverage that has not started.                                 | Mirrors the 3.2 duty rules exactly.                                                                                                                                                                                                                                                                                            |
| P34B-18 | **The board** returns the working state to working readers (`schedules.manage` with working access), and the **published state only** to other readers (for example a supervisor with `schedules.read`). Eligibility and conflicts are computed on mutation responses and candidates, **not on the board** (cost, S31). | PERMISSIONS §3–§4: visible readers without working access see published revisions only.                                                                                                                                                                                                                                        |
| P34B-19 | **Involvement in impact resolutions** (R6.1) also covers the substitutes of attributed coverage, the holders of the duties that S1 coverage covers, and a `REASSIGN_COVERAGE` target.                                                                                                                                   | It is conservative: the resolver changes their schedules.                                                                                                                                                                                                                                                                      |
| P34B-20 | **`discard-change` refuses a duty whose pending cancellation cascaded to published coverage** (`409`). Publish the cancellation instead, then re-request coverage if the duty is restored.                                                                                                                              | Restoring only the duty would leave the cascaded request cancellation and coverage release pending on a live duty, where a later publication would reinstate the holder and release the substitute. A cancelled request is permanent history, so the cascade cannot be reverted. Fail-safe, like P34B-15 (security re-review). |

## 9. Changes to earlier behaviour

- **Duty edits or timetable/template changes** that would leave a live requirement or coverage outside the duty: `409 COVERAGE_OUTSIDE_DUTY` (R2, §9.6). The service pre-checks the single-duty path; the database is the backstop for every path, and its error is mapped to the same code.
- **Cancelling a single duty** (`POST /schedules/occurrences/:id/cancel`, including a started slot duty under the exception) also:
  - cancels its live requirements;
  - cancels its `PROPOSED`/`DRAFT` coverage;
  - releases its `CONFIRMED` coverage.

  These changes are pending and published with the duty (SA43). Such a cancellation cannot be discarded once it has cascaded to published coverage (P34B-20). A published cancelled duty cannot be restored; it is re-created instead.

- **Workforce-impact cancellations** (H1/H2/H3) mark the duty's requirements and coverage `SUPERSEDED` and publish them **at once** in the impact publication. Nothing is left pending (R4.3).
- **Template, timetable and slot changes** do not cascade. They are refused while live coverage would be stranded (`409 COVERAGE_OUTSIDE_DUTY`, P34B-15).

- **Publication** has new subject types, problems and warnings (§6).
- **Overlap detection** includes coverage items (the substitute's side).
- **`ONE_TIME` authorizations** may name coverage (Q3). The Phase 3.3 list, busy and authorization responses are unchanged for duty-only data.
- **Phase 2:** an assignment end, cancellation or transfer with S1 coverage now returns `409 SCHEDULE_IMPACT` (the S1 category), where before the database would have refused it at commit.

## 10. Residuals carried forward (not resolved by this batch)

The following are carried forward unchanged:

- PP-L4 (`issued_on` ignored);
- F3 and F8;
- P33-14 (pre-production monitoring and anti-probing);
- SM5;
- the P32-10/F1 exception, not widened;
- the 3.4A residuals: L1, L3, the requirement create/end race (P34A-8), and the uncached report.

**New residuals from 3.4B (recorded, not resolved):**

- **L2** (security review, Low, accepted): a holder's own duty cancellation cascades their confirmed coverage to a pending `RELEASED`. Publication still needs a different publisher (R6), who sees `SELF_PREPARED`. The aggravating discard path found by the re-review is closed (P34B-20). Recommended later hardening: mark cascaded items `self_prepared` when the actor is the holder.
- **Re-review Info items** (accepted, `BATCH-3.4B-SECURITY-REVIEW.md`): a 403/404 difference on visible-but-unmanageable duties, which needs an unguessable id; withheld flag vs eligibility predicate; idempotent replay of a creation.
- **Not measured at S31:** workforce impact with coverage, and the overlap gate with dense coverage across many Persons.
- **Mutation C16** survived as an equivalent mutant (unreachable branch; the database check D4 is killed).
- **P34B-7:** the holder's overlap detection still uses the whole duty interval (conservative).

## 11. Tests and verification

- **Integration:** `coverage.int-spec.ts`, 32 tests on a scratch database: SA35–SA37, SA39–SA43, SA45, SA54, SA68, SA69, SA71–SA73, SA75, SA91, SA92, R6, S13, S14, S15, minors, candidates (S29), atomic publication, Q3, R2/§9.6, database invariants, idempotency and audit, board, P34B-8 and P34B-9, and four deterministic races. Enforcement is activated only on the scratch database, at the end.
- **Performance:** a coverage S31 test in `scheduling-performance.int-spec.ts` (see `../perf/phase-3-3.4b.md`).
- **Unit and contract:** `coverage-intervals`, `coverage-substitute`, the publication planner, `coverage.spec.ts`, plus pin updates to existing migration, route-protection and A18 tests.
- **Mutation:** 24 mutants, 23 killed, C16 equivalent.
- **Security review:** `BATCH-3.4B-SECURITY-REVIEW.md`.
- **15 checks:** `BATCH-3.4B-LOCAL-VERIFICATION.md`.

## 12. Lifecycle acceptance (R12, Q1–Q4)

"Implemented" names the enforcing code or constraint; "Tested" names the integration test (`coverage.int-spec.ts` unless stated) and any mutant that proves the test depends on that code.

| Requirement                                                                    | Implemented                                                                                                                                                        | Tested                                                                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `EXPLORING` does not release the holder                                        | The R12.3 projection reads only published `RELEASED` requests; `EXPLORING` is never published (`published_release_state` CHECK)                                    | SA36 ("exploring changes nothing"); mutant C12                                             |
| `PROPOSED` substitutes do not alter published responsibilities                 | `PROPOSED` is never published (CHECK on `published_status`); the projection reads only published `CONFIRMED`                                                       | SA36, SA91                                                                                 |
| `PROPOSED` → `DRAFT` is explicit (Q2)                                          | Only `POST …/coverage-assignments/:id/stage`; it requires a `RELEASED` request; DB commit check                                                                    | SA91; mutants C17 (API) and D4 (database)                                                  |
| `RELEASED` affects published responsibilities only through publication         | A release is pending (`published_*` unchanged) until an authorized publication; R6 forbids releasing or publishing one's own                                       | SA35 (projection unchanged before publication), R6 test; mutants C3, C4                    |
| `DRAFT` is never treated as published `CONFIRMED`                              | `CONFIRMED` only through the publication writer, with `published_status` and a snapshot (CHECK `status <> 'CONFIRMED' OR published_status = 'CONFIRMED'`)          | SA35, database-invariant test                                                              |
| Publishing release and confirmation is atomic                                  | Request and coverage share their duty's publication unit; one transaction; every gate is evaluated before any write                                                | "atomic publication" test; mutant C9                                                       |
| Partial and multiple substitutes give correct uncovered intervals              | `coverage-intervals.ts` (`union`, `subtract`); I4 exclusion between substitutes of one request                                                                     | SA36 (10:00–11:00 uncovered), SA37 (two split, third refused); unit tests; mutants C12, D1 |
| Releasing confirmed coverage is staged until publication (Q4)                  | Release sets the working status `RELEASED`; the published `CONFIRMED` stays until publication                                                                      | SA92; both release-vs-publication races; mutant C14                                        |
| The holder is not reinstated automatically                                     | Reinstatement is a separate `withdraw` by another person (R6)                                                                                                      | SA92 ("never reinstated automatically")                                                    |
| Reinstatement is blocked while confirmed coverage remains                      | API refusal, plus the `coverage_requirements_coverage_check` trigger (working and published branches)                                                              | SA92 (mutant C18); SA35 direct-SQL published branch (mutant D7)                            |
| Cross-program substitutes use an assignment in the covered program (S12)       | Structural refusal `WRONG_PROGRAM`; DB I6 trigger (`coverage_substitute_assignment`)                                                                               | SA39; mutant C1                                                                            |
| Eligibility, safeguarding, position and overlap are rechecked at each boundary | Creation and staging: fresh assessment under locks. Publication: a fresh re-evaluation (S35, I5, I7, Q3) with a new snapshot; no earlier acknowledgement is reused | SA40/SA68, SA69, S13 tier 3, Q3; mutants C1, C2, C9, C15                                   |
| Eligibility and publication snapshots are immutable                            | Write-once snapshot guard; append-only revisions; no deletes                                                                                                       | S13 tier 3, database-invariant test; mutant D6                                             |
| Unauthorized readers see neither private eligibility nor pay terms             | M1 (eligibility only with working access to the substitute's assignment), S15 `read_coverage_terms`, `read_minors`, board published-only for non-working readers   | S15/minors test (including the M1 regression); board test; mutants C6, C7, C8              |
| Workforce impact accounts for covered duties                                   | H1/H2/H3 attribution, S1 release or `REASSIGN_COVERAGE`, token includes coverage versions, transfers supersede coverage, `move-future-duties` refused (P34B-8)     | SA71/SA72, SA72/SA75, SA45/SA73 and its race, P34B-8, P34B-9; mutants C10, C11             |

**Known limitations (implemented as designed, not defects):** P34B-7 (the holder's overlap detection uses the whole duty), P34B-13 (3.3 overlap lists stay duty-only), P34B-14 (no exception path for started intervals), P34B-15 (template, timetable and slot changes that would strand coverage are refused rather than cascaded), and no Phase 4 projection API (the R12.3 projection is internal).

## 13. Test-infrastructure follow-ups (non-blocking; not fixed in this batch)

- **Short synthetic name suffixes collide with the Phase 2 duplicate rule.** `letters()` and the `work` helper can produce `409 POSSIBLE_DUPLICATE` in setup. Seen in `schedules-publication-concurrency` (3.4B run 1) and in `work.int-spec.ts` A6 (3.4A). Fix: full-entropy suffixes. **Not fixed.**
- **Random-id assertion false positives.** The 3.4A `eligibility.spec.ts` case is **fixed** (`c2728cb`, a deterministic id with the assertion unchanged). The other specs were searched for the same pattern (random hex plus a negative regex); none remain.
- **The S31 preview p95 outlier under high database I/O** after the million-row seed, recorded in 3.4A and 3.4B. The threshold is unchanged. **Not fixed.**
- **Vacuous-assertion risk with `s.ok`/`s.problem`:** they return the response, not its body. One 3.4B test was vacuous until mutant E4 exposed it (fixed). Recommended: a typed helper that returns the body.

## 14. Final acceptance review (2026-11-14, read-only)

An independent, **read-only** reviewer assessed the committed code, migrations, contracts and tests at `ed1d402` (code `f052b95`). It made no edits and ran no tests. **No acceptance defect and no Critical, High or Medium finding.**

| Area                      | Verdict                                               | Notes                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P34B-11 pay privacy       | **Pass**                                              | `payArrangement` leaves the API only through `views()`, gated per program on `schedules.read_coverage_terms`. Candidates, publication, the impact preview, errors, audit details and snapshots carry no pay field. Idempotent replays are bound to the actor and request hash and re-check the duty.                                                        |
| P34B-20 discard safeguard | **Pass; no bypass**                                   | Discard locks the holder's Person and the duty, like every coverage writer and publication. A terminal request's or coverage's revision is frozen, so the `DUTY_CANCELLED` reason cannot be masked. Live published coverage implies a live published `RELEASED` request, so the request-side check is sufficient. No other route restores a cancelled duty. |
| C16                       | **Equivalent and unreachable; not counted as killed** | See `BATCH-3.4B-LOCAL-VERIFICATION.md`. The SA35 assertion genuinely tests the **request-side** published branch (D7). The **coverage-side** published branch has no direct test (Low).                                                                                                                                                                     |
| P34B-13 overlap           | **Pass**                                              | I7 is enforced at publication. Conflicts are shown only with working access, as time ranges. No doc claims the 3.3 views include coverage.                                                                                                                                                                                                                  |
| Integrity                 | **Pass**                                              | Only docs changed after `f052b95`. Migrations are new files only. The PR contains only 3.4B work, plus the test-only fix to a 3.4A flaky unit test.                                                                                                                                                                                                         |

**Low and Info items, recorded and not changed in this round** (test-only or wording; none affects behaviour or security):

- **Low (test gap):**
  - no direct-SQL test of the **coverage-side** published branch of `coverage_assignment_commit_check`;
  - SA43 covers only full coverage by one substitute; partial and multiple substitutes, an uncovered published request, and pre-staged release or withdrawal are verified in code, not by tests;
  - no test that a creator without `read_coverage_terms` sees **another** coverage's pay withheld (the check is per program, so the code is equivalent).
- **Low/Info (UX):** cancel then discard on a duty whose request was **never published** is allowed. The cascade has already cancelled that unpublished request and its draft coverage permanently. History and audit keep them, but the user gets no warning.
- **Info (wording):** the discard refusal message says "request coverage again if the duty is restored", but a published cancelled duty cannot be restored. The coverage contract comment still says `BUSY`. Both are left unchanged to avoid a code change after verification.
- **Info (policy, Owner decision; not invented here):**
  - no check ties the pay category to the substitute's engagement kind (for example, an employee recorded as `UNPAID_VOLUNTEER`);
  - S1 `REASSIGN_COVERAGE` copies the old coverage's pay category onto the replacement.
- **Info (migration):** the migration adds new objects and also replaces two existing database objects:
  - `overlap_authorization_commit_check` is widened for Q3;
  - `schedule_invariant_violations` gets the new rows.

  It adds enum values, the permission and its OWNER/ADMIN grants, and deferred constraint triggers on the existing tables `shift_occurrences` and `assignments`. Those triggers intentionally refuse writes that would strand coverage. Nothing is dropped and no existing data is rewritten.
