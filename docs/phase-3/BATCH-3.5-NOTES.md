# Phase 3, Batch 3.5 — Notifications and Expected Work (Backend)

**Status:** the design reconciliation below was written **before coding**. Choices that the approved documents do not settle are listed as P35-n for owner confirmation.

**Authorization and baseline:**

- authorized by the owner on 2026-11-15;
- baseline `main` at `8adb7592a881ba7a27906f9d8ce92c908ff98dc9` (Batch 3.4B, PR #32, merged);
- branch `feature/phase-3-batch-3.5-notifications`.

**In scope:**

- `GET /me/schedule`;
- `GET /me/notifications`, `POST /me/notifications/:id/read`, `POST /me/notifications/read-all`;
- `GET /schedules/expected-segments` and the internal `ExpectedWorkSegment` service (Phase 4 contract, ARCHITECTURE §14.1);
- transactional in-app notifications with the `NotificationChannel` seam (one implementation, `IN_APP`);
- undeliverable-recipient detection and the `UNDELIVERABLE_RECIPIENTS` acknowledgement (R5).

**Not in scope:** email, SMS, push, any external worker or outbox, attendance, kiosks, payroll, QuickBooks, the frontend (3.6/3.7), Batch 3.6 and later, and activating safeguarding enforcement in production.

## 1. Sources and precedence

| Topic                  | Governing text                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| Notifications          | S21 (revised), S38, R5.1–R5.3, ARCHITECTURE §13, DATA-MODEL §2.9 and §5.6, API-CONTRACTS §6 and §9.5 |
| Retention              | S26                                                                                                  |
| Employee coverage view | S20, PERMISSIONS-AND-SCOPES §4                                                                       |
| Expected work          | ARCHITECTURE §14.1, R12.3 (S42 revised), API-CONTRACTS §7                                            |
| Acceptance             | TEST-AND-ACCEPTANCE-PLAN SA43, SA53, SA58, SA59, SA77, SA91, SA36 (r3)                               |

**Conflicts found and how they are resolved (no new rule invented):**

- **Notification addressing.** ARCHITECTURE §12's table still says notifications are "addressed to the user linked when they are created". S38 (Revision 2) explicitly supersedes it: notifications are addressed to the **Person**, and read by the account linked **at read time**. **S38 is followed.**
- **Recipient accounts.** ARCHITECTURE §13 says "Only linked, active accounts receive them. Persons without accounts get none". R5.2 (Revision 2) supersedes it: the row is **still written**, marked `UNDELIVERABLE_AT_CREATION`, and becomes visible once the Person gains a usable account. **R5.2 is followed.**
- **Duty groups.** `dutyGroupId` is part of the `ExpectedWorkSegment` contract, but duty groups (S33) were never implemented (3.1B notes: "no duty groups exist yet"). **The field is always `null` in 3.5.** Duty groups are not created here.
- **`acknowledgeWarnings` on impact resolutions.** API-CONTRACTS §8 shows `"acknowledgeWarnings": ["UNDELIVERABLE_RECIPIENTS"]` inside `scheduleResolution`, and the 3.2 notes say it is "not accepted until 3.4/3.5 (`400`)". It is accepted from 3.5 (P35-11).

## 2. Notifications (S21, S38, R5)

### 2.1 Where they are created

**Notifications are derived from the items a publication actually writes**, inside `writePublication`, in the publication's own transaction (P35-1):

- every publication kind passes through that one function: manual publish, workforce-impact resolution, move-future-duties, and discard;
- a rollback rolls the notifications back with everything else;
- nothing is written for a draft, an `EXPLORING` request, `PROPOSED`/`DRAFT` coverage, or a refused publication;
- an idempotent replay returns the stored response without writing again, so it cannot duplicate notifications;
- the unique key `(publication_id, recipient_person_id, subject_type, subject_id)` makes a duplicate impossible even by direct SQL.

### 2.2 Recipients and kinds (P35-2, P35-3)

| Published item (the writer's own change rule)                                                                     | Recipient                             | Kind                | Subject      |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------- | ------------ |
| Duty `ADDED`                                                                                                      | The duty's Person                     | `DUTY_PUBLISHED`    | The duty     |
| Duty `CHANGED`                                                                                                    | The duty's Person                     | `DUTY_CHANGED`      | The duty     |
| Duty `CANCELLED`                                                                                                  | The duty's Person                     | `DUTY_CANCELLED`    | The duty     |
| Request `ADDED` (published `RELEASED`) or `CANCELLED` (holder reinstated, or the request cancelled with the duty) | The holder                            | `DUTY_CHANGED`      | The duty     |
| Coverage `ADDED` (confirmed)                                                                                      | The substitute                        | `COVERAGE_ASSIGNED` | The coverage |
| Coverage `ADDED` (confirmed)                                                                                      | The holder                            | `DUTY_COVERED`      | The duty     |
| Coverage `CANCELLED` (released, superseded or cancelled after publication)                                        | The substitute                        | `COVERAGE_RELEASED` | The coverage |
| Responsibility slot                                                                                               | Nobody (its duties carry the Persons) | —                   | —            |

- **One notice per recipient and subject per publication.** For a holder's duty, the duty's own kind wins over `DUTY_COVERED`, which wins over `DUTY_CHANGED`. Cancelling a covered duty therefore gives the holder one `DUTY_CANCELLED`, and each substitute a `COVERAGE_RELEASED`.
- **Supervisors are never notified** (S21 default). No other recipient is added.
- **`OVERLAP_REVOKED`** is part of the approved enum but is **not emitted** in 3.5 (P35-5). A revocation is not a publication, and no recipient rule for it is approved.
- **Discard publications notify nobody** (P35-4): a discard restores the published values, so employees see no change.

### 2.3 Content and privacy (R5.3, P35-6, P35-7)

**Stored:**

- kind and subject;
- the duty's id and attribution `local_date`;
- `delivery_state`;
- the publication id;
- created and read times.

**No names, times, programs or free text are stored** (DATA-MODEL §2.9: "built from ids at read time").

**Built at read time,** from the current published state:

- event kind, local date, local time range, program name, label;
- for `COVERAGE_ASSIGNED`, the holder's display name, and for `DUTY_COVERED`, the substitutes' display names. A name is shown only while that coverage is still published `CONFIRMED`.
- a destination: `{ kind: "MY_SCHEDULE", from, to }` — the employee's own schedule, never a manager route.

**Never included:**

- reasons or notes;
- coverage reason categories;
- pay arrangements;
- qualification data;
- other people's schedules.

**Current authorization at read time:**

- The details (program, times, label, names) are returned only while the reader holds `schedules.read` covering their own Person. Otherwise the item carries `detailsWithheld: true` with the kind and timestamps only.
- **Age protection:** another Person's display name is withheld when that Person is age-protected and the reader lacks `workforce.read_minors` covering them. Self views are always allowed.

### 2.4 Undeliverable recipients (R5.2, P35-8 to P35-12)

**Deliverable:** the Person has a linked account that is `ACTIVE` and has a usable password (`credential_state = PASSWORD_SET`), which are the sign-in conditions. Otherwise:

- `NO_ACCOUNT`: no linked account;
- `ACCOUNT_UNAVAILABLE`: an invited, deactivated or reset-required account.

**Shape:** `undeliverable: { count, people: [{ personId, displayName, reason? }] }` on:

- the publication preview and the publication result;
- coverage views;
- the impact preview;
- the 409 problems that ask for acknowledgement.

**Visibility:**

- Only Persons whose record the caller's `workforce.read` covers, with age protection, are listed **or counted**.
- `reason` is added only with organization-wide `users.read`.
- Hidden recipients never contribute to the count or the warning, but their notification rows are still written.
- The publication row stores the total `undeliverable_count` internally. It is never returned.

**Warning `UNDELIVERABLE_RECIPIENTS`:**

- It is not a block: acknowledging it lets the publication proceed.
- At publish time it is re-derived under the publication's locks from the planned items, with the writer's change rule.
- After writing, it is checked again against the items actually written. A visible undeliverable recipient that was not acknowledged rolls the whole publication back (`409 WARNINGS_UNACKNOWLEDGED`), so a stale preview cannot bypass it.
- No placeholder users are created and no invitations are sent.

## 3. Read endpoints

- **`GET /me/notifications?unread&limit&cursor`:**
  - the caller's linked Person is resolved **inside the transaction**, never from the session (the Phase 2 `/me` pattern);
  - newest first, with a `(created_at, id)` cursor;
  - `unreadCount` included.
- **Retention (S26):** read notifications created more than 180 days ago are hidden from the list. Nothing is ever deleted (database trigger).
- **`POST /me/notifications/:id/read`:**
  - idempotent: the first read time is kept;
  - another Person's id, or a missing one, gets the same `404`.
- **`POST /me/notifications/read-all`:** marks every unread notification of the caller's Person and returns the count. Concurrent calls are safe: it is a single `UPDATE … WHERE read_at IS NULL`.
- **Protection:** these routes are self-service (signed in; P35-17). An unlinked account gets `404`. A new link shows the Person's earlier notifications (S38). The previous account sees nothing any more.

## 4. `GET /me/schedule` (S20, PERMISSIONS §4)

- **Who:** SELF `schedules.read` covering the caller's currently linked Person (the existing `/me` pattern). The range limit is ≤ 93 days (`SCHEDULE_MAX_RANGE_DAYS`).
- **Published state only:**
  - the Person's live published duties, with their expected parts (R12.3), released parts, and "Covered by {display name}" for confirmed coverage;
  - the duties they cover (published `CONFIRMED` coverage), with "Covering for {display name}".
- **Never returned:**
  - drafts and pending changes;
  - `EXPLORING` requests;
  - `PROPOSED`/`DRAFT` coverage;
  - reasons and pay;
  - other people's schedules.
- **Age protection:** applied to the other person's display name (P35-7).

## 5. `ExpectedWorkSegment` (ARCHITECTURE §14.1, R12.3)

- **Internal service** `ExpectedWorkService.forPerson(reader, personId, from, to)`: no HTTP, usable by Phase 4. It derives from **published** state only, reusing the 3.4B `publishedProjection`:
  - **ORIGINAL:** the holder's published interval minus the union of published `RELEASED` request intervals;
  - **COVERAGE:** the substitute's published `CONFIRMED` interval;
  - **UNCOVERED:** published `RELEASED` minus published `CONFIRMED`, with `personId` and `assignmentId` `null`.
- **Each segment carries:**
  - the occurrence id and its **published revision**;
  - program, position and location, from that revision;
  - `slotId`, label and `localDate` (the duty's attribution date, America/Toronto);
  - `overlapAuthorizationIds`: the authorizations of published overlaps (3.3 classifier, coverage included) that intersect the segment.
- **Not stored, not editable.** Intervals are half-open instants, so overnight duties and DST transitions need no local arithmetic.
- **`GET /schedules/expected-segments?personId&from&to`** (P35-14):
  - **Range:** ≤ 31 days by attribution date.
  - **Visibility:** each segment is returned only when the caller's `schedules.read` reaches its assignment, with the 3.1A visibility predicate and age protection.
  - **`UNCOVERED`** segments are returned only for duties held by the requested Person.
  - **Hidden Person:** `404` when no assignment of the Person is visible.
  - **`overlapAuthorizationIds`** (security review M1): an id is returned only when the **other side** of that overlap is also visible to the caller (the 3.3 both-sides rule). The internal service keeps every id.
  - **`coverSought`** derives from working-state `EXPLORING` requests, which P34B-18 shows only to working readers. The endpoint computes it only for duties where the caller has working access; for the rest it is `false`, and the response says `coverSoughtDisclosed: false`. The internal service always computes it.
- **`dutyGroupId`:** always `null` (§1).
- **COVERAGE segments** (P35-15): `positionId` is the substitute assignment's position; location and label come from the duty's published revision.

## 6. Design choices (owner confirmation requested)

| ID     | Choice                                                                                                                                                                                                                                       | Why                                                                                         |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| P35-1  | Notifications derive from the items `writePublication` writes, in its transaction                                                                                                                                                            | One choke point for every publication kind; rollback and replay safety follow               |
| P35-2  | The recipient and kind mapping in §2.2                                                                                                                                                                                                       | Covers the events the brief lists, using the approved kinds                                 |
| P35-3  | One notice per recipient and subject per publication, with the stated precedence; enforced by a unique key                                                                                                                                   | Deduplication (brief §4)                                                                    |
| P35-4  | Discard publications notify nobody                                                                                                                                                                                                           | The published values are restored; employees see no change                                  |
| P35-5  | `OVERLAP_REVOKED` defined, not emitted                                                                                                                                                                                                       | No approved recipient rule; a revocation is not a publication                               |
| P35-6  | Content built at read time from ids; details only with current SELF `schedules.read`                                                                                                                                                         | DATA-MODEL §2.9; "use current authorization" (brief §5)                                     |
| P35-7  | Other people's names only while their coverage is published `CONFIRMED`, and age-protected names withheld without `read_minors`                                                                                                              | S20 plus the minors' whereabouts risk (ARCHITECTURE §17)                                    |
| P35-8  | Deliverable means `ACTIVE` and `PASSWORD_SET`                                                                                                                                                                                                | The sign-in conditions (R5.2)                                                               |
| P35-9  | Undeliverable lists and counts include only Persons covered by the caller's `workforce.read` (age protection), with reasons only for organization-wide `users.read`; the stored total is never returned                                      | R5.2; no enumeration through counts                                                         |
| P35-10 | The warning is predicted before writing and re-checked against the written items                                                                                                                                                             | A stale preview cannot bypass it                                                            |
| P35-11 | Impact resolutions and move-future-duties accept `acknowledgeWarnings: ["UNDELIVERABLE_RECIPIENTS"]` and refuse without it (`409` with the list); the impact preview lists undeliverable recipients; Phase 2 success responses are unchanged | API-CONTRACTS §8 example; R5 table; avoids changing Phase 2 response shapes                 |
| P35-12 | Coverage views carry `undeliverable` for working readers (holder and live substitutes); no acknowledgement at coverage time                                                                                                                  | R5 table ("the coverage dialog and the board card"); acknowledgement happens at publication |
| P35-13 | `/me/schedule` covers ≤ 93 days, published state only, by attribution date                                                                                                                                                                   | The existing list convention                                                                |
| P35-14 | The expected-segments endpoint is filtered per assignment; `UNCOVERED` only for the requested Person's duties; `coverSought` disclosed only with working access                                                                              | No other Persons' gaps; P34B-18                                                             |
| P35-15 | `COVERAGE` segment `positionId` is the substitute assignment's position                                                                                                                                                                      | Phase 4 resolves policy per assignment                                                      |
| P35-16 | Read notifications older than 180 days are hidden from the list; never deleted                                                                                                                                                               | S26                                                                                         |
| P35-17 | Notification routes are self-service (signed in); the linked Person is resolved in the transaction                                                                                                                                           | API-CONTRACTS §6 "Signed in, linked Person"                                                 |

## 7. Changes to earlier behaviour

- **Publishing now warns on undeliverable recipients.** Any publication (manual, impact resolution, move-future-duties) that notifies a Person the caller covers who has no usable account needs `UNDELIVERABLE_RECIPIENTS` acknowledged (R5.2). It is not a block.
  - Most synthetic test Persons have no account, so the existing Phase 3 suites acknowledge it through one test helper (`test/support/notifications.ts`). That is an input change, not a weakened assertion.
  - One assertion now also expects `UNDELIVERABLE_RECIPIENTS` in a publication's `warningsAcknowledged`.
- **Response additions:**
  - publication preview and result: `undeliverable`;
  - coverage request and coverage views: `undeliverable`, `null` for non-working readers;
  - impact preview: `undeliverable`.
- **Unchanged:** no existing route, permission, invariant or lock order changed. The notification rows are written after the publication items, inside the same transaction.

## 8. Tests (scenario map)

`test/notifications.int-spec.ts` has 24 tests on the shared test database, with full-entropy fixture names.

| Brief scenario            | Test                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, 2 (published vs draft) | "1–2: a draft notifies nobody; publishing notifies…" (also change and cancellation, and stored columns only)                                                                             |
| 3 (rollback)              | "3: a rolled-back publication writes no notification" (writer inside a rolled-back transaction, with a control; a refused publication)                                                   |
| 4 (replay)                | "4: an idempotent replay…"                                                                                                                                                               |
| 5–7 (coverage)            | "5–7: EXPLORING/PROPOSED/DRAFT coverage notifies nobody…" (staged release only once published; no reason, note or pay)                                                                   |
| 8–10, 12 (undeliverable)  | "8–10, 12: no account and an unusable account…" (preview, 409 with the list, acknowledgement, `UNDELIVERABLE_AT_CREATION`, stored count, coverage view, no reasons without `users.read`) |
| 11 (hidden recipients)    | "11: hidden recipients are neither listed nor counted" (another program; age protection)                                                                                                 |
| 13–15 (link, IDOR)        | "13–15: reads follow the current link…" (same 404 for another Person's id and a random id; unlink, new link, relink)                                                                     |
| 16 (concurrent reads)     | "16: concurrent read and read-all…" (first read time kept; direct-SQL guards)                                                                                                            |
| 17 (retention)            | "17: read notices older than 180 days are hidden…" (an app clock 181 days later; the row still exists)                                                                                   |
| 18–23 (segments)          | "18–23: holder minus published releases…" (EXPLORING keeps the holder, `coverSought`; two substitutes; UNCOVERED; pending change ignored)                                                |
| 24 (overlaps)             | "24: authorized overlaps carry the authorization id…" (also M1: a one-program reader gets no id for a hidden other side, with a two-program control)                                     |
| 25 (overnight, DST)       | "25: overnight and DST…" (2027-03-13 22:00 → 06:00 across spring-forward: 7 h, attributed to the 13th)                                                                                   |
| 26, 27 (privacy, range)   | "26–27: per-assignment visibility, age protection, 404…, the 31-day limit" and "/me/schedule: … minors withheld"                                                                         |
| 28 (termination)          | "28: ending the holder with ATTRIBUTE_TO_SUBSTITUTE…"                                                                                                                                    |
| 29 (races)                | "29: publication racing an account unlink" (barrier on the access-control lock, both orders, 3 laps each)                                                                                |
| 30 (audit, fields)        | "30: the publication audit holds counts only…" and "notification inserts are bound to their publication and subject (direct SQL)"                                                        |
| Security review           | "security review L2: an idempotent replay re-filters…"; "security review L3: a coverage notice kind follows the published change…"; test 11 also covers the replay re-filter helper      |
| Others                    | details withheld without SELF `schedules.read`; move-future-duties and impact acknowledgement                                                                                            |

**Also added:**

- the unit test `src/notifications/notices.spec.ts`;
- the contract test `packages/contracts/src/notifications.spec.ts`;
- the route-protection pins;
- an S31 test in `scheduling-performance.int-spec.ts`.

## 9. Residuals (not resolved by this batch)

**Carried forward unchanged:**

- PP-L4, F3, F8, P33-14 and SM5;
- the narrow P32-10/F1 exception;
- the 3.4B residual L2 and the 3.4A/3.4B residuals;
- the test-infrastructure follow-ups. Short random name suffixes still collide in the shared test database: in one development run, 6 tests failed on a database holding about 3,800 accumulated Persons, and all passed on a fresh one. In 15-check run 2, `scoped-review` Q3 failed in its setup on the same mechanism (`BATCH-3.5-LOCAL-VERIFICATION.md`).

**New in 3.5:**

- **Duty groups** (S33) do not exist, so `dutyGroupId` is always `null`.
- **`OVERLAP_REVOKED`** is not emitted (P35-5).
- **Impact preview:** it lists only the certain recipients. A `REASSIGN` target is checked when the resolution is sent (P35-11).
- **Unexplained intermittent `409`:** the S31 coverage-publication measurement got one in 2 of 5 development runs. It could not be reproduced, and a diagnostic now prints the body if it recurs. **It is not explained and not closed.**
- **No external delivery:** a Person without an account has no other channel (no email or SMS; B13-7).
- **Security review residuals** (`BATCH-3.5-SECURITY-REVIEW.md`): L1 (expected segments read grants and data like the existing read endpoints, outside one transaction); the unchanged parts of L3 (a direct SQL writer can still choose a duty kind, `delivery_state`, or reference an older publication); undeliverable display names stay in the idempotency row until the key expires (re-filtered on replay).
