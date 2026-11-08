# Phase 3 Test and Acceptance Plan (Proposal)

Status: **Architecture APPROVED by the owner on 2026-11-08 (Revision 3, `a2b5257`; decision record: [`OPEN-DECISIONS.md`](OPEN-DECISIONS.md) §0). Implementation, migrations, merging, deployment and Batch 3.1 are not authorized.** **SA1–SA96 are adopted as the initial Phase 3 acceptance baseline.** No test exists yet. Revision 2 adds SA61–SA80 and revises SA36, SA44 and SA45 (§8). Revision 3 adds SA81–SA96 and revises SA36, SA67, SA70 and SA80 again (§9). **Synthetic data only.** Fixtures never contain
real names, programs or schedules. Example program names are created by tests at runtime
**[Existing convention]**.

## 1. Test layers

| Layer             | Location and tooling **[Existing]**                         | Phase 3 focus                                                                                            |
| ----------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Unit              | `apps/api/src/**/*.spec.ts`, vitest                         | Wall-time converter, recurrence expansion, interval arithmetic, eligibility rules, state machines        |
| Property tests    | vitest with a seeded generator (as the Phase 2 parity test) | Expansion never yields overlaps for one template; coverage arithmetic (original + coverage = occurrence) |
| Contract          | `packages/contracts/src/*.spec.ts`                          | Strict schemas; no tier-2 fields; local time formats; range limits                                       |
| Integration       | `apps/api/test/*.int-spec.ts`, real PostgreSQL              | Every endpoint, trigger, constraint, scope and race                                                      |
| Browser           | `apps/web/e2e/*.e2e.ts`, Playwright + axe                   | Workflows, employee views, accessibility, reflow                                                         |
| Performance smoke | `apps/web/e2e/*.ops.ts` → `docs/perf/phase-3-*.md`          | §5 targets at S31 volumes                                                                                |
| Migration         | Scratch databases (`partial-migrations`) **[Existing]**     | Additive migrations; guards; rehearsal                                                                   |

## 2. Synthetic world

- **Programs:** "Synthetic School", "Synthetic Hifdh", "Synthetic Weekend", "Synthetic Masjid"
  (created per test).
- **Persons:**
  - a teacher with School + Hifdh assignments (Scenario A);
  - a teacher with School + Weekend + Masjid volunteer assignments (Scenario E);
  - an Imam with Masjid Imam (presence-type) + office assignments (Scenario D);
  - two supply teachers (one with a School `SUPPLY_POOL` assignment, one with only a Weekend
    assignment);
  - a volunteer (`VOLUNTEER` engagement);
  - a minor student volunteer;
  - an unknown-age Person.
- **Actors:**
  - Owner;
  - Admin;
  - School scheduler (PROGRAM: `schedules.read`, `manage`, `publish`);
  - Hifdh scheduler;
  - Masjid scheduler;
  - overlap approver (PROGRAM: School + Hifdh);
  - School supervisor (ASSIGNED_PEOPLE);
  - each employee (SELF);
  - Payroll Staff;
  - a scheduler who also teaches (own-schedule tests).
- **Qualifications:** a required "Synthetic Safety Check" for the School Teacher position.
- **Clock:** an injected `Clock`, pinned to dates around 2027-03-14 (spring change) and
  2027-11-07 (autumn change), plus ordinary weeks.

## 3. Acceptance scenarios

### Recurrence (SA1–SA8)

| #   | Assertion                                                                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA1 | A Monday–Friday 08:30–15:30 template materializes exactly the weekday dates between start and horizon, with the correct instants in EST and EDT           |
| SA2 | An every-second-Saturday template (anchor date) produces the right dates; changing the anchor recomputes only future, unstarted, not-detached duties      |
| SA3 | Materializing or extending twice creates no duplicates (unique key) and returns the same counts                                                           |
| SA4 | A template cannot start before or end after its assignment; occurrences outside the assignment's dates are refused by the trigger even through direct SQL |
| SA5 | Exceptions: cancel one date, move one date, add one date; the next template change leaves detached dates untouched and lists conflicts                    |
| SA6 | Ending a template cancels later duties as draft revisions; published history before the end is unchanged                                                  |
| SA7 | Bulk one-off creation of 30 Salah duties with distinct times creates 30 independently identifiable duties with labels (Scenario D)                        |
| SA8 | Horizon warning appears within 4 weeks of `materialized_through`; no read request writes data                                                             |

### Time zones (SA9–SA14)

| #    | Assertion                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| SA9  | 02:30 on the spring-change date becomes 03:30 EDT, flagged `DST_SHIFTED`                                                              |
| SA10 | 01:30 on the autumn-change date resolves to the first (EDT) instant, flagged `DST_AMBIGUOUS_RESOLVED`                                 |
| SA11 | A 22:00–06:00 overnight duty lasts 7 h on the spring night and 9 h on the autumn night; both are attributed to the start's local date |
| SA12 | An overnight duty starting on an assignment's last day is allowed; one starting the day after is refused                              |
| SA13 | A client cannot shift a duty by sending an offset; local fields are authoritative and instants are recomputed by the server           |
| SA14 | "Today", current/past duty and started-duty rules are correct at 23:59 and 00:00 Toronto time, including both change nights           |

### Publishing and history (SA15–SA22)

| #    | Assertion                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| SA15 | Draft duties are invisible to employees, supervisors and readers without `manage`; publishing makes them visible                                 |
| SA16 | Editing a published duty creates a pending change; employees still see the published revision until republish; the diff lists the fields         |
| SA17 | Discarding a pending change restores the published values                                                                                        |
| SA18 | Publication is all or nothing: one blocking problem refuses the whole publication and changes nothing                                            |
| SA19 | Warnings need explicit acknowledgement; acknowledged codes are recorded on the publication                                                       |
| SA20 | Replaying a publish with the same `Idempotency-Key` returns the first result; a second publish with nothing pending records an empty publication |
| SA21 | Published revisions, publications, exceptions and snapshots refuse UPDATE and DELETE (triggers) and TRUNCATE (guards)                            |
| SA22 | A started duty cannot be edited through the ordinary path (`409`); an organization-scope exception with a reason is recorded as a revision       |

### Overlaps (SA23–SA30)

| #    | Assertion                                                                                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA23 | **Scenario A:** School 08:30–15:30 and Hifdh 11:00–13:00 overlap; without authorization, publication of both is blocked; with a standing authorization, both publish                |
| SA24 | The Person's day shows 7 h unique scheduled time and 9 h assignment-attributed time, both labelled as scheduled, not worked; expected segments list both, with the authorization id |
| SA25 | Two duties of the same assignment cannot overlap (exclusion constraint), including via direct SQL                                                                                   |
| SA26 | Adjacent duties (one ends 12:00, next starts 12:00) are not an overlap                                                                                                              |
| SA27 | A one-time authorization covers only its occurrences; a temporary one only its dates; a standing one until revoked                                                                  |
| SA28 | The Person themselves, or a holder of either assignment, cannot approve; an approver covering only one of the two programs is refused (audited)                                     |
| SA29 | Revoking an authorization lists affected future published overlaps and blocks their next publication; already-published revisions are unchanged                                     |
| SA30 | Different work locations in an authorized overlap raise an acknowledgement warning                                                                                                  |

### Multi-program workers (SA31–SA34)

| #    | Assertion                                                                                                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA31 | **Scenario E:** a worker with School, Weekend and Masjid assignments has one Person record. Each program scheduler sees only their program's duties. The employee sees all their own duties in one schedule |
| SA32 | A School scheduler checking the worker's availability sees "busy (other program)" with times only, never the other program's labels or positions                                                            |
| SA33 | An ASSIGNED_PEOPLE supervisor of the Weekend assignment sees only Weekend duties                                                                                                                            |
| SA34 | Listing and single-resource reads agree (schedule parity test over random worlds)                                                                                                                           |

### Supply coverage (SA35–SA42)

| #    | Assertion                                                                                                                                                                                                                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA35 | **Scenario B:** full coverage of a published duty by a School supply teacher; the original duty stays published and intact; the original holder has no expected segment for it; the substitute has one; history shows both |
| SA36 | **Scenario C:** coverage 08:30–11:00 of 08:30–15:30; the original holder is expected 11:00–15:30; the exact interval is stored; the board shows the remainder as uncovered when relevant                                   |
| SA37 | Two substitutes split one requirement; overlapping coverage intervals are refused (exclusion)                                                                                                                              |
| SA38 | Releasing a confirmed coverage re-opens the interval; the requirement status follows                                                                                                                                       |
| SA39 | A substitute with only a Weekend assignment cannot cover a School duty until a School supply-pool assignment exists (S12); afterwards they can, with the same Person                                                       |
| SA40 | Missing required qualification blocks; different position or qualification expiring within 30 days warns and needs acknowledgement; the eligibility snapshot is stored and never changes                                   |
| SA41 | A volunteer engagement cannot cover a paid duty (S14); the original holder cannot cover themselves                                                                                                                         |
| SA42 | **Scenario F:** an unscheduled one-off duty for a coverer, with a reason, follows publication, overlap and eligibility rules and is audited with origin `ONE_OFF`                                                          |

### Cancellations and assignment changes (SA43–SA48)

| #    | Assertion                                                                                                                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA43 | Cancelling a published duty with coverage cancels the requirement and releases the coverage, with notifications; history keeps everything                                                                                             |
| SA44 | **Assignment termination:** ending an assignment with future published duties returns `409 SCHEDULE_IMPACT` with counts; `CANCEL_FUTURE` cancels them in the same transaction; `OPEN_COVERAGE` opens requirements; past duties remain |
| SA45 | A substitute's assignment ending refuses or resolves their future coverage the same way                                                                                                                                               |
| SA46 | A program transfer with future duties is refused; after moving duties to a successor assignment it succeeds; frozen programs of past duties are unchanged                                                                             |
| SA47 | A position change with "move future duties" re-homes templates and duties atomically and re-validates coverage                                                                                                                        |
| SA48 | Program deactivation is refused while future duties exist                                                                                                                                                                             |

### Permissions (SA49–SA53)

| #    | Assertion                                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SA49 | Route protection: every new route declares its permission (pinned); deny by default; Payroll Staff has no schedule access (S25)                                                      |
| SA50 | Scope matrix for every role × scope × resource; hidden duties return `404`; age-protected Persons' duties need `read_minors`                                                         |
| SA51 | Own-schedule refusals: a scheduler cannot create, edit, publish, cover or approve an overlap for their own duties (audited)                                                          |
| SA52 | A supervisor change takes effect on the next request (new supervisor sees, old one does not); a grant revoked during a publish refuses the publish                                   |
| SA53 | Employees see only published own duties and coverage display names; no reasons, pay arrangement or other people's details; the pay arrangement needs `schedules.read_coverage_terms` |

### Concurrency (SA54–SA57)

| #    | Assertion                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| SA54 | Two managers covering the same interval at once: exactly one succeeds                                                                     |
| SA55 | Publish during an edit, and publish during an assignment end: each is serialized; there is no partial publication or orphaned duty        |
| SA56 | Overlap authorization revoked during a publish: either the revoke wins (publish blocked) or the publish wins (overlap listed as affected) |
| SA57 | Double materialize and double publish with different keys produce no duplicate rows                                                       |

### Phase 4 compatibility (SA58–SA60)

| #    | Assertion                                                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA58 | Expected segments are derived from published revisions only, are half-open, carry `(occurrenceId, revision)`, and do not change when a draft is edited                          |
| SA59 | **Scenario D:** each Salah duty is a separate segment with its own id and label; the Imam's office duty is a separate assignment's segment; nothing in Phase 3 records presence |
| SA60 | No Phase 3 table, endpoint or response contains attendance status, hours worked, rates or amounts (contract and schema scan)                                                    |

## 4. Concurrency test technique

The Phase 2 `holdTransaction` and `settlesWithin` helpers **[Existing]** hold a lock in one
transaction while a second request is shown to wait or fail.

## 5. Performance datasets

The S31 volumes are seeded by SQL in an ops test, as in the Phase 2 performance smoke:

- 400 Persons;
- 800 assignments across 20 programs;
- 1,500 templates;
- 150,000 occurrences (26 weeks), plus 850,000 historical;
- 10,000 requirements with 12,000 coverage assignments;
- 2,000 overlap authorizations.

The targets are in ARCHITECTURE §16. The report goes to `docs/perf/phase-3-<batch>.md`.

## 6. Per-batch exit criteria

- All 15 checks pass; the Phase 1 and Phase 2 suites are unchanged and green.
- The batch's scenarios from §3 pass; a mutation check of each new guard shows that its tests
  fail without it.
- An independent security review is complete, with findings fixed or decided.
- A local verification report is written; the PR is updated; merge approval is separate.

## 7. Phase 3 acceptance report

`docs/phase-3/PHASE-3-ACCEPTANCE.md` (Batch 3.8) maps SA1–SA60 to evidence (tests, browser
runs, performance report). It lists deferred items and open decisions. Phase 3 is accepted
only by the owner.

## 8. Revision 2 scenarios

### Revised

| #        | Revised assertion                                                                                                                                                                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA36 (r) | **Scenario C:** a requirement 08:30–11:00 on an 08:30–15:30 duty releases the holder for 08:30–11:00 at once (S42). Confirmed coverage of 08:30–10:00 leaves 10:00–11:00 as an `UNCOVERED` segment. The holder is expected only 11:00–15:30, whatever the state of the coverage                            |
| SA44 (r) | **Assignment termination:** the preview lists categories H1–H3, S1 and T with a token. Without a resolution: `409 SCHEDULE_IMPACT`, nothing written. With resolutions: one transaction applies them, publishes automatically (`IMPACT_RESOLUTION`), notifies, and audits counts. Past duties are untouched |
| SA45 (r) | **The substitute's assignment ends:** its future coverage must be released or reassigned. On release, the covered duty's requirement re-opens; the original holder stays released (S42) and the gap is `UNCOVERED`                                                                                         |

### New (SA61–SA80)

| #    | Assertion                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SA61 | **Co-teaching:** two teachers' occurrences in one `CO_DELIVERED` group; covering one changes neither the other occurrence nor the other's segments; the group shows "1 of 2 staffed, 1 covered"                                                                                                                                            |
| SA62 | A duty group cannot contain occurrences of two programs or two dates; groups confer no visibility (a reader sees only members they cover)                                                                                                                                                                                                  |
| SA63 | Two responsibilities in one assignment at the same time are one occurrence; attempting two is refused (I1)                                                                                                                                                                                                                                 |
| SA64 | **I2:** publishing only one of two swapped pending duties that would collide with the other's published interval is refused; publishing both in one publication succeeds (deferred constraint)                                                                                                                                             |
| SA65 | **I3–I5:** colliding requirements, colliding coverage within a requirement, and one substitute assignment booked twice (coverage versus coverage, coverage versus own duty) are all refused at commit, including via direct SQL                                                                                                            |
| SA66 | Shortening a duty so its coverage falls outside it returns `409 COVERAGE_OUTSIDE_DUTY`; via direct SQL the commit fails                                                                                                                                                                                                                    |
| SA67 | The same SA25 and SA64–SA66 suite passes unchanged under Option A (`btree_gist`) and Option B (triggers), if B is chosen                                                                                                                                                                                                                   |
| SA68 | **Safeguarding:** a `BLOCKING` requirement unmet (missing, unverified, expired on the duty's end date, or revoked) blocks coverage creation **and** publication of the holder's duty; no role can override                                                                                                                                 |
| SA69 | An `ADVISORY` requirement and a different position each require an acknowledgement; snapshots record the requirement id, enforcement, state, qualification and verification ids                                                                                                                                                            |
| SA70 | Creating an eligibility requirement without `enforcement` is refused (C6); existing rows read `BLOCKING` after the migration; the Phase 2 eligibility display is unchanged                                                                                                                                                                 |
| SA71 | **Ending a holder's assignment with fully covered future duties** and `ATTRIBUTE_TO_SUBSTITUTE`: successor occurrences on the substitute's assignment (`SUCCESSION`, linked); the originals have published cancellation revisions with reason `ASSIGNMENT_IMPACT`; coverage is `SUPERSEDED`; the substitute's segments are `ORIGINAL` role |
| SA72 | Partly covered duties: the covered parts become successors; the uncovered parts follow the chosen `CANCEL` or `REASSIGN` (eligibility and overlap checked)                                                                                                                                                                                 |
| SA73 | A stale impact token returns `409 SCHEDULE_IMPACT_CHANGED` and writes nothing; coverage assigned between preview and submit triggers it                                                                                                                                                                                                    |
| SA74 | Cancelling an assignment with started or published past duties returns `409 ASSIGNMENT_HAS_STARTED_DUTIES`                                                                                                                                                                                                                                 |
| SA75 | Transfer with `MOVE_WITH_ASSIGNMENT`: past duties stay in the old program; future duties are recreated in the new program; old coverage is superseded; templates are ended and copied as drafts                                                                                                                                            |
| SA76 | **Races:** an impact resolution waits for an in-flight publication and coverage (exclusive lock); two concurrent resolutions on assignments sharing a substitute serialize, the second seeing the first's successors                                                                                                                       |
| SA77 | **Undeliverable:** publishing to a Person without a linked account requires `UNDELIVERABLE_RECIPIENTS`; the notification is stored and appears once they gain a linked, usable account; a manager without `users.read` sees no account reason                                                                                              |
| SA78 | **Self-involvement:** a teacher-scheduler drafts their own duty (`self_prepared`), cannot publish it (`SELF_INVOLVED`), "publish all except mine" succeeds, the item appears in another publisher's queue, and that publisher publishes it                                                                                                 |
| SA79 | With no other eligible publisher, the configuration warning appears and the items stay pending; no endpoint lets the involved person publish them                                                                                                                                                                                          |
| SA80 | **Salah timetable:** a 93-day × 6-series upsert creates draft series duties; re-submitting the same payload changes nothing; changing one time creates one draft revision; a Jumu'ah-for-Dhuhr Friday, an Eid one-off and a guest-Imam coverage all behave as ordinary duties                                                              |

## 9. Revision 3 scenarios

### Revised again

| #         | Assertion                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA36 (r3) | **Scenario C:**<br>1. An `EXPLORING` request for 08:30–11:00 leaves the holder expected 08:30–15:30.<br>2. After the release and publication, the holder is expected 11:00–15:30.<br>3. With S confirmed for 08:30–10:00, there is an `UNCOVERED` 10:00–11:00 |
| SA67 (r3) | The concurrency suite R10.6 T1–T10 passes for the chosen option. The Option B-specific tests (T7) apply only if Option B is chosen. The invariant view is empty after each test                                                                               |
| SA70 (r3) | The migration sets every existing requirement to `UNCLASSIFIED` (none `ADVISORY` or `BLOCKING`). Create or update without an explicit `BLOCKING`/`ADVISORY` gives `400`                                                                                       |
| SA80 (r3) | The timetable upsert is keyed by slot. The same payload twice writes nothing. Changing a cell's Imam yields one slot, one cancelled and one successor occurrence, and never two live Dhuhr duties                                                             |

### New (SA81–SA96)

| #    | Assertion                                                                                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SA81 | **R10 T1:** 200 runs of concurrent conflicting inserts per invariant: exactly one commits each time                                                                                                                                  |
| SA82 | **R10 T3–T5:** a swap within one transaction commits; a swap split across transactions fails one side; a key change into a conflict fails                                                                                            |
| SA83 | **R10 T4:** opposite-order multi-key updates never violate an invariant; service paths show no deadlock (pre-locking)                                                                                                                |
| SA84 | **R10 T6:** cross-table races (coverage versus shortening, occurrence versus assignment end, substitute coverage versus own new duty) never leave a violation                                                                        |
| SA85 | **R10 T8–T9:** a randomized stress run and a restored backup both leave `schedule_invariant_violations` empty                                                                                                                        |
| SA86 | **Before activation:** unmet requirements are displayed with their classification; publications record `NOT_ACTIVE`; nothing is labelled advisory                                                                                    |
| SA87 | Activation is refused while any requirement is `UNCLASSIFIED`; refused when `expectedBlockedDuties` differs; refused for a non-Owner; succeeds once, is audited, and cannot be reversed through the API                              |
| SA88 | **After activation:** an unmet `UNCLASSIFIED` requirement (forced via SQL) refuses with `REQUIREMENT_UNCLASSIFIED` and an explanatory message; unmet `BLOCKING` refuses; unmet `ADVISORY` needs an acknowledgement; met never blocks |
| SA89 | Downgrading `BLOCKING` to `ADVISORY` needs `organization.manage_safeguarding`; first classification needs `organization.manage`; every change is audited old → new with a reason                                                     |
| SA90 | The classification report counts match a synthetic world; no names beyond the reader's coverage                                                                                                                                      |
| SA91 | An `EXPLORING` request never changes expected segments, notifications or employee views. `PROPOSED` candidates may overlap. A `CONFIRMED` coverage without `RELEASED` is refused                                                     |
| SA92 | A release is pending until published. Reinstating the holder after a published release is refused while confirmed coverage exists, and allowed after the release                                                                     |
| SA93 | **Two Jumu'ah congregations** on one date are two slots with independent holders, coverage, publication and segments; the same Imam may lead both at non-overlapping times; a timetable payload never merges them                    |
| SA94 | A **joint** Taraweeh slot with two Imams on declared sub-intervals: one occurrence per Imam; covering one leaves the other untouched; a `SINGLE` slot refuses a second holder (`SLOT_HOLDER_LIMIT`)                                  |
| SA95 | A slot with empty holders is flagged "unstaffed" and produces no expected work; cancelling a slot cancels its occurrences                                                                                                            |
| SA96 | I8/I9: a duplicate live slot key, or a second live occurrence for the same assignment in a slot, is refused, including via direct SQL                                                                                                |
