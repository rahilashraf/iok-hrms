# Employee ID (ID-1 to ID-5)

Decisions: DECISIONS.md, "Employee ID decisions ID-1 to ID-5" (Owner, 2026-12-25). Authorization: OPEN-DECISIONS.md §0an. This closes MVP open question E9.

## 1. What the employee ID is

- **One identifier (ID-1).** The attendance number becomes the Person's permanent employee ID. The value is stored in the existing columns `attendance_identities.attendance_number` and `attendance_number_reservations.attendance_number`. There is no second identifier. The kiosk wire field is still named `attendanceNumber` (`POST /kiosk/identify`, `GET /attendance/identities`); it carries the employee ID.
- **Format.** 5 to 10 digits (0–9), stored as `VARCHAR(10)`. The value is kept exactly as entered, leading zeros included.
- **Leading zeros (ID-4).** Two IDs that differ only by leading zeros are the same ID: `01234`, `001234` and `1234` cannot coexist. The representation entered first is the one kept.
- **Manual (ID-5).** The ID is entered when the profile is created. `POST /people` requires `employeeId`. The system never generates one.
- **Permanent.** An ID is never reused: not by another Person, not by the same Person, and not after it is retired. This includes its zero-equivalents.
- **Not affected by PINs.** PIN issue, reset, suspension, restoration and unlock never change the ID.
- **Not affected by work changes.** The ID is kept across engagement and assignment changes, deactivation and reactivation.
- **Not eligibility.** An ID gives no kiosk access by itself. A PIN is still needed, plus the existing assignment and policy eligibility. Attendance eligibility is unchanged.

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
- `403 SELF_ENTRY` (audited, `where: 'self_employee_id'`): assigning or correcting one's own ID.
- `409 CONFLICT`: a stale `version`, or a correction to the same ID.
- `400 VALIDATION_FAILED`: a bad format, or a missing reason.
- `404`: the Person is hidden from the caller, as for every Person route (age-protected Persons without `workforce.read_minors`).

The previous `POST /attendance/identities/:personId/number` route, which assigned a random or chosen number, is **removed**. PIN managers (`attendance.manage_pins`) no longer assign IDs.

## 3. Enforcement in the database

Migration `20261226120000_employee_id`:

- **Column types.** Both `attendance_number` columns change from `CHAR(5)` to `VARCHAR(10)`.
- **CHECK.** `~ '^[0-9]{5,10}$'` on both columns.
- **Zero-equivalence.** A unique expression index on the reservation table: `attendance_number_reservations_zero_key` on `ltrim(attendance_number, '0')`. Because every ID ever given has a permanent reservation row, a retired ID and its zero-equivalents are refused too.
- **Unchanged guards:**
  - the reservation table is append-only; the only permitted change is setting `retired_at` once;
  - one live reservation per Person;
  - the identity row must reference the Person's live reservation (composite FK plus trigger);
  - `attendance_identities.attendance_number` is unique.
- **Concurrency.** Creation and correction insert the reservation with `INSERT … ON CONFLICT DO NOTHING RETURNING`. Two concurrent requests for the same ID, or for zero-equivalent IDs, wait on the unique index, and exactly one wins. There is no read-then-insert check.
- **Atomicity.** The profile, its protected details, the reservation and the identity row (with no PIN) are created in one transaction. An unavailable ID rolls back the whole profile.
- **Correction.** In one transaction under the Person row lock and the identity row lock:
  1. retire the current reservation;
  2. reserve the new ID;
  3. update the identity row (its version is bumped);
  4. delete open kiosk interaction tokens.

  The PIN hash, suspension and lockouts stay as they are. The person signs in with the new ID and the same PIN.

- **History.**
  - Every attendance table is keyed by `person_id`, never by the ID. A correction therefore changes no historical attribution. The migration test and the integration tests check that only the two identity tables carry the column.
  - `kiosk_auth_attempts` stores an HMAC of the number typed, keyed by the pepper, together with the Person; it is not rewritten.

## 4. Migration of existing data

- Existing 5-digit numbers, live and retired, are kept unchanged. Varchar keeps their leading zeros.
- PIN hashes, suspension, lockouts, versions and every attendance record are untouched. The migration test checks a fingerprint before and after.
- **Fails loudly.** The migration raises an exception, and changes nothing, if:
  - existing values would collide once leading zeros are removed. This is impossible with the fixed 5-digit format, but it is checked;
  - any existing value is not 5 digits.
- The `attendance_invariant_violations` view depends on the column. It is dropped and recreated from its own saved definition in the same transaction, so its body is unchanged; only the type casts in the K2/K3 rows differ. Grants on the recreated view come from the schema's default privileges.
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

- **Audit details.** Assignment and correction audit details record `employeeId` and, for a correction, `previousEmployeeId`.
- **Redaction.** Audit free-text redaction masks any 9-digit run as a possible SIN (`[REDACTED]`). A **9-digit** employee ID is therefore masked in audit details.
- **What keeps the exact value:**
  - the profile-history revision (snapshot fields `employeeId`, `previousEmployeeId`);
  - the reservation table.
- **Redaction not weakened.** The redaction was not weakened. See §9 Q2.

## 9. Open questions for the Owner (not decided in this PR)

1. **Mandatory for every Person category?**
   - `POST /people` requires an ID for every profile, including volunteers and age-protected Persons (minors), because ID-5 says "assigned at profile creation".
   - Whether volunteers or minors who never use a kiosk should be exempt is not decided here.
   - The current behaviour is the conservative reading. Attendance eligibility is unchanged either way.
2. **9-digit IDs and SIN redaction.** Should 9-digit IDs be disallowed, so that a SIN can never be entered as an employee ID and no ID is ever masked in audit details?
3. **Sole Owner correcting their own ID.** The self-administration rule refuses this, so a second Owner would be needed. Acceptable?
4. **Role grants on the recreated view.** These come from default privileges. Once the runtime-role script (PR #83) is on `main`, its grant list must include `attendance_invariant_violations` again, if it does not already.

## 10. Tests

- **Contracts.** `packages/contracts/src/kiosk.spec.ts`:
  - format;
  - `employeeIdKey`;
  - the PIN repetition rule.
- **API integration.** `apps/api/test/employee-id.int-spec.ts`:
  - required, format and leading zeros;
  - exact and zero-equivalent search;
  - a 9-digit ID;
  - a taken or zero-equivalent ID refused, with nothing created;
  - concurrent same and zero-equivalent IDs, where exactly one wins;
  - kept across work changes, deactivation and reactivation;
  - Owner-only correction: reason, audit, history, retired IDs never reused, the same ID refused, attendance still attributed;
  - remediation;
  - self-refusal;
  - hidden minors.
- **API integration.** `kiosk-authentication.int-spec.ts`:
  - PIN operations never change the ID;
  - the old route returns 404;
  - an ID without a PIN is not kiosk-usable.
- **API integration.** `kiosk-concurrency.int-spec.ts`: concurrent assignment to legacy Persons.
- **Migration.** `apps/api/test/employee-id-migration.int-spec.ts`:
  - existing data preserved (fingerprint);
  - types;
  - collisions and bad values refused by the database;
  - append-only;
  - idempotent redeploy.
- **End-to-end, `workforce.e2e.ts`:**
  - creation with an ID typed with a leading zero;
  - the directory column;
  - exact and zero-equivalent search, with no partial match;
  - a zero-equivalent refused;
  - Owner correction.
- **End-to-end, `kiosk.e2e.ts`:** sign-in with a **7-digit** employee ID and an explicit Next.
- **End-to-end, `kiosk-admin.e2e.ts`:** the ID shown read-only, and no ID operations on the PIN screen.
