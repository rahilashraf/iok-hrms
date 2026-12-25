# Manual UI testing on the MacBook (local UAT stack)

**What this is.** A private copy of IOK-HRMS that runs only on the Owner's MacBook, filled with
synthetic people and accounts, for testing every screen by hand before December 31. It is not a
deployment, uses no paid service and no real employee data, and is reachable only from the Mac
itself (`localhost`).

**What it never touches.** Your existing work stays exactly as it is:

| Kept as is                                                | UAT uses instead                                            |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| `~/iok-hrms`, `~/iok-perf` and their results              | its own clone in `~/iok-uat/iok-hrms`                       |
| Docker containers such as `iok-perf-pg` and their volumes | container `iok-uat-pg`, volume `iok-uat-pgdata`             |
| ports 5432 (local dev), 5439 (performance), 3000/3001     | 5441 (database), 3201 (API), 3200 (web), all on `127.0.0.1` |

The script `scripts/uat/uat.sh` refuses any other container, volume or folder name, labels what it
creates (`org.iok.uat=1`) and checks that label before stopping or deleting anything.

## 1. Start (one block, copy and paste into Terminal)

Before you start: Docker Desktop is running, and `node -v` prints `v24.x` (if not: `nvm use 24`).
Replace `UAT_COMMIT` with the commit given to you with these instructions. The first run takes
about 5–10 minutes (download, install and build); later starts take seconds.

```bash
UAT_COMMIT=PASTE_THE_COMMIT_HERE
mkdir -p ~/iok-uat && chmod 700 ~/iok-uat \
  && { [ -d ~/iok-uat/iok-hrms ] || git clone https://github.com/rahilashraf/iok-hrms.git ~/iok-uat/iok-hrms; } \
  && cd ~/iok-uat/iok-hrms && git fetch origin tools/manual-uat-stack \
  && git checkout --detach "$UAT_COMMIT" && test "$(git rev-parse HEAD)" = "$UAT_COMMIT" \
  && bash scripts/uat/uat.sh start --expect-commit "$UAT_COMMIT"
```

What it does, in order (it stops at the first problem and says why):

1. checks Docker, Node 24 (native arm64) and pnpm (`corepack enable` if pnpm is missing);
2. creates `~/iok-uat/api.env` with new random local secrets (first run only, mode 600, never
   committed): database password, MFA encryption key, kiosk PIN pepper;
3. creates or restarts the `iok-uat-pg` container (`postgres:17-alpine`, native arm64) with its
   own volume, bound to `127.0.0.1:5441` only;
4. installs and builds the pinned commit (only when the commit changed);
5. applies the database migrations, guarded so they can only reach the local `iok_hrms_uat_test`
   database;
6. starts the API (`127.0.0.1:3201`) in the background;
7. **first run only:** creates the synthetic organization through the real API (section 3) and
   writes all passwords, MFA keys and kiosk PINs to `~/iok-uat/credentials.txt` (mode 600);
8. starts the web app (production build) on `127.0.0.1:3200`;
9. prints the addresses and, on the first run, the credentials.

Logs are in `~/iok-uat/logs` (`api.log`, `web.log`, `build.log`, `migrate.log`).

**Addresses (this Mac only):**

- Web app: <http://localhost:3200/login>
- Kiosk: <http://localhost:3200/kiosk>
- Credentials: `~/iok-uat/credentials.txt`

## 2. Everyday commands

Stop (the data is kept):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh stop
```

Start again later (no reseeding; everything you entered is still there):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh start
```

What is running:

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh status
```

Show the credentials again:

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh credentials
```

The current 6-digit code of an account whose MFA the seed set up (instead of a phone):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh code uat.owner@example.test
```

Sample attendance for the review screens (from the day the attendance policy starts; see 3.3):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh activity
```

Start over with fresh synthetic data (asks you to type `reseed`; deletes all UAT data only):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh reseed
```

Remove everything UAT when testing is finished (asks you to type `delete`; removes only the
`iok-uat-pg` container, the `iok-uat-pgdata` volume and `~/iok-uat`):

```bash
bash ~/iok-uat/iok-hrms/scripts/uat/uat.sh reset
```

After a restart of the Mac or of Docker Desktop, just run the start command again.

## 3. The synthetic data

Created through the real API (every validation, permission and audit rule applies), except the
first Owner, which is created by the official `bootstrap-owner` command exactly as on a new
installation. Names are invented; emails end in `example.test`; nothing is real.

### 3.1 Accounts

| Account                       | Role                                                      | MFA                                                   |
| ----------------------------- | --------------------------------------------------------- | ----------------------------------------------------- |
| `uat.owner@example.test`      | Owner                                                     | set up by the seed (key in the credentials file)      |
| `uat.admin@example.test`      | Administrator                                             | **not** set up: you enrol at first sign-in            |
| `uat.payroll@example.test`    | Payroll Staff                                             | set up by the seed                                    |
| `fatima.ali@example.test`     | Employee + "Program Manager (UAT)" for IOK Islamic School | set up by the seed                                    |
| `zainab.hussain@example.test` | Employee + "Program Manager (UAT)" for IOK Masjid         | set up by the seed                                    |
| Yusuf, Maryam, Khadija, Bilal | Employee (self-service), linked to their Person           | optional, not set up                                  |
| `omar.farouk@example.test`    | Employee, invitation **not yet activated**                | the activation link is in the credentials file (72 h) |

**MFA.** The Owner role requires MFA. The seed completes the real enrollment for the accounts
marked above and stores each setup key in the credentials file. Add them to Google Authenticator
(**+**, **Enter a setup key**, Time based), or print the current code with the `code` command.
The Administrator is left un-enrolled on purpose, so you can test the enrollment screens with
your own phone. A code can be used only once: if a code is refused right after the `activity` or
`code` command used it, wait for the next one (30 seconds).

"Program Manager (UAT)" is a synthetic custom role created by the seed (custom roles are
documented, not built in): the documented Program Manager permissions plus schedules
(read, manage, publish) and attendance (read, manage, approve), granted for one Program only.

### 3.2 Organization, people and schedules

- Programs: **IOK Islamic School**, **IOK Masjid**, **Weekend School**. Positions: Teacher,
  Teaching Assistant, Office Administrator, Caretaker, Masjid Administrator. Work locations:
  "Main Campus (synthetic)" and "Masjid Building (synthetic)". (No departments: decision P35.)
- 12 adult employees with engagements and assignments, including Yusuf Haddad (teacher in two
  Programs), Bilal Chaudhry (supply teacher: supply-pool assignment, casual), and part-time staff
  (Khadija, Sulaiman, Ibrahim, Aisha). Every employee has an attendance number and a random kiosk
  PIN (credentials file).
- Duties for this week and next week, published, except next weekend's Weekend School duties,
  left as a draft so you can publish them yourself.
- Two TIMED attendance policies with **synthetic** values (5-minute grace, unpaid breaks; marked
  "UAT synthetic values"; not an IOK decision): the organization default and a Weekend School
  override.
- Two kiosk devices waiting to be set up (enrollment codes expire after 15 minutes; make a new one
  on the device page, step 8.1).

### 3.3 Attendance: why the kiosk says "not recognised" on the first day

The API accepts attendance policies **from tomorrow at the earliest** (approved decision P4-D34),
and the kiosk refuses everyone who has no policy in force (fail closed). So on the day you seed,
every correct PIN gets "Number or PIN not recognised." That is the designed behaviour, and test
8.3 checks it. From 00:00 (Toronto time) the next day:

- the kiosk works for everyone on duty;
- `uat.sh activity` records realistic attendance for the previous days the policy covered (up to
  3), as authorized manual entries by the Owner: one late arrival, one early departure, one early
  arrival, one missing clock-out with the employee's correction request, and open sessions this
  morning. It records each day once.

Nothing is back-dated around the rule; past attendance before the policy start cannot exist.

## 4. Kiosk on the Mac

- Use Chrome. Open <http://localhost:3200/kiosk> in a **separate Chrome profile** (or another
  browser) from your admin session, so the tablet and the office stay apart. `localhost` is a
  secure context, so the kiosk's device key (WebCrypto, stored in the browser) works over plain
  http here.
- The device key lives in that browser profile. Clearing its site data "un-enrols" the kiosk;
  make a new enrollment code to set it up again.
- **Tablets cannot be used with this setup**: it is reachable only from the Mac itself. The
  Samsung tablets are tested later against the HTTPS deployment, after separate authorization.

## 5. Walkthrough

Work through the sections in order; each step says what you should see. Sections marked
**[Dec 31]** matter most for the first release. Report anything unexpected with the template in
section 6. Times are Toronto time.

### 5.1 Authentication

1. Open the web app and sign in as the Owner with the password from the credentials file. Expect
   a request for a 6-digit code; enter it from your authenticator (or the `code` command). Expect
   the dashboard with "UAT Owner" at the top right.
2. Open the account menu (top right) and **Sign out**. Expect the sign-in page with a signed-out
   message. Going back with the browser does not show the app.
3. Enter a wrong password once. Expect a generic error that does not say whether the email
   exists.
4. Sign in as the **Administrator**. Expect "Two-step verification is required for your
   account". Choose **Set up Google Authenticator**, scan the QR code with your phone, enter the
   code, store the 10 recovery codes, tick the box and continue. Expect the dashboard.
5. Open the **activation link** for Omar Farouk from the credentials file (in a private window).
   Choose a password; a weak one (for example `password1234`) must be refused with an
   explanation. Then sign in as Omar. Expect the employee dashboard without administration menus.
6. As the Owner: **Users** > Maryam Siddiqui > issue a **password reset**. Expect a one-time link
   shown once. Open it in a private window, set a new password, sign in as Maryam with it.

### 5.2 User management

1. **Invitations** > Invite user: a synthetic name and an `@example.test` email, role Employee.
   Expect a one-time activation link (no email is sent) and the invitation listed as pending.
2. **Users** > Bilal Chaudhry: assign the Administrator role, then revoke it. Expect each change
   to ask for confirmation and appear in his details.
3. Deactivate the account you invited in step 1 (after activating it). Expect it can no longer
   sign in; reactivate it.
4. **Roles & Permissions**: open "Program Manager (UAT)". Expect its permissions and that it is
   granted for one Program. Built-in roles cannot be edited.
5. **Audit Log**: expect your changes above, with time and actor.

### 5.3 Employee profiles

1. **Directory**: expect 12 people; search "Haddad".
2. Open Yusuf Haddad: expect one Person with **two assignments** (IOK Islamic School and Weekend
   School), not two people.
3. Open Bilal Chaudhry: expect a supply-pool assignment and the casual category.
4. Add a work phone to a person, then correct a name with a reason. Expect the change history.
5. Try to create a Person who already exists (same name). Expect a possible-duplicate warning.

### 5.4 Organization management

1. **Organization**: expect "Institute of Knowledge Foundation"; the legal name and time zone
   cannot be edited here.
2. **Programs**: expect the three Programs. Create a test Program, link it to a work location,
   then deactivate it. A Program in use (with assignments or grants) must refuse deactivation and
   say why.
3. **Positions** and **Work Locations**: add one of each; check that names must be unique.

### 5.5 Scheduling [Dec 31]

1. **Calendar**: expect this week's and next week's duties per Program; switch Programs.
2. Add a duty for Layla Mansour next week; expect it as a draft (not yet published).
3. Create an overlapping duty for Yusuf at the same time in Weekend School. Expect a conflict
   warning.
4. **Publication Centre**: choose Weekend School and next week. Expect a preview listing the draft
   duties (and your new ones) with warnings, then **publish**. Expect them published.
5. **Coverage Board** and **Overlaps**: expect each page to load and explain what it shows.
6. Sign in as Maryam: **My Schedule** shows her School days only.

### 5.6 Attendance policies [Dec 31]

1. **Policies**: expect the two "UAT synthetic values" policies. Open one: expect its revision,
   rules and the date it takes effect.
2. **Policies** > Effective policy: pick Yusuf's Weekend School assignment and a date from the
   policy start. Expect the Weekend School policy (Program override), and the staff policy for
   his School assignment.
3. Create a new policy effective **today**. Expect a refusal (policies take effect tomorrow at
   the earliest). Effective tomorrow: accepted.
4. Revise a policy and preview a **recalculation** for a past date (only after attendance
   exists). Expect a preview with counts before anything is committed.

### 5.7 Kiosk administration [Dec 31]

1. **Kiosks**: expect two devices "waiting for setup".
2. Open "School entrance tablet (UAT)" > **New enrollment code** (give a reason). Expect a code
   shown once, valid for 15 minutes.
3. **Kiosk PINs**: find Layla Mansour; expect her attendance number. Reset her PIN: expect a new
   random PIN shown once. Update the credentials note for yourself.
4. Suspend a device, then resume it. Later (5.11) revoke the second device.

### 5.8 Clock-in and clock-out at /kiosk [Dec 31]

1. In the kiosk browser profile open <http://localhost:3200/kiosk>. Expect "Set up this
   attendance kiosk". Enter the code from 5.7. Expect the number pad.
2. **Day of seeding:** enter Layla's number and PIN. Expect "Number or PIN not recognised."
   (no policy yet, section 3.3). The same message for a wrong PIN: the kiosk never says why.
3. **From the policy start:** enter the number and PIN of someone on duty now. Expect "Is this
   you?" with their name; confirm; **Clock in**. Expect "Clocked in at HH:MM" and a return to the
   pad after a few seconds.
4. Same person again: expect break and clock-out options, never a second clock-in. Start a break,
   end it, then **Clock out**.
5. Clock in a second person and leave them clocked in (it becomes a missing clock-out after the
   16-hour maximum).
6. After about a minute, as the Owner: **Daily attendance** shows both people, with times and
   status.

### 5.9 Corrections [Dec 31]

1. After `uat.sh activity` (from the day after the policy start), sign in as the employee named
   in its output: **My Attendance** > choose the day > **Something's wrong**. Expect the open
   request the script filed; file another one (for example a wrong clock-in time).
2. As Fatima (School Program Manager) or the Owner: **Correction requests**. Expect the requests.
   Reject one with a reason; accept the missing clock-out. Expect the day to be recalculated and
   the missing clock-out exception resolved.
3. **Exceptions**: expect a late arrival, an early departure and unscheduled time. Resolve one
   with a reason.

### 5.10 Timesheets and approvals [Dec 31]

1. **Timesheets**: choose IOK Islamic School and this week. Expect one row per person with totals
   (unpaid breaks deducted once).
2. Open one person's timesheet: expect each day, sessions and totals.
3. **Approvals**: approve a "Calculated" day. Expect it to show as approved and settled. A day
   with an open blocking exception or a missing clock-out cannot be approved until it is
   resolved.
4. Sign in as an employee: **My Attendance** > **My timesheet** shows only their own time.

### 5.11 Role-based permissions [Dec 31]

| Signed in as    | Must see / do                                                   | Must NOT see / do                                                          |
| --------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Owner           | everything, including the Audit Log and roles                   | (nothing hidden)                                                           |
| Administrator   | users, invitations, organization, people, schedules, attendance | Audit Log, define roles, pay                                               |
| Payroll Staff   | Directory and people (read only)                                | Users, editing people, approving anything                                  |
| Fatima (School) | School schedules and attendance; approve School days            | Masjid or Weekend people; **approve her own day** (refused: self-approval) |
| Zainab (Masjid) | Masjid schedules and attendance                                 | School people                                                              |
| Employee        | own record, schedule, attendance, timesheet, kiosk PIN          | other people, administration menus                                         |

1. For each row, sign in and check both columns. A hidden page must say "You don't have access
   to this page", never show data.
2. As Fatima, open **Approvals** for a day she worked herself. Expect her own day not to be
   approvable (self-approval refused), while Layla's is.
3. As Payroll Staff, open a person: expect no edit buttons.
4. As the Owner, revoke the second kiosk device; in a kiosk profile enrolled to it, expect "This
   device is not registered for attendance".

## 6. Reporting an issue

Copy this for each issue:

```text
Screen / URL:
Signed in as (account):
Steps:
  1.
  2.
Expected:
Actual:
Severity: Blocker for Dec 31 / Major / Minor / Cosmetic
Screenshot: attached (no real personal data)
Time it happened (Toronto):
```

Severity guide: **Blocker** stops a Dec 31 workflow (sign-in, kiosk, approvals, timesheets);
**Major** is wrong data or a misleading screen with a workaround; **Minor** is awkward but usable;
**Cosmetic** is visual only. If the API log helps, attach the matching lines of
`~/iok-uat/logs/api.log` (it contains no passwords or PINs).

## 7. Safety notes

- Everything is synthetic. Never type real employee details, real passwords or real PINs here.
- The credentials file, `api.env` and the browser's kiosk key are local test secrets: keep them
  on the Mac; do not paste them into chat or email.
- Nothing here deploys, provisions Railway or spends money. The services listen on `127.0.0.1`
  only, so other devices on your network cannot reach them.
