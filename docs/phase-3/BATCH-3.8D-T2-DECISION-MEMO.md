# P38C-T2 decision memo: transfer resolution when `transfer` and `uncovered` are both sent

**Batch 3.8D, 2026-11-17. Status: DECIDED. The Owner approved Option B on 2026-11-17 ("IOK-HRMS — Batch 3.8D: P38C-T2 Final Resolution").** It is implemented in this batch: see §10. Sections 1–9 below are the memo as submitted for the decision, kept unchanged as the record of the analysis; "today" in them means before the change.

The Owner's Batch 3.8D authorization says: "If the approved records do not establish an unambiguous resolution, stop only the P38C-T2 implementation workstream and request my decision." They do not (§3), so this memo asks for one decision (§9). Everything here comes from the code at `71f40ec` (merged Batch 3.8C) and from tests run on this branch. Where something comes from code reading only, it says so.

## 1. Existing behaviour (precisely)

### 1.1 Two kinds of affected duty

A `PATCH /assignments/:id` can carry several changes at once: `programId` (TRANSFER), a later `startDate` (START_LATER) and an earlier `endDate` (END). `work.service.ts` ~1009–1023 builds one change per field. `workforce-impact.service.ts` `compute` (~370–382) marks each affected duty:

- **Dated duty** (`dates = true`): outside the new dates. It is before the new start or after the new end, so it leaves the assignment whatever happens.
- **Transfer-only duty** (`dates = false`): inside the dates and not yet started (owner decision TR). It is affected only because the program changes.

### 1.2 What each request shape does today

The duty loop is in `apply` (~1047–1053): `d.dates || r.uncovered ? r.uncovered : d.slot_id ? r.slotDuties : 'MOVE'`. Validation is `assertComplete` (~813–858).

| Change set                                                     | Resolution sent | Transfer-only duties                                         | Dated duties       | Template copy start                      | Evidence (this branch)                                 |
| -------------------------------------------------------------- | --------------- | ------------------------------------------------------------ | ------------------ | ---------------------------------------- | ------------------------------------------------------ |
| TRANSFER alone                                                 | `transfer`      | **MOVE**: new occurrence on the same assignment, new program | none               | after `materialized_through` (P38C-T1)   | 3.8C tests 1–3, 7; matrix C1, D7, E2                   |
| TRANSFER alone                                                 | `uncovered`     | CANCEL or REASSIGN (stay in the old program)                 | none               | tomorrow (P32-13)                        | 3.8C 4b; matrix A1, E1, E3                             |
| TRANSFER alone                                                 | **both**        | **CANCEL or REASSIGN** (`uncovered` wins)                    | none               | tomorrow                                 | 3.8C 4c; matrix **A4**                                 |
| TRANSFER + END/START_LATER, dated duties                       | `transfer`      | —                                                            | —                  | —                                        | **400** `scheduleResolution.uncovered` (matrix B1, C3) |
| TRANSFER + END/START_LATER, dated duties                       | `uncovered`     | CANCEL or REASSIGN                                           | CANCEL or REASSIGN | tomorrow / the new start                 | matrix B2, C4                                          |
| TRANSFER + END/START_LATER, dated duties                       | **both**        | **CANCEL or REASSIGN** (`uncovered` wins)                    | CANCEL or REASSIGN | tomorrow / the new start                 | matrix **B3, C5**                                      |
| TRANSFER + END, no dated duties (END ≥ last materialized date) | `transfer`      | MOVE                                                         | none               | after `materialized_through`, or no copy | matrix C1, C2                                          |

**The consequence.** In a single correction that both transfers an assignment and narrows its dates, while duties exist outside the new dates, **no duty can be moved with the assignment**:

- `transfer` alone is refused, because the dated duties need `uncovered`;
- adding `uncovered` makes every duty take that action.

The same result can be reached in two steps: first the transfer with `transfer: MOVE_WITH_ASSIGNMENT`, then the date change with `uncovered`. That route is not documented anywhere.

### 1.3 The other resolution fields when both are sent (code reading; not separately tested)

- **`slotDuties` is accepted but ignored** for transfer-only slot duties: they take `uncovered`. It is not required either, because `assertComplete` requires it only without `uncovered`. Its REASSIGN target is still validated (`assertTargets`).
- **Covered duties (H2/H3) that are transfer-only:** with `transfer` present, `partlyCovered`/`fullyCovered` are neither required nor applied to them. They take `uncovered` as a whole, and their coverage is superseded rather than attributed. With `uncovered` alone (no `transfer`), the same duties need `partlyCovered`/`fullyCovered`, and the covered parts go to the substitutes. **So whether `transfer` is present changes how covered transfer-only duties are treated, even when every one of them is cancelled or reassigned.**
- `uncovered` is one action for the whole request: one CANCEL, or one REASSIGN target. Nothing selects particular duties or intervals.

### 1.4 The web client (code reading; not exercised in a browser test)

`apps/web/src/lib/schedule-impact.ts` `buildResolution` never sends both fields. The dialog offers one choice for the transferred assignment's duties: "Move them with the assignment", or "Cancel or reassign them" (`schedule-impact.tsx` ~411–431).

For a combined change with dated duties, choosing **Move**:

- sends `transfer` only, which the API always refuses with `400` on `scheduleResolution.uncovered`;
- keeps the `uncovered` choice hidden while Move is selected (~445).

The person can only finish by choosing "Cancel or reassign them", which applies to every duty. **Today, nobody can move transferred duties in a combined correction through the UI.** The API allows it only in two separate requests.

The independent review (BATCH-3.8D-REVIEWS F3, Medium) confirmed this from the code. After the `400`, the dialog marks `uncovered` as required, but `buildResolution` still leaves it out while Move is selected, so every resubmission returns the same `400`.

### 1.5 What the independent review added

These are review findings, confirmed against the code, not by a test. Each depends on the decision.

- **F2 (Medium): sending `transfer` next to `uncovered` is not a no-op.**
  - It removes the `partlyCovered`/`fullyCovered` choice for covered duties affected only by the transfer.
  - Those duties then take the `uncovered` action as a whole, and their confirmed coverage is superseded instead of attributed to the substitutes.
  - The resolution record still stores `transfer: MOVE_WITH_ASSIGNMENT` although nothing moved.
  - **Under Option B this disappears:** those duties move, as with `transfer` alone today.
  - **Under Option A** the Owner should also say whether a request with both fields must still require `partlyCovered`/`fullyCovered` for them, or whether `transfer` should be refused when `uncovered` is sent.
- **F8 (Low):** when any duty is outside the new dates, every cancellation in the resolution is labelled `ASSIGNMENT_ENDED`, including the transfer-only ones. Notices to the person then say the assignment ended rather than that the program changed. Under Option B, the moved duties would carry the transfer's own category.

## 2. Contract expectations

| Source                                                                                            | Text                                                                                                                                                                                                                                      | Reading                                                                                  |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `packages/contracts/src/schedules.ts` ~1206–1214 (the schema's doc comment, written in Batch 3.2) | "`uncovered` resolves H1 …; duties outside the new dates always use it. For duties affected only by a transfer, `transfer: MOVE_WITH_ASSIGNMENT` recreates each future duty … instead; responsibility-slot duties then need `slotDuties`" | Describes **Option B**: the action depends on the kind of duty.                          |
| ARCHITECTURE-REFINEMENTS R4.5                                                                     | Duties on or after D "must be resolved with H1–H3 options plus **`MOVE_WITH_ASSIGNMENT`**"                                                                                                                                                | Says MOVE is one of the options. It does not say how a request that sends both is split. |
| API-CONTRACTS §8, §9.1 and "Batch 3.2 as implemented"                                             | `scheduleResolution` is `{impactToken, uncovered?, transfer?, slotDuties?}`                                                                                                                                                               | Lists the fields; no rule for sending both.                                              |
| OPEN-DECISIONS TR, SL, P32-13                                                                     | Where a transfer cuts; `slotDuties` is required with MOVE; copy dates                                                                                                                                                                     | None addresses the combination.                                                          |
| `assertComplete` message (~841)                                                                   | "required: choose MOVE_WITH_ASSIGNMENT, or uncovered"                                                                                                                                                                                     | Treats them as alternatives for transfer-only duties, which matches **both** options.    |

## 3. Is either reading already unambiguously approved?

**No.** The only text that settles the combination is the schema doc comment (Option B). It is an implementation comment from Batch 3.2, not an Owner decision record.

- No Owner decision (TR, SL, P32-13, D-2, P38C-T1) and no section of R4 addresses a request that carries both fields.
- The current behaviour (Option A) has no approval record either. Its only support is the code and the 3.8C test 4c, which was written to **pin** existing behaviour while labelling the question open.

So the implementation workstream is **stopped** for an Owner decision.

## 4. The options

### Option A: keep the current implementation

`uncovered`, when sent, applies to every affected duty. Changes needed:

- **Contract wording:** the schema comment, API-CONTRACTS §9.1 and R4.5 would say that `uncovered` wins over `transfer` for every duty.
- **Recommended UI change (needs authorization):** in a combined change with dated duties, the dialog should not offer "Move" (or should explain that the transfer and the date change must be made separately to move the duties).
- **Optional:** reject `slotDuties` when `uncovered` is sent, or document that it is ignored.

### Option B: follow the documented contract

The action depends on the kind of duty:

- **dated duties** use `uncovered`;
- **transfer-only duties** use `transfer` (with `slotDuties` for slot duties) when `transfer` is sent;
- **transfer-only duties** use `uncovered` when `transfer` is absent. That case is unchanged.

Changes needed:

- **API** (`workforce-impact.service.ts`):
  - the duty-loop predicate becomes `d.dates || !r.transfer ? r.uncovered : d.slot_id ? r.slotDuties : 'MOVE'`;
  - the P38C-T1 copy condition becomes `r.transfer`, because every transfer-only duty then moves;
  - `assertComplete` requires `slotDuties` whenever `transfer` is sent with transfer-only slot duties;
  - the H2/H3 branch already follows this split: with `transfer`, covered transfer-only duties move.
- **Web:** while Move is selected, show the `uncovered` choice for the dated duties only, labelled for them (for example "Duties outside the new dates").
- **Contract:** no schema change. The doc comment is already right; API-CONTRACTS §9.1 gains one sentence.

### A third option (not recommended; recorded for completeness)

Refuse a request that sends both fields while transfer-only duties exist, so the two-step route becomes the only one. This adds a new validation rule, which is a policy change, and it keeps the UI dead end. It is not proposed.

## 5. Effects of each option

| Area                                     | Option A (current)                                                                                                                                                                  | Option B (contract)                                                                                                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Duties that move with the assignment** | Only with `transfer` alone. Never in a combined change with dated duties.                                                                                                           | Every transfer-only duty when `transfer` is sent, in any change set.                                                                                                       |
| **Duties cancelled or reassigned**       | Every duty when `uncovered` is sent, including transfer-only ones.                                                                                                                  | Dated duties always (with `uncovered`). Transfer-only duties only when `transfer` is absent.                                                                               |
| **Source template closure**              | Unchanged: ended at today (or cancelled if it starts later).                                                                                                                        | Unchanged.                                                                                                                                                                 |
| **Successor draft dates**                | With `uncovered`: tomorrow, or the new start (P32-13). With `transfer` alone: after `materialized_through` (P38C-T1).                                                               | With `transfer`: after `materialized_through`, or demoted to END/CANCEL when the dates end first (as in C2). Without: P32-13.                                              |
| **Later activation and materialization** | With `uncovered`, the copy recreates the cancelled template dates once, in the new program (matrix A1, B2, C4). One-off (non-template) duties cancelled this way are not recreated. | The moved duties already exist, so the copy creates only never-materialized dates (as in C1). One-off duties are kept.                                                     |
| **Duplicate prevention**                 | Holds: tested (no duplicate per Person in any matrix or 3.8C test).                                                                                                                 | Holds, provided the copy condition changes with the loop. The prototype (§7) passed every neutral test, including duplicate checks.                                        |
| **Recurrence preservation**              | Template dates: preserved through the copy. One-off duties: lost when cancelled.                                                                                                    | Preserved: moved duties plus the copy's tail.                                                                                                                              |
| **Publication and history**              | Published originals get published cancellations (P35-11); REASSIGN successors are published under F1.                                                                               | Published originals get published cancellations; MOVE successors are published under F1, and ineligible ones stay drafts (matrix A6).                                      |
| **Notifications**                        | "Cancelled" or "reassigned" notices for the transferred person's future duties.                                                                                                     | "Moved" notices (same assignment, new program) for transfer-only duties. "Cancelled" or "reassigned" only for dated duties.                                                |
| **Security**                             | Unchanged.                                                                                                                                                                          | Unchanged checks. MOVE successors already pass the overlap and eligibility holds at publication (`successorPublication`; A6), and R6 and scope checks run before the loop. |
| **Compatibility**                        | No API change. A client that followed the doc comment and sends both fields would keep getting cancellations. The web client never sends both.                                      | A client that sends both fields **expecting** today's cancellations would now get moves. The web client never sends both today, so no shipped client changes behaviour.    |
| **Migration**                            | None.                                                                                                                                                                               | None: no schema or data change; resolution records already store each field.                                                                                               |

## 6. Effect at IOK (operational)

The case in question is one correction that both moves a person to another program and gives the assignment an end date or a later start. For example, a teacher moves from the weekend school to the evening program for the rest of the term, and the assignment ends at term end.

- **Under A:**
  - The coordinator must either cancel or reassign all of the teacher's future duties, or make two separate corrections.
  - Cancelling sends the teacher cancellation notices for duties that will in fact continue in the new program. Any one-off duties are lost.
  - In the UI, the "Move" choice for such a correction always fails.
- **Under B:**
  - One correction moves the duties until term end and cancels or reassigns those after it.
  - This matches what the dialog's "Move them with the assignment" already promises ("The same duties, in the new program").

## 7. Evidence gathered in this batch

- **The matrix:** `test/transfer-resolution-matrix.int-spec.ts` has 25 tests: 25/25 passing in 3 consecutive stability runs (and 24/24 three times before A6 was added). It labels every assertion **[neutral]** or **[T2: current]**.
- **An Option B prototype** was applied as a temporary mutation and never committed. It is the three-line change in §4. Under it:
  - 108 of 112 tests passed (the matrix then had 24 tests; A6 was added later) across the matrix, `transfer-template-copy`, `schedules-impact`, `coverage` and `move-future-duties`;
  - exactly the four tests that pin today's behaviour failed: matrix A4, B3 and C5, and 3.8C test 4c;
  - each failed on its "[T2: current]" assertion.

  So the neutral tests hold under both options. The prototype is not a reviewed implementation: an Option B change still needs its own tests (see §8), a UI change and review.

## 8. Tests to update after the decision

| Test                       | Under Option A                                                                                                                              | Under Option B                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| matrix A4, B3, C5; 3.8C 4c | Keep; relabel "[T2: current]" as "[approved, P38C-T2 = A]".                                                                                 | Rewrite: transfer-only duties move; the copy is shifted or demoted. Assert no duplicates and the invariants hold.                                |
| New                        | Add a web unit or browser test that the dialog does not offer Move in a combined change with dated duties, if that UI change is authorized. | Add API tests: `slotDuties` is required and applied with both fields; H2/H3 transfer-only duties move. Add a web test of the combined Move flow. |

## 9. Recommendation and the decision requested

**Recommendation: Option B.**

1. It is what the contract's own doc comment and the dialog's wording already promise.
2. It removes a UI dead end.
3. It keeps one-off duties and avoids misleading cancellation notices.
4. It needs no migration and changes no shipped client.
5. The prototype shows that every policy-neutral guarantee (no duplicates, history, publication, eligibility, rollback) holds under it.

Option A is also safe in the sense that nothing is duplicated, because every cancellation is published. But review finding F2 shows that, with both fields, covered transfer-only duties lose the attribution choice without an explicit request for that. So Option A would need one more rule (memo §1.5). Its cost is operational: the extra step, and a UI choice that cannot succeed.

**The smallest decision requested:**

> **P38C-T2:** When a transfer resolution carries both `transfer: MOVE_WITH_ASSIGNMENT` and `uncovered`, do duties affected **only** by the transfer move with the assignment (**Option B**, the documented contract), or take the `uncovered` action like every other duty (**Option A**, today's behaviour)?

On **B**, a follow-up batch would make the API change (three lines and their tests) and the web change, with the full verification. On **A**, it would change the contract wording and, if authorized, the dialog. Either follow-up is a separate authorization.

## 10. Owner decision and implementation (2026-11-17)

**Decision: Option B**, with these requirements from the Owner:

- Duties affected only by the transfer use `MOVE_WITH_ASSIGNMENT` when `transfer` is chosen.
- Duties outside the new dates use the explicit `uncovered` resolution.
- Transfer-only duties may use `uncovered` when `transfer` is not chosen.
- Responsibility-slot duties still require `slotDuties`.
- Partly and fully covered duties keep their coverage-specific treatment.
- **No resolution field may silently override an unrelated, explicitly selected resolution.**

**Implementation** (`workforce-impact.service.ts`): one routing rule, `WorkforceImpactService.route`, decides which field resolves each affected duty. Validation, the REASSIGN target checks, the duty loop and the template copy all use it.

| Duty                                                          | `transfer` sent                                                                 | `transfer` not sent                            |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------- |
| Outside the new dates, H1 / H2 / H3                           | `uncovered` / `partlyCovered` / `fullyCovered`                                  | `uncovered` / `partlyCovered` / `fullyCovered` |
| Affected only by the transfer, not a slot duty (any coverage) | **MOVE** (coverage superseded, R4.5 and the existing single-transfer behaviour) | `uncovered` / `partlyCovered` / `fullyCovered` |
| Affected only by the transfer, slot duty                      | **`slotDuties`** (required)                                                     | `uncovered`                                    |

**How the Owner's "no silent override" rule is applied:**

- With `transfer`, a field that would resolve no duty is refused with `400 VALIDATION_FAILED`: `uncovered`, `partlyCovered`, `fullyCovered` and `slotDuties`. The error is on that field's path, with "not used: …".
- `slotDuties` without `transfer` is refused with "only with transfer: MOVE_WITH_ASSIGNMENT". Without `transfer`, slot duties take `uncovered`, so a `slotDuties` choice would otherwise be overridden.
- **This is a stricter validation, not a new scheduling policy.** It refuses requests that previously succeeded while one of their fields was silently ignored:
  - a single transfer sending `transfer` together with `uncovered`;
  - a single transfer sending `transfer` together with `partlyCovered`, where all covered duties move.

  The web client no longer sends such fields. The Owner may still decide whether these requests should instead be accepted and ignored, which the rule above would not allow.

**Related corrections included:**

- **Review F4 (P38D-R1):** covered transfer-only duties without `transfer` need only `partlyCovered`/`fullyCovered`, not `transfer` or `uncovered`.
- **Review F8 (P38D-R5, category part):** each cancellation carries its own category. Transfer-only duties get `PROGRAM_CHANGE`; duties outside the dates get `ASSIGNMENT_ENDED`.
- **Review F7 (P38D-R4):** REASSIGN targets are checked only against the duties the field actually resolves.
- **The P38C-T1 copy shift** now applies whenever `transfer` is sent, because every transfer-only duty then moves.

**Web:** `impactGroups` groups the previewed duties by id the way the API routes them. With "Move", the remaining choices apply only to duties outside the new dates, and each legend names those duties and their count.

**Tests (§8 carried out):**

- Matrix A4, B3 and C5 and 3.8C test 4c were rewritten; A4b was added.
- New `transfer-resolution-option-b.int-spec.ts` (10 tests): partly and fully covered duties, slot duties, refused unused fields, overlap, publication and notifications, idempotency, a lock-barrier stale preview, cross-program authorization, eligibility.
- `route` unit tests and 5 web unit tests.
- Browser 22b.
- **8 of 8 mutants killed.**

No migration, permission or schema change.
