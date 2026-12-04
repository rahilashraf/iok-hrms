# Kiosk Capture Performance Remediation — Independent Review

**Reviewer:** an independent read-only reviewer, working from a clean export of `ea43cb0` (never the working tree, while measurements were running).

**Brief:** the Owner's preservation list for O1 and O2 (published versus draft, holder and substitute eligibility, organization-managed slots, coverage, overnight and local dates, protected Persons, historical attribution, authorization and overlap rules, lock order, idempotency, audit, rejection semantics). The reviewer also checked the refactored shared functions' other callers. The reviewer ran no tests.

## Verdict

**No Critical, High or Medium findings.** Within the stated invariants, `forOccurrence` with the narrower fact load gives the same result as the original.

## Findings and resolutions

| #      | Severity | Finding                                                                                                                                                                  | Resolution (`1218d5e`, `de7cca5`)                                                                                                                                                                                                            |
| ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Low-1  | Low      | The differential reference called the branch's own `forPerson` / `publishedProjection`, so a bug in the extracted shared code would be in both sides.                    | A frozen verbatim copy of main's `forPerson` and `publishedProjection` (`test/support/frozen-main-schedule.ts`) now feeds the reference. The sweep also checks the refactored `forPerson` against it. Mutant K12 is killed by the new check. |
| Low-2  | Low      | The presence and race sweeps asserted only pair counts. The O1 test's bare `rejects.toThrow()` could pass on a foreign-key error.                                        | The sweeps assert ORIGINAL, COVERAGE and slot counts. The O1 test asserts SQLSTATE 42501 and the guard's own message for each refusal.                                                                                                       |
| Low-3  | Low      | Mutant K10 (time zone) is probably not killable.                                                                                                                         | Recorded as KP-L2.                                                                                                                                                                                                                           |
| Info-1 | Info     | "Could never differ" overstated the guard: a migration-level session setting or disabling triggers can bypass it. Either way, the capture now uses one row consistently. | Comment reworded. KP-L4.                                                                                                                                                                                                                     |
| Info-2 | Info     | The `loadPolicyFacts` `organization` comment named the wrong caller.                                                                                                     | Corrected. KP-L3.                                                                                                                                                                                                                            |
| Info-3 | Info     | One snapshot instead of seven means the possible outcomes are a subset of the original's (no torn reads), with no new locks.                                             | No change.                                                                                                                                                                                                                                   |

## Verified correct

**`forOccurrence` against `forPerson` + `publishedProjection`:**

- the same published-revision join and `published_live` filter;
- the same attribution-date row;
- holder and substitute filters;
- the inner join to the substitute's assignment cannot drop rows (NOT NULL with a composite foreign key);
- the same ordering;
- exact millisecond round trips for `TIMESTAMPTZ(3)` through JSON;
- empty aggregates handled;
- two-role cases ruled out by CHECK and exclusion constraints;
- `coverSought` is not read by presence.

**The narrower policy-fact load is exact.** Resolution reads only the assignment's own row, its intervals, the bindings keyed by its own context targets, and the organization.

**O1:**

- the singleton's uniqueness, CHECK and guard triggers make `LIMIT 1` deterministic;
- the no-row fallback is unchanged;
- the row is re-read on transaction retry.

**Other callers of the refactored shared code:** identical behaviour.

**Capture semantics unchanged:** rejection order and codes, evidence and audit writes, idempotency.

**Race tests:** deterministic (row-lock FIFO, jobs disabled in tests).

## Test-only change after review (Owner decision 1, `969fdcb`)

The publication-race barrier and the capture-first test change only the presence performance spec. They add no application change and leave every assertion and threshold unchanged.
