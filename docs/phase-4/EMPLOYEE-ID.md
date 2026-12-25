# Employee ID (ID-1 to ID-5)

Decisions: DECISIONS.md, "Employee ID decisions ID-1 to ID-5" (Owner, 2026-12-25). Authorization: OPEN-DECISIONS.md §0an. This closes MVP open question E9.

## 1. What the employee ID is

- **One identifier (ID-1).** The attendance number becomes the Person's permanent employee ID. The value is stored in the existing columns `attendance_identities.attendance_number` and `attendance_number_reservations.attendance_number`. There is no second identifier. The kiosk wire field is still named `attendanceNumber` (`POST /kiosk/identify`, `GET /attendance/identities`); it carries the employee ID.
- **Format.** 5 to 10 digits (0–9), not all zeros (Owner decision 2026-12-25, §9 item 4), stored as `VARCHAR(10)`. The value is kept exactly as entered, leading zeros included (`00042` is valid; `00000` is not).
- **Leading zeros (ID-4).** Two IDs that differ only by leading zeros are the same ID: `01234`, `001234` and `1234` cannot coexist. The representation entered first is the one kept.
- **Manual (ID-5).** The ID is entered when the profile is created. `POST /people` requires `employeeId` for every workforce profile, including volunteers and minors (§9 item 1). The system never generates one.
- **Permanent.** An ID is never reused: not by another Person, not by the same Person, and not after it is retired. This includes its zero-equivalents.
- **Not affected by PINs.** PIN issue, reset, suspension, restoration and unlock never change the ID.
- **Not affected by work changes.** The ID is kept across engagement and assignment changes, deactivation and reactivation.
- **Not eligibility.** An ID gives no kiosk access by itself, and no permission. A PIN is still needed, plus the existing assignment and policy eligibility. Attendance eligibility is unchanged. An ID with a PIN but no eligible assignment is refused at the kiosk like an unknown ID (tested for an adult and a minor volunteer, together with a linked account that gains no access).

## 2. Who may do what

| Operation                            | Who                                                                                                    | Route                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Assign at creation                   | `workforce.manage`, organization-wide (ID-3)                                                           | `POST /people` with `employeeId`                                                    |
| Assign to a legacy profile with none | `workforce.manage`, organization-wide; never for oneself                                               | `POST /people/:id/employee-id` `{employeeId, version, reason}`                      |
| Correct an existing ID               | **Owner** (organization-scope Owner grant) with `workforce.manage`, a reason, never for oneself (ID-2) | `POST /people/:id/employee-id` `{employeeId, version, reason}`                      |
| See it                               | Anyone who can see the Person (profile, directory)                                                     | `GET /people`, `GET /people/:id` (`employeeId`, null when missing)                  |
| Search                               | Same                                                                                                   | `GET /people?q=<exact ID>` (zero-equivalent match, live IDs only; no partial match) |
| Find legacy profiles                 | Same                                                                                                   | `GET /people?hasEmployeeId=false`                                                   |

Refusals:

- `409 ATTENDANCE_NUMBER_UNAVAILABLE` ("Employee ID unavailable"): taken, retired, or zero-equivalent to either. The same answer in every case, so it does not reveal who holds the ID.
- `403 FORBIDDEN` (audited, `where: 'employee_id_correction'`): a correction by anyone but an Owner.
- `403 SELF_ENTRY` (audited, `where: 'self_employee_id'`): assigning or correcting one's own ID. This applies to Owners too (§9 item 3): an Owner's own ID is corrected by another Owner.
- `409 CONFLICT`: a stale `version`, or a correction to the same ID.
- `400 VALIDATION_FAILED`: a bad format (including an all-zero ID), or a missing reason.
- `404`: the Person is hidden from the caller, as for every Person route (age-protected Persons without `workforce.read_minors`).

The previous `POST /attendance/identities/:personId/number` route, which assigned a random or chosen number, is **removed**. PIN managers (`attendance.manage_pins`) no longer assign IDs.

## 3. Enforcement in the database

Migration `20261226120000_employee_id`:

- **Column types.** Both `attendance_number` columns change from `CHAR(5)` to `VARCHAR(10)`.
- **CHECK.** `~ '^[0-9]{5,10}$'` on both columns, and `*_not_all_zero_check`: `ltrim(attendance_number, '0') <> ''` on both tables.
- **Zero-equivalence.** A unique expression index on the reservation table: `attendance_number_reservations_zero_key` on `ltrim(attendance_number, '0')`. Because every ID ever given has a permanent reservation row, a retired ID and its zero-equivalents are refused too.
- **Unchanged guards:**
  - the reservation table is append-only; the only permitted change is setting `retired_at` once;
  - one live reservation per Person;
  - the identity row must reference the Person's live reservation (composite FK plus trigger);
  - `attendance_identities.attendance_number` is unique.
- **Concurrency.** Creation and correction insert the reservation with `INSERT … ON CONFLICT DO NOTHING RETURNING`. Two concurrent requests for the same ID, or for zero-equivalent IDs, wait on the unique index, and exactly one wins. There is no read-then-insert check.
- **Atomicity.** The profile, its protected details, the reservation and the identity row (with no PIN) are created in one transaction. An unavailable ID rolls back the whole profile.
- **Correction.** In one transaction under the Person row lock (`FOR NO KEY UPDATE`) and the identity row lock (`FOR UPDATE`):
  1. retire the current reservation;
  2. reserve the new ID;
  3. update the identity row (its version is bumped);
  4. delete open kiosk interaction tokens.

  The PIN hash, suspension and lockouts stay as they are. The person signs in with the new ID and the same PIN.

  - **Lock order and kiosk identification.** A kiosk identification locks the identity row and then inserts rows that reference the Person, which takes `KEY SHARE` on `persons`. The correction therefore locks the Person `FOR NO KEY UPDATE`, as the PIN paths do. That still serializes with every other change to the Person, but it does not conflict with those key-share locks, so the correction and an identification cannot deadlock. `kiosk-concurrency.int-spec.ts` races the two in both orders.
    - Identification first: it succeeds with the old ID, then the correction applies.
    - Correction first: the waiting identification finds no Person under the old ID and gets the generic refusal.
    - With the earlier `FOR UPDATE` on the Person, the same test produced a deadlock, which reached the client as a 500.
  - **The PIN is not re-checked against the new ID.** PINs are stored only as hashes, so the §7 rule (no PIN that contains the ID or is contained in it) cannot be re-evaluated at correction time, and a correction is never refused because of it. If a kept PIN might now repeat the corrected ID, a PIN manager can reset it (Attendance → Kiosk PINs), and the person can also set a new one.

- **History.**
  - Every attendance table is keyed by `person_id`, never by the ID. A correction therefore changes no historical attribution. The migration test and the integration tests check that only the two identity tables carry the column.
  - `kiosk_auth_attempts` stores an HMAC of the number typed, keyed by the pepper, together with the Person; it is not rewritten.

## 4. Migration of existing data

- Existing 5-digit numbers, live and retired, are kept unchanged. Varchar keeps their leading zeros.
- PIN hashes, suspension, lockouts, versions and every attendance record are untouched. The migration test checks a fingerprint before and after.
- **Fails loudly.** The migration raises an exception, and changes nothing, if:
  - existing values would collide once leading zeros are removed. This is impossible with the fixed 5-digit format, but it is checked;
  - any existing value is not 5 digits;
  - any existing value is all zeros (`00000`). It must be corrected first, through the correction workflow; the migration never rewrites it.
- The `attendance_invariant_violations` view depends on the column. It is dropped and recreated from its own saved definition in the same transaction, so its body is unchanged; only the type casts in the K2/K3 rows differ.
  - The definition is kept in a PL/pgSQL variable within a single `DO` block. No temporary table is created, because PR #83 (R-TF3-2) revokes `TEMPORARY` from the migration owner role.
  - Grants on the recreated view come from the schema's default privileges. See §9 item 5 for what that means once the role separation of PR #83 is in place.
- Redeploying is a no-op.
- `scripts/lib/rehearsal-guard-pins.tsv` pins the view definition's md5, and is regenerated in this PR.

## 5. Legacy profiles without an employee ID: remediation procedure

Profiles created before this change, by any route, may have no ID. Persons created through `POST /people` before this change got no number automatically. Nothing is generated for them (ID-5).

1. **Find them.**
   - In the directory, filter "Employee ID: No employee ID (needs one)".
   - Or call `GET /people?hasEmployeeId=false`.
   - The profile and the directory show a "No employee ID" badge. The PIN screen says an ID is needed and links to the profile.
2. **Obtain the correct ID** from IOK's own records. Use the number the person already knows, if any. Do not invent one.
3. **Assign it.** Someone with `workforce.manage` (organization-wide), who is not the person concerned, opens the profile, chooses "Assign employee ID", and enters the ID and a reason (for example "Legacy profile: ID from the staff list").
   - The API refuses a taken, retired or zero-equivalent ID with `409 ATTENDANCE_NUMBER_UNAVAILABLE`.
   - Resolve such a conflict from IOK's records. Never pick a near-duplicate.
4. **Then issue a PIN** as before (Attendance → Kiosk PINs).
   - Until an ID exists, a PIN request is refused with `409 ATTENDANCE_NUMBER_REQUIRED`.
   - Self-service PIN setting says "No employee ID yet".
5. **Audit.**
   - Each assignment writes `workforce.person.employee_id_assigned`.
   - It also writes a profile-history revision (`employee_id_assigned`) with the ID and the reason.

Persons with an existing 5-digit attendance number need no action: that number is their employee ID.

## 6. Kiosk

- The keypad label is "Enter your employee ID".
- It accepts 5 to 10 digits and shows the digits typed.
- The person presses **Next** explicitly. It never advances by itself.
- The PIN step is unchanged: 6 digits, masked, then **OK**.
- The refusal message stays generic: "Employee ID or PIN not recognised."
- The API's identify schema accepts 5–10 digits.
- Lookups are by the exact value typed. A zero-equivalent of someone's ID is a different string, matches nobody, and is answered with the same generic refusal.

## 7. PIN rule

A PIN must not repeat the employee ID: `trivialPinReason` refuses a PIN that contains the ID, or that is contained in it. This applies to both the administrator-issued and the self-set paths. It generalizes the previous "must not contain the attendance number" rule to IDs longer than the PIN.

## 8. Audit and redaction

- **Audit details.** Assignment and correction audit details record `employeeId` and, for a correction, `previousEmployeeId`. Creation records `employeeId`.
- **Exemption (Owner decision 2026-12-25, §9 item 2).** Audit free-text redaction masks any 9-digit run as a possible SIN. `AuditService` exempts exactly two named fields, `employeeId` and `previousEmployeeId`:
  - only at the top level of the details;
  - only when the value is a string that is a valid employee ID (5–10 digits, not all zeros, nothing else).
  - A 9-digit employee ID in those fields is therefore stored exactly.
  - **Scope and limitation:** the exemption is keyed to these exact field names, not to particular audit events. Today only the three employee ID audit events (creation, assignment, correction) write them. **Reassessment requirement:** any future change that adds an audit event, or details, using the field name `employeeId` or `previousEmployeeId` must reassess this exemption in its review (it must hold only a validated employee ID there); until then no further implementation is needed.
- **What is still redacted, unchanged:**
  - the reason and every other free-text field;
  - any other detail field, including nested fields with the same names;
  - one of the named fields whose value is not a valid ID (grouped or dashed SIN shapes, text around digits, trailing punctuation).
  - The SIN, card, bank, credential and token rules themselves are unchanged. Unit tests (`audit.service.spec.ts`) and an integration test (`employee-id.int-spec.ts`) check both sides, with a synthetic SIN-shaped value typed in a correction reason.
- **What keeps the exact value as well:** the profile-history revision (snapshot fields `employeeId`, `previousEmployeeId`) and the reservation table.
- **Residual risk.** Someone could type a real SIN _as_ an employee ID; it would then be stored as an ID, like any ID. The format rules cannot tell the two apart. The ID is chosen from IOK's own records (§5), and the correction workflow (Owner, with a reason) fixes a wrong entry; the old value stays in the retired reservation, as for every ID.

## 9. Owner decisions on the open questions (2026-12-25) and the remaining operator step

Items 1 to 4 were decided by the Owner on PR #90 (DECISIONS.md, "Employee ID decisions", follow-up decisions). Item 5 is an operator step already covered by the release procedure, not a policy question.

1. **Mandatory for every workforce profile, including volunteers and minors.** `POST /people` requires an ID for every profile. An ID, with or without a PIN, grants no attendance or kiosk eligibility and no permission (§1; `kiosk-authentication.int-spec.ts`). This is also the approved privacy-scope wording (item 7): **IDs exist for all workforce profiles but grant no attendance eligibility.**
2. **SIN redaction: exempt only the named, validated ID fields** (§8). General SIN detection, free-text redaction and other sensitive-data rules are unchanged.
3. **No self-correction, also for an Owner.** Another Owner corrects an Owner's own ID; a user whose account is linked to the profile is refused. Under the single-administrator operating model (DECISIONS.md, "Single-administrator operating model"; O-SA2, 2026-12-25) the sole Owner does not take part in attendance and has **no workforce profile**, so there is no own ID to correct and no new workflow is needed. The prohibition stays procedural for that account: the Owner never creates a profile for themselves (a sole Owner's account cannot be linked to its own profile, so the system could not recognise it as self), and the monthly audit review checks for one (`employee-id.int-spec.ts`: Owner A corrects Owner B; B's own attempt is refused with `403 SELF_ENTRY` and changes nothing).
4. **No all-zero ID** (§1, §3, §4): refused by the database CHECK on both tables, the contracts and API (`400`), the web forms ("5 to 10 digits (0-9), not all zeros") and the kiosk (the generic "Employee ID or PIN not recognised." on **Next**, without reaching the PIN step; the API also refuses it with `400`). Leading zeros otherwise stay allowed.
5. **Role grants on the recreated view (operator step).** Verified on a local merge of this branch with PR #83 (head `d0761fb`; not pushed): PR #83's `scripts/database-roles-rehearsal.sh` passes, and this migration applies as the restricted owner role (the earlier version, which used a temporary table, failed with `permission denied to create temporary tables`).
   - The owner role recreates the view, so PR #83's default privileges give the runtime role `SELECT, INSERT, UPDATE, DELETE` on it. The write grants cannot be used (the view is not updatable) and no error is shown, but the state differs from the roles script's intended `SELECT` only.
   - **Covered by the existing procedure; no new decision.** PR #83's DEPLOYMENT.md §4 runs migrations in the separate run-to-completion `migrate` release job and requires the administrator to re-apply `database-roles.sql` after every migration and record D-14; the re-run converges the view to `SELECT` only. D-14 (with the role-script re-run) is performed after `migrate` completes and the owner-login window is closed, **before the new `api` deployment starts** (Railway checklist, docs PR, §2 step 6 and R11). Verified locally, not in production: after this migration the runtime role holds `DELETE, INSERT, SELECT, UPDATE` on the view, and after the re-run `SELECT` only. If the closing checks were evaluated without the re-run, they would report `role separation check failed (nothing applied): attendance_invariant_violations: has INSERT; … UPDATE; … DELETE`.

## 10. Tests

- **Contracts.** `packages/contracts/src/kiosk.spec.ts`:
  - format;
  - `employeeIdKey`;
  - the PIN repetition rule.
- **API unit.** `apps/api/src/audit/audit.service.spec.ts`: the redaction exemption (named, validated fields only; reasons, other fields, nested fields and invalid values still masked).
- **Backup and restore.** `scripts/backup-restore-rehearsal.sh` requires `attendance_number_reservations_zero_key` among the restored unique indexes.
- **API integration.** `apps/api/test/employee-id.int-spec.ts`:
  - required, format (all-zero refused) and leading zeros;
  - exact and zero-equivalent search;
  - a 9-digit ID, audited intact in the named fields, while a SIN-shaped number in the correction reason is masked;
  - a taken or zero-equivalent ID refused, with nothing created;
  - concurrent same and zero-equivalent IDs, where exactly one wins;
  - kept across work changes, deactivation and reactivation;
  - Owner-only correction: reason, audit, history, retired IDs never reused, the same ID refused, attendance still attributed;
  - remediation;
  - self-refusal: Owner A corrects Owner B; B's own attempt is refused and changes nothing;
  - hidden minors.
- **API integration.** `kiosk-authentication.int-spec.ts`:
  - PIN operations never change the ID;
  - the old route returns 404;
  - an ID without a PIN is not kiosk-usable;
  - an ID with a PIN grants no eligibility and no permission (an adult and a minor volunteer, each with a linked account);
  - an all-zero ID is refused with `400`.
- **API integration.** `kiosk-concurrency.int-spec.ts`:
  - concurrent assignment to legacy Persons;
  - an Owner correction racing identification of the same Person, in both orders, with no deadlock, no 5xx and one consistent outcome.
- **Migration.** `apps/api/test/employee-id-migration.int-spec.ts`:
  - existing data preserved (fingerprint);
  - types;
  - collisions, bad values and all-zero values refused by the database (CHECK on both tables);
  - an existing all-zero number makes the migration fail loudly, changing nothing;
  - the previous migration is read from the migrations directory;
  - append-only;
  - idempotent redeploy.
- **End-to-end, `workforce.e2e.ts`:**
  - creation with an ID typed with a leading zero;
  - the directory column;
  - exact and zero-equivalent search, with no partial match;
  - a zero-equivalent refused;
  - an all-zero ID refused by the form;
  - Owner correction.
- **End-to-end, `kiosk.e2e.ts`:** sign-in with a **7-digit** employee ID and an explicit Next; an all-zero ID gets the generic message and never reaches the PIN step.
- **End-to-end, `kiosk-admin.e2e.ts`:** the ID shown read-only, and no ID operations on the PIN screen.
