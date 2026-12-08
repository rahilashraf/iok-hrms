# Unverifiable account link history — administrative remediation procedure

**Status: procedure for Owner approval (OPEN-DECISIONS §0q item 4). No code is added. Steps 1–5 use only existing, audited administration functions. Step 6 describes a mechanism that would need a separately approved design.**

## 1. What "unverifiable" means

D3 (`apps/api/src/attendance-review/self-links.ts`) refuses with `403 SELF_ENTRY` / `SELF_APPROVAL` and the detail "Your account link history cannot be verified…". The `access.denied` audit row carries `basis: "unverified"`. This happens in two cases:

- **A. Account case.** The account's recorded link and unlink events do not account for its current link. For example, a link or unlink was written outside the API. The account is refused attendance review, rejection and manual entry for **every** Person.
- **B. Person case.** A Person has a link or unlink record whose account id cannot be read. Before review F1 was fixed, redaction could mask such ids. **Every** account is refused those actions for **that Person** only.

Both are deliberate fail-closed states. They protect separation of duties when the history cannot prove who was linked to whom.

## 2. Principles (binding)

1. **No automatic restoration.** Nothing turns an unverified state into a verified one by itself. A later unlink does not, and neither does time or a job.
2. **No discarding.** Ambiguous audit records are never deleted, rewritten or ignored. `audit_events` is append-only and stays so.
3. **No history rewriting** and **no unrestricted override.** No "mark verified" switch exists, and none is introduced.
4. **Separation of duties.**
   - The affected account never takes part in its own remediation.
   - The person performing a step is not linked, and was never linked, to a Person whose attendance the step concerns.
   - Two different authorized people are involved: one performs the steps, and the Owner approves them.
5. **Every step is audited** through the existing audited functions, with a reason that names the remediation ticket.

## 3. Roles

| Role         | Who                                                                                                                                                                                                                                                                                | Does                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Requester    | The affected staff member or their manager                                                                                                                                                                                                                                         | Reports the refusal. Does nothing else. |
| Investigator | An Admin with `users.manage`, `audit.read` and the account-link permission, not the affected account                                                                                                                                                                               | Steps 1–3, 5                            |
| Approver     | The Owner. Must not be the investigator or the affected account. If the affected account is the Owner's own, approval is given outside the HRMS by the organization's governing body (for example the board chair) and recorded in the ticket; the Owner takes no part (review F9) | Step 4                                  |

## 4. Procedure for case A (affected account)

1. **Identify.** Find the `access.denied` rows with `basis = "unverified"` for the actor. Read the account's `workforce.account.linked` / `.unlinked` audit events and the Person's `workforce_revisions` (`account_linked` / `account_unlinked`). Read-only.
2. **Record the investigation** in a remediation ticket outside the HRMS: the evidence read, the suspected cause (for example a direct database change), and who changed what, if known. The ticket has an identifier, for example `REM-2027-001`. No personal data beyond what the investigation needs.
3. **Contain** (existing audited functions). Revoke the affected account's sessions (`POST /users/:id/sessions/revoke-all`) when misuse is suspected.
4. **Approve.** The Owner reviews the ticket and records approval in it. The Owner approves one of two outcomes, and only these:
   - **(i) Replace the account (recommended).** The affected account stays unverified for ever and is retired. A new account gives a clean, fully recorded history;
   - **(ii) Keep it as is.** The account keeps working everywhere except the refused actions, which other reviewers perform.
5. **Perform (i).** The investigator does the following, in order, each with the reason `Remediation REM-…`:
   1. unlink the affected account from its Person, if linked (`POST /people/:personId/account-link/remove`). The audited unlink keeps the history; the account remains unverified;
   2. deactivate it (`POST /users/:id/deactivate`);
   3. invite a new account (`POST /invitations`);
   4. after activation, link it to the correct Person through the normal identity-confirmed link (`POST /people/:personId/account-link`).

   Nobody links or unlinks their own account (enforced, `403`). The old account's records remain, so D3 still refuses the old account for that Person, and the new account is refused for its own Person as usual.

**Enforcement note (review F9).** The HRMS does not enforce the Owner approval: an investigator holding the listed permissions can technically perform step 5 without it. The approval is a procedural control, verified afterwards by comparing the ticket with the audit events (step 7). None of the steps can rewrite history or bypass D3, whoever performs them. Making approval technical (a two-person approval record) would need a separate design.

## 5. Procedure for case B (Person with an unattributable record)

The refusal applies to every reviewer for that Person's exceptions, correction requests and manual entries. That Person's attendance therefore cannot be reviewed or manually recorded through the API while the record remains.

1. Identify the record: a `workforce.account.linked` or `.unlinked` row for the Person whose `details.userId` is not a UUID. Read-only.
2. Record the investigation in a ticket, as above.
3. **No change is made to the record.** Until a remedy is approved, the Person's attendance actions stay refused. Attendance is still recorded (capture and kiosk) and flagged. Nothing is lost; only review and manual entry wait.
4. **Expected prevalence:** only records written by a build before review F1 was fixed (UUIDs whose last two groups are all digits, about 1 in 2,300 records). No production deployment of such a build exists, so in practice this case is limited to development databases, which can be recreated.
5. **Possible future remedy (not implemented, needs a separate design and approval):** an append-only, Owner-approved **attribution** of the masked record to the account proven by the investigation, made by two people (investigator and Owner) and audited. An attribution could only **add** an account to that Person's self set. It could never remove a restriction from any other account. It must not be built until approved.

## 6. What is never done

- Editing or deleting audit rows, link records or exception records.
- Setting `users.person_id` directly in the database. That would itself make the history unverifiable.
- Granting a bypass of SELF_ENTRY or SELF_APPROVAL, including to the Owner.
- Remediating one's own account, or an account linked to a Person whose attendance one reviews.

## 7. Audit trail produced

Each step writes the existing events, with the ticket in the reason:

- `identity.user.sessions_revoked`, `identity.user.deactivated`, `identity.invitation.created`;
- `workforce.account.unlinked`, `workforce.account.linked`;
- plus the `access.denied` rows that showed the problem.

The ticket links them together. No new event type or schema is needed for steps 1–5.

## 8. Decisions requested

1. Approve this procedure (steps 1–5) as the operating procedure.
2. Decide whether the attribution mechanism (§5 step 5) should be designed.
