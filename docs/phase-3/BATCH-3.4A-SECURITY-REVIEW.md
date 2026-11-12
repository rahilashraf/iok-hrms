# Batch 3.4A — Independent Security Review (eligibility enforcement for scheduling)

**Reviewer:** an independent, read-only review agent. It made no edits, ran no state-changing commands and ran no tests.

**Date:** 2026-11-11.

**Scope:** `git diff 534c2c8 -- apps packages scripts` at `b4b3d86`. That covers:

- the migration `20261122120000_eligibility_enforcement`;
- `eligibility.ts`;
- the eligibility enforcement service and controller;
- the eligibility gates in publication, workforce impact and one-off creation;
- the Phase 2 requirement API change.

**Remediation:** fixes were made in `4c41aea`, each with a regression test. They were then mutation-tested with mutants E18–E23, and all six were killed.

**Result:** one High, four Medium and five Low findings.

- Fixed: the High, three of the Medium findings and two of the Low findings.
- Mitigated: one Medium (M4); the residual is recorded.
- Documented as residuals: three Low findings.

## Findings and remediation

| ID  | Severity | Finding                                                                                                                                                                                                                                                                                                                                     | Remediation (`4c41aea`)                                                                                                                                                                                                                                                                                                                                                                                                                                          | Regression evidence                                                                                                                                                                                           |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1  | High     | **S43 bypass by ending a requirement.** A delegated `organization.manage` holder could end a `BLOCKING` requirement, with any end date (including the past), and re-create it as `ADVISORY` for later dates. The clash check refuses only overlapping periods, so this side-stepped the Owner-only downgrade rule enforced by `…/classify`. | Ending a requirement that is `BLOCKING` or `UNCLASSIFIED` needs `organization.manage_safeguarding`. That is the Owner-only, non-delegable permission, re-read inside the transaction against non-SELF grants. Refusals are `403` and audited with `where: 'eligibility:end_blocking'`. Ending an `ADVISORY` requirement is unchanged. Recorded as **P34A-15**. **S43 does not mention ending a requirement, so this is flagged to the owner as a decision gap.** | "H1: ending a BLOCKING requirement needs the Owner": an Admin gets `403` and the requirement stays open; the Owner succeeds; ending an Advisory requirement still works for the Admin. Mutant **E18** killed. |
| M1  | Medium   | **Advisory acknowledgement had no reason.** R3.2 requires a reason, recorded in the snapshot. Acknowledgements were codes only, and one-off acknowledgements were neither recorded nor audited.                                                                                                                                             | Publish, `POST /schedules/occurrences` and `/bulk` take `eligibilityAcknowledgementReason`. It is **required** (`400`) when an eligibility warning (`ELIGIBILITY_ADVISORY_UNMET` or `QUALIFICATION_EXPIRING`) is acknowledged. It is redacted, stored in each snapshot (`acknowledgementReason`) and in the publication audit `reason`. One-off acknowledgements are audited as `schedule.eligibility.acknowledged`, per duty, with the codes and the reason.    | Advisory and expiring warning tests: `400` without a reason; snapshot and audit carry it. Mutants **E19** (publish) and **E20** (one-off) killed.                                                             |
| M2  | Medium   | **`classify` did not re-check `organization.manage` under the lock.** It passed no permissions to `mutations.run`, so a grant revoked while a request was in flight still succeeded.                                                                                                                                                        | `mutations.run(auth, ['organization.manage'], …, {lock: 'exclusive'})`, as the Phase 2 pattern.                                                                                                                                                                                                                                                                                                                                                                  | The same `mutations.run` permission re-check is already tested for the Phase 2 configuration routes. The classification-authority test still passes. No dedicated in-flight revocation race was added.        |
| M3  | Medium   | **Small counts can identify a person.** The preflight report is readable with `organization.read`. A requirement scoped to a program or position with one holder, `unmetToday = 1`, told a reader without `documents.read` that a named person lacks a safeguarding qualification.                                                          | **Deviation from R11.3, owner confirmation requested:** per-requirement counts are returned only to callers with **organization-wide `documents.read`**. Everyone else gets the rows with `null` counts and `countsWithheld: true`.                                                                                                                                                                                                                              | Report test as a program reader: counts are `null` and `countsWithheld` is true. Mutant **E21** killed.                                                                                                       |
| M4  | Medium   | **Cost:** the report and the state counts are recomputed on every request; the state endpoint may back a polled banner.                                                                                                                                                                                                                     | **Mitigated.** `pendingCounts` (the two full scans) is computed only for `organization.manage_safeguarding` holders, i.e. the Owner who must echo them to activate, and only before activation. The report counts are computed only for organization-wide `documents.read` (M3). S31 measurements are in [`../perf/phase-3-3.4a.md`](../perf/phase-3-3.4a.md). **Residual:** no caching.                                                                         | State tests: an organization reader without the permission gets `pendingCounts: null`. Mutant **E22** killed.                                                                                                 |
| L1  | Low      | **DISCARD republishes without the gate.** After activation, discarding a pending change republishes the restored, already-live values with an `ACTIVE` snapshot, even when requirements are unmet, and raises no problem.                                                                                                                   | **Documented, not changed.** A discard restores values that were already live, so it widens nothing, and refusing a discard would keep a pending change the publisher wants removed. The snapshot records the unmet state truthfully. Added to the residuals and to P34A-3.                                                                                                                                                                                      | —                                                                                                                                                                                                             |
| L2  | Low      | **Fail-open without the settings row.** `enforcementActive` returned `false` with no row, and `activate` could update zero rows yet audit "activated".                                                                                                                                                                                      | `enforcementActive` **fails closed**: anything other than exactly one row throws. `activate` requires the update to affect exactly one row.                                                                                                                                                                                                                                                                                                                      | No direct test of a missing row: it cannot arise without disabling the triggers. The migration test shows that delete and truncate of the row are refused, and that the activation is one-way and complete.   |
| L3  | Low      | **Overnight applicability.** A requirement applies by the duty's **start** (attribution) date, so a requirement starting on an overnight duty's end date does not apply to it. Validity is still checked on the end date (P34A-4).                                                                                                          | **Documented.** This is consistent with Phase 2's attribution date and with the duty's frozen program and position. Recorded as a residual for owner review.                                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                             |
| L4  | Low      | **`issued_on` is ignored.** A verified qualification with a future issue date counts as met.                                                                                                                                                                                                                                                | **Documented.** This is inherited from Phase 2's derived eligibility, which 3.4A reuses unchanged (R3.3). It is recorded as a Phase 2 follow-up.                                                                                                                                                                                                                                                                                                                 | —                                                                                                                                                                                                             |
| L5  | Low      | **SELF access to the state endpoint.** `schedules.read` at SELF scope let every employee read `unclassified` and `activatedAt`.                                                                                                                                                                                                             | The caller needs **non-SELF** `organization.read` or `schedules.read`; otherwise `403`. Recorded as an amendment to P34A-10.                                                                                                                                                                                                                                                                                                                                     | State test: a SELF-only employee gets `403`. Mutant **E23** killed.                                                                                                                                           |

## H1: can the fix be bypassed? (owner's question, 2026-11-11)

I analysed every route that could weaken a `BLOCKING` requirement. Each one is pinned by the test "security review H1 (bypass attempts)" (`dd9c58e`).

| Route                                            | Why it cannot weaken a `BLOCKING` requirement                                                                                                                                                                                       | Evidence                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **End it** (any date: past, today, future)       | `endRequirement` reads the row **after** taking the row lock and re-checks `organization.manage_safeguarding` inside the transaction. The check uses non-SELF grants re-read there. It is the Owner-only, non-delegable permission. | Admin gets `403` on past, current and future end dates, audited as `eligibility:end_blocking`. The row is unchanged (enforcement, end date and version).                                                                                                                                                                                     |
| **Downgrade by classification**                  | `classify` takes the **exclusive** access lock and re-checks both `organization.manage` (M2) and, for BLOCKING → ADVISORY, `manage_safeguarding`.                                                                                   | Admin gets `403`.                                                                                                                                                                                                                                                                                                                            |
| **Recreate as ADVISORY**                         | Creating a requirement refuses any requirement with the same type, program, position and engagement kind whose period overlaps (`FOR UPDATE`). The Admin cannot end the BLOCKING one to make room.                                  | `409 CONFLICT` for a copy starting today and one starting in 60 days.                                                                                                                                                                                                                                                                        |
| **Add an ADVISORY requirement of another scope** | Requirements are **additive**. The engine evaluates every applicable requirement, and a `BLOCKING` failure is a problem with no acknowledgement path.                                                                               | After adding one, one-off creation is still `422 NOT_ELIGIBLE` and publication still reports `SAFEGUARDING_REQUIREMENT_UNMET`.                                                                                                                                                                                                               |
| **Edit or delete it**                            | There is no `PATCH` or `DELETE` route for requirements (P34A-1).                                                                                                                                                                    | `404`/`405`.                                                                                                                                                                                                                                                                                                                                 |
| **Concurrent end and classification**            | `end` holds the shared access lock plus the row lock; `classify` holds the exclusive access lock. They serialize, and each re-reads the row and version under its lock.                                                             | An Admin end races an Owner ADVISORY → BLOCKING upgrade over 12 laps, and both orderings were observed (end first 11, classification first 1 in one run). The end succeeds only on the `ADVISORY` version, and the stale classification then gets `409`. Otherwise the end is refused. A `BLOCKING` requirement is never ended by the Admin. |
| **Give oneself the permission**                  | `manage_safeguarding` is non-delegable: the database trigger refuses it on any role but OWNER, and Admins cannot grant Owner.                                                                                                       | `access-catalogue.int-spec.ts` and `access-administration.int-spec.ts` (Phase 1); database mutant D5 cannot even be deployed.                                                                                                                                                                                                                |
| **Deactivate the qualification type**            | Requirements of an inactive type are still evaluated (P34A-14).                                                                                                                                                                     | Engine SQL: no status filter on the type.                                                                                                                                                                                                                                                                                                    |
| **Direct SQL**                                   | Out of scope for the API: only a database operator can do it. The database refuses `UNCLASSIFIED` and keeps activation one-way, but does not refuse a BLOCKING → ADVISORY update (Info note).                                       | —                                                                                                                                                                                                                                                                                                                                            |

**Conclusion:** I found no API path, including under concurrency, by which a delegated administrator can weaken a `BLOCKING` requirement.

**Remaining gaps, both owner decisions rather than defects:**

- **The S43 gap:** S43 does not say who may _end_ a requirement. 3.4A treats ending one as a downgrade (P34A-15).
- **First classification:** classifying an `UNCLASSIFIED` requirement as `ADVISORY` needs only `organization.manage`, as S43 allows for a first classification. That matters only before activation, or for ended unclassified requirements.

## Acceptance round (2026-11-12)

### M2: transactional permission recheck, now with a deterministic revocation race test

The M2 fix (`organization.manage` re-read under the lock) had no dedicated concurrency test. This round adds six tests to `eligibility-enforcement.int-spec.ts` under "transactional permission rechecks".

**The barrier, with no timing dependence:**

1. The test holds the access-control advisory lock exclusively in its own transaction, as a real grant revocation does.
2. It fires the HTTP request.
3. It waits until `pg_locks` shows a backend **waiting on that exact lock key** in the scratch database. The route guard runs before any lock, so this proves the request was authorized by the guard and is parked **before** the transactional recheck.
4. Inside the lock-holding transaction, the test revokes the grant (`revoked_at`, `REVOKED`) and commits, which releases the lock.
5. **Self-verification, added after the re-review** (`6466ac8`). Every test asserts:
   - there is no waiter before the request is sent;
   - exactly one backend is then waiting (`wait_event_type = Lock`) on the access-control lock statement, which `AccessMutations.run` issues before the recheck;
   - the request is still pending both before and after the revocation commits.

   A mis-parked barrier would therefore fail the test instead of passing vacuously.

| Test                                                    | Revoked                                              | Expected refusal                                                                                                                                     | Assertions                                                                                                                                                                                                                |
| ------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control                                                 | nothing                                              | none: `200`                                                                                                                                          | Proves the barrier parks and releases a request that then succeeds                                                                                                                                                        |
| Classification ADVISORY → BLOCKING by a delegated Admin | the ADMIN grant (`organization.manage`)              | `403` from `AccessMutations.run`                                                                                                                     | Requirement unchanged (enforcement, version, end date, `updated_at`). No `…classified` event. Exactly one `access.denied` (`DENIED`, `required: [organization.manage]`, `where: transaction`), audited after the rollback |
| Downgrade BLOCKING → ADVISORY by an Admin+Owner         | only the OWNER grant; `organization.manage` survives | `403` from the **downgrade-specific** recheck                                                                                                        | Unchanged; no `…classified`; one `access.denied` with `where: eligibility:downgrade` and the requirement as subject. The Owner can still downgrade afterwards                                                             |
| Ending a BLOCKING requirement by an Admin+Owner         | only the OWNER grant                                 | `403` from the **end-specific** recheck (P34A-15)                                                                                                    | Unchanged; no `…ended`; one `access.denied` with `where: eligibility:end_blocking`                                                                                                                                        |
| Activation by an Owner (re-review)                      | the OWNER grant                                      | `403` from the activation recheck. The control, an unrevoked Owner, gets `409` already active, because that check comes after the permission recheck | `scheduling_settings` unchanged; one `access.denied` with `where: eligibility:activate`                                                                                                                                   |
| Requirement creation by a delegated Admin (re-review)   | the ADMIN grant                                      | `403` from `AccessMutations.run`                                                                                                                     | No requirement row; one `access.denied` with `where: transaction`                                                                                                                                                         |

**Mutation proof** (each mutant applied to a temporary copy and never committed):

| Mutant | Change                                                                          | Result                                                        |
| ------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| E25    | `classify` passes `[]` to `mutations.run` (the original M2 defect)              | Killed, only by the classification race test (21 others pass) |
| E26    | The downgrade check uses grants loaded **before** the transaction               | Killed, only by the downgrade race test                       |
| E27    | `AccessMutations.run` skips its permission loop                                 | Killed, only by the classification race test                  |
| E28    | `endRequirement`'s Owner check uses grants loaded before the transaction        | Killed, only by the end race test                             |
| E29    | `activate`'s Owner check uses grants loaded before the transaction              | Killed, only by the activation race test                      |
| E30    | The requirement write path passes `[]` (no transactional `organization.manage`) | Killed, only by the creation race test                        |

These mutants are invisible to the rest of the suite, which shows the new tests exercise the actual transactional authorization boundary rather than a denial before the transaction.

- E25–E28 were first run against the original four tests, then all of E25–E30 against the hardened six.
- E27 is killed by both tests that rely on the generic recheck.
- The final file passed **24/24 on three consecutive runs** (plus a fourth after a lint-only change).
- The H1 bypass tests are unchanged.

### L4: future-dated qualifications (assessment; **unresolved pre-production requirement PP-L4**)

**Exact behaviour.** A qualification's standing is derived by `bestQualification` (moved unchanged to `documents/qualification-standing.ts`), which uses only the following:

- **`EXPIRED`:** `expires_on < date`;
- **`UNVERIFIED`:** the latest decision on the current version is not `VERIFIED`;
- **`EXPIRING_SOON`:** expiry within 30 days;
- **`MET`:** otherwise.

`issued_on` is never compared with the evaluation date. Creation and correction validate only `expires_on >= issued_on` (a CHECK constraint and the contract); a future `issued_on` is accepted. If the type has a default validity, `expires_on` is derived from `issued_on`, which pushes the expiry into the future as well.

**Affected paths:** every eligibility consumer.

| Path                                                        | Where                                                                                | Effect of a future `issued_on`                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Phase 2 derived eligibility (`GET /people/:id/eligibility`) | `qualifications.service.ts` → `bestQualification(…, today)`                          | Shown as met before the qualification is effective                                                          |
| 3.4A engine                                                 | `scheduling/eligibility.ts` `evaluateDuties` → `bestQualification(…, duty end date)` | Treated as `MET` for duties before the issue date                                                           |
| Publication preview and publish gate (S35)                  | `publication.service.ts`                                                             | **No `SAFEGUARDING_REQUIREMENT_UNMET` problem; the duty is published**                                      |
| One-off creation, single and bulk (Scenario F)              | `scheduling.service.ts` `assertOneOffEligible`                                       | **The duty is created**                                                                                     |
| Workforce impact (`REASSIGN`, successors)                   | `workforce-impact.service.ts`                                                        | Not refused or held                                                                                         |
| Snapshots                                                   | `publication-writer.ts`                                                              | Record `state: MET`. The record is accurate about what was evaluated, but wrong as a safeguarding statement |
| Preflight report, activation and pending counts             | `MET_SQL` in `eligibility-enforcement.service.ts`                                    | Counted as met, so the counts understate the blocked duties                                                 |

**Demonstrated** with an uncommitted probe, after activation, on a `BLOCKING` requirement:

1. A qualification with `issuedOn` 120 days ahead was created (`201`) and verified (`201`).
2. A one-off duty before that date was created (`201`).
3. An earlier duty was published (`201`), and its snapshot recorded `state: "MET"` with the verification id.

**Impact on mandatory safeguarding.** A person whose mandatory (`BLOCKING`) qualification is not yet effective can be scheduled and published with no warning. This defeats the purpose of S35 for that person and period.

**Exploitability:**

- **For future duties, not reachable by a scheduler alone.** It needs a `documents.manage` holder to record the future date, and a **different** `documents.verify` holder to verify it, since the creator cannot decide (Phase 2 separation of duties).
- **Corrected by the re-review:** both permissions are delegable at PROGRAM scope, so two program-scoped holders suffice; neither needs organization-wide authority.
- **Realistic cause:** a data-entry error, such as a wrong year or a certificate issued for a future start, that a verifier misses.
- **Backfilled duties (re-review, undocumented before):** a one-off created with `backfill: true` for a past date that precedes a **correctly entered** past or present `issued_on` evaluates as `MET`.
  - Example: someone qualifies today, and a duty they worked last month without the qualification is backfilled.
  - This needs **no data-entry error and no second privileged person**.
  - Its snapshot then falsely asserts the requirement was met. The impact is the accuracy of the historical safeguarding record, not future scheduling.

**Severity: Medium** (safeguarding correctness, no authorization bypass).

**Not an additional bypass:** editing `issued_on` after verification creates a new version, which is unverified until decided again, so a verified record cannot be silently back- or forward-dated.

**Pre-production resolution requirement (PP-L4).** It must be fixed before eligibility enforcement is activated in production with real data. It is recorded in `OPEN-DECISIONS.md` §13.

**Recommended correction** (for owner approval; Phase 2 semantics were not changed in this round):

1. **Standing:** add an effectivity rule to `bestQualification`. A qualification with `issued_on > date` is **`NOT_YET_EFFECTIVE`**, ranked as unmet (between `UNVERIFIED` and `EXPIRED`). It is never `MET` and never `EXPIRING_SOON`. A `null` `issued_on` keeps today's behaviour.
2. **Which date:** for duties, a qualification must be effective **on the duty's start (local) date** and still valid on its end date. That keeps P34A-4 and closes the overnight case. The Phase 2 display uses today.
   - `bestQualification` therefore needs two dates: effective-on and valid-on.
   - **This includes backfilled duties.**
3. **SQL parity:** add `AND (q.issued_on IS NULL OR q.issued_on <= <date>)` to `MET_SQL`, so the report and the activation counts match the engine.
   The `unmet_today` derived table in `report` exposes only `person_id` and `end_date`, so a start-date column must be added there. The future-duty tables already expose `local_date`.
4. **Disclosure:** findings keep `UNMET` (P34A-2); `NOT_YET_EFFECTIVE` appears only in snapshots and in the `documents.read` Phase 2 display.
5. **Optional input guard:** a warning (not a refusal) when `issued_on` is in the future at creation or verification. Future issue dates can be legitimate.

**Regression tests needed:**

- **Unit:** `issued_on` after, on and before the evaluation date; `null`; combined with expiry; ranking against `EXPIRED` and `UNVERIFIED`.
- **Integration, after activation:**
  - a one-off duty is refused (`NOT_ELIGIBLE`);
  - publication is blocked (`SAFEGUARDING_REQUIREMENT_UNMET`);
  - `REASSIGN` is refused and successors are held;
  - the snapshot records `NOT_YET_EFFECTIVE`;
  - a duty on or after the issue date passes.
- **Overnight:** a qualification issued on the duty's end date is refused.
- **Backfill:** a backfilled duty dated before the issue date is refused (`NOT_ELIGIBLE`).
- **Report and counts:** parity with the engine.
- **Phase 2 display:** the new state.
- **Mutants:** removing the rule, and comparing against the end date instead of the start date.

**Compatibility and historical data:**

- **No migration:** the change is computed.
- **Published snapshots stay as they are** (append-only, S28). Duties already published under `MET` are not rewritten.
- **Remediation query:** before activation, list future published or working duties whose holder's only qualifying record is future-dated, using the same shape as the activation counts.
- **API contract:** the Phase 2 eligibility state gains an enum value, an **additive change**, and Phase 2 screens need a label for it. This is a frontend touch to be approved separately (P34A-13 forbids expanding the frontend here).
- **Phase 2 display:** some people currently shown as "met" will be shown as "not yet effective".

### Independent security re-review (2026-11-12)

**Reviewer:** an independent, read-only review agent. It made no edits and ran no tests.

**Scope:**

- HEAD `b382b36` compared with `534c2c8`;
- the M2 race tests (as first committed);
- the transactional rechecks, revocation races, Owner-only downgrade and ending, non-delegation, H1 and L4.

**Verdict: no Critical or High findings.** It found the following correctly implemented:

- the transactional rechecks;
- revocation serialization;
- the Owner-only downgrade and ending;
- the non-delegation of `manage_safeguarding`;
- the H1 defences.

The race tests are genuine.

| Area                                 | Verdict                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Transactional permission rechecks | **Pass.** `classify`, `activate`, requirement create and end all authorize against grants re-read inside the transaction after the lock. No mutation path uses authority read before the transaction; `report` and `state` are read-only.                                                                                                                                                         |
| 2. Revocation races                  | **Pass.** Grant revocation and role or user changes take the exclusive lock, which conflicts with both the shared and the exclusive mutations. Isolation is READ COMMITTED with a fresh snapshot per statement, so the re-read sees a committed revocation.                                                                                                                                       |
| 3. Owner-only downgrade and ending   | **Pass, with Low R-1 below.** End and recreate, scope changes, editing and deleting, idempotency replay and concurrency are all covered.                                                                                                                                                                                                                                                          |
| 4. Non-delegable permission          | **Pass.** The permission is ORGANIZATION scope only (`loadGrants` drops it at other scopes); the delegable trigger blocks any role but OWNER; only an Owner can grant OWNER; the migration seeds OWNER only.                                                                                                                                                                                      |
| 5. H1                                | **Pass.** `published_live` is written only by `publication-writer.ts`, behind the gate.                                                                                                                                                                                                                                                                                                           |
| 6. L4                                | **Assessment mostly confirmed:** the affected paths, the severity (Medium, a pre-production blocker) and the fix. **Corrections**, now incorporated above: backfilled duties are affected without any error; holders at PROGRAM scope suffice; the two-date `bestQualification`; the `unmet_today` column.                                                                                        |
| 7. Race tests                        | **Genuine.** The key decomposition is correct, files run serially, and the test that relies on the generic recheck asserts `where: transaction`. **Low test gaps:** the downgrade and end tests could not detect a mis-parked barrier, and activation and creation had no race test. **All addressed** in `6466ac8` (self-verifying barrier; activation and creation tests; mutants E29 and E30). |

**Findings and disposition:**

| ID  | Severity | Finding                                                                                                                                                                                                                                                                 | Disposition                                                                                                       |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| R-1 | Low      | **UNCLASSIFIED → ADVISORY → end.** `classify` allowed UNCLASSIFIED → ADVISORY with `organization.manage` (a delegable first classification). An Admin could then end the now-ADVISORY requirement, side-stepping the UNCLASSIFIED half of P34A-15 in two audited steps. | **✅ Resolved** (Owner decision 2026-11-12: correct before merge; fixed in `eff499b`; see the R-1 section below). |
| R-2 | Low      | **L4 also affects backfilled duties** with correct data.                                                                                                                                                                                                                | Folded into **PP-L4** (assessment and tests above).                                                               |
| R-3 | Low      | The race tests did not self-verify; activation and creation were not raced.                                                                                                                                                                                             | **Fixed** (`6466ac8`, `0ee6088`): six race tests, mutants E25–E30 killed.                                         |
| R-4 | Info     | A grant whose `valid_until` passes between the in-transaction re-read and the commit still commits. Time is not serialized by the lock; the window is milliseconds. A user's own sign-out is likewise not serialized.                                                   | Accepted; inherent.                                                                                               |
| R-5 | Info     | Two simultaneous, overlapping requirement creations under the shared lock can both succeed (the clash check's `FOR UPDATE` cannot lock rows that do not exist yet).                                                                                                     | Harmless: requirements only add to each other.                                                                    |
| R-6 | Info     | Publication and `endRequirement` both hold the shared lock and can interleave, so a publication sees either version of a concurrent Owner end.                                                                                                                          | Benign. This is already P34A-8.                                                                                   |

### R-1 correction (Owner decision 2026-11-12, `eff499b`)

**Change** (`eligibility-enforcement.service.ts`, `classify`): a move to `ADVISORY` from either `BLOCKING` **or `UNCLASSIFIED`** requires the Owner-only, non-delegable `organization.manage_safeguarding`.

- It is checked against the grants re-read inside the transaction, under the exclusive access-control lock.
- A refusal is `403`, audited after the rollback as `access.denied` with `where: eligibility:downgrade` (from BLOCKING) or `eligibility:unclassified_advisory` (from UNCLASSIFIED).
- `UNCLASSIFIED` → `BLOCKING` keeps the approved delegable policy (`organization.manage`).
- Ending a `BLOCKING` or `UNCLASSIFIED` requirement stays Owner-only (P34A-15).

**Tests** (`eligibility-enforcement.int-spec.ts`):

- **"R-1":** on a real `UNCLASSIFIED` row, a delegated Admin's UNCLASSIFIED → ADVISORY is refused (exact audit fields; the row unchanged; no `classified` or `ended` event), and so is its subsequent end. Also asserted:
  - the Admin's UNCLASSIFIED → BLOCKING still succeeds;
  - BLOCKING → ADVISORY and ending stay refused for the Admin;
  - the Owner may classify as ADVISORY, after which the requirement is ordinary.
- **"R-1 race":** an Admin+Owner actor loses only the Owner grant after the route guard; the self-verifying barrier is used. Because ADMIN keeps `organization.manage`, only the R-1 recheck can refuse it (`eligibility:unclassified_advisory`).

**Results:**

- The suite passed **26/26 on three consecutive runs**.
- **Mutation:**
  - **E31** (R-1 reverted to BLOCKING only) is killed by both R-1 tests;
  - **E32** (the Owner-only check uses pre-transaction grants) is killed by the downgrade race and the R-1 race;
  - **E25–E30** re-run and all still killed.
- The H1 bypass and M2 race tests are unchanged and pass.

**Independent re-review of `eff499b`** (read-only): **R-1 is fully closed. No Critical, High or Medium findings.** It confirmed:

- **No other route reaches an endable state:**
  - creation cannot produce `UNCLASSIFIED` (schema and trigger);
  - an `ADVISORY` copy over a live requirement is refused by the clash check;
  - no row can return to `UNCLASSIFIED`;
  - a classify replay meets the version check;
  - classify and end serialize (exclusive and shared locks, row `FOR UPDATE`, version).
- **The approved delegable path is unchanged:** UNCLASSIFIED → BLOCKING still needs only `organization.manage`.
- **The audit is correct.**
- **The new tests cannot pass vacuously.**

**Its findings:**

- **Low (documentation):** the permission description seeded by the applied migration still reads "Downgrade a blocking eligibility requirement and activate…" and does not mention UNCLASSIFIED → ADVISORY. It is cosmetic. **Not changed:** the applied migration must not be edited; a later migration may refresh the description.
- **Info:** the R-1 test asserts the audit only for the first refusal. The second refusal comes from the H1 check, whose audit is asserted in the H1 test.

### Test-infrastructure change "Option A" (Owner decision 2026-11-12): independent review

**The change** (`cc7dd1d`, `0d61ef5`, `a0d6397`): the concurrency races run with `deadlock_timeout = 100ms` on disposable `*_test` databases only. It uses a session setting (CI and docker compose run as their containers' superusers); otherwise a container-level `ALTER SYSTEM` on a dedicated test server. Details are in `BATCH-3.4A-LOCAL-VERIFICATION.md` and `docs/LOCAL-SETUP.md`.

**Independent read-only review: approved. No Critical, High or Medium findings.**

- **No leakage to production or staging.** Only test code and one setup document changed. The helper runs `assertSafeTestDatabase` on the exact URL it connects to. `src/`, the migrations, the CI workflow and docker compose are unchanged.
- **No change to application-level deadlock handling.**
- **No reduction in coverage.** Timeouts, lap counts, barriers, accepted codes, the committed-exactly-once checks and the invariant checks are unchanged. The new test proves the effective value and that a genuine deadlock is still detected.
- **No privileges granted.** A non-superuser fails loudly. The fallback is configuration of the test server by its own superuser.
- **No effect on integrity safeguards.**
- **Local and CI are consistent:** session `SET` in both CI and compose. Nowhere do the races run silently at 1 s.

**Low findings, all corrected in `a0d6397`:**

- a comment pointed to the wrong document;
- the documentation now states that the compose server, which also hosts `iok_hrms_dev`, does not qualify for the container-level fallback;
- the configuration test now ends both transactions in a `finally` block.

**Info:** `schedules-timetable-concurrency.int-spec.ts` still uses plain connections at the 1 s default. Its tests have 300 s budgets, so this is not a defect, but it is a possible follow-up for consistency.

**A separate correction to the 3.4A M2 race barrier** (`c4eecd9`, test code): the barrier now waits until the request is fully parked (`wait_event_type = 'Lock'` as well as the ungranted lock) before its self-verification. Mutants **E25–E32** were re-run and are all still killed, so the R-1, H1 and M2 protections are unchanged.

## Info notes (no change)

- **Ended unclassified requirements:** they are not counted as unclassified, but after activation they still block past or backfilled duties. Classifying them needs only `organization.manage`, as a first classification (S43).
- **No re-evaluation after publication:** already-live duties are not re-evaluated when a qualification lapses after publication. This is by design: S35 applies at publication.
- **Move-future duties:** ineligible successors become drafts instead of being refused, unlike `REASSIGN`. This is consistent with P34A-7, and publication still gates them.
- **The database does not guard a downgrade:** BLOCKING → ADVISORY is guarded by the API only. The database refuses `UNCLASSIFIED` as a target and keeps activation one-way.

## Verified by the reviewer (no issue found)

- **One write path:** every live publication goes through `writePublication`. Its four callers are manual, two `IMPACT_RESOLUTION` and `DISCARD`.
- **What manual publish evaluates:**
  - every non-cancelled `OCCURRENCE` member, slot holder duties included, at the working values, under the Person `FOR UPDATE` locks;
  - blocking problems cannot be acknowledged.
- **Impact resolution:** successors with problems or warnings are held as drafts. The `REASSIGN` refusal maps each successor to the row created for it.
- **The engine:**
  - `BLOCKING` and `UNCLASSIFIED` both block;
  - MET requires the latest verification decision on the current qualification version to be `VERIFIED`;
  - archived qualifications are excluded.
- **Concurrency:**
  - classification and activation take the exclusive lock;
  - qualification changes lock the Person, which serializes them with publication.
- **Activation:** it re-checks the Owner-only permission inside the transaction, refuses while requirements are unclassified, and requires the echoed counts. The trigger makes the activation one-way.
- **Disclosure:** snapshots are append-only and never returned by the history or item endpoints. Error responses carry no qualification or verification ids. All SQL is parameterized.

## Re-run after remediation

- **Eligibility suite:** 16/16 at the time (17/17 after the bulk one-off test was added), including the new H1, M1, M3, M4 and L5 cases.
- **Mutants:** E18–E23 all killed (see [`BATCH-3.4A-LOCAL-VERIFICATION.md`](BATCH-3.4A-LOCAL-VERIFICATION.md)).
- **Full verification:** the 15 checks on the final product-code commit.
