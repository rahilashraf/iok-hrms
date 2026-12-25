import { randomInt } from 'node:crypto';
import {
  createAccount,
  db,
  enrollViaApi,
  loginViaApi,
  signedInAccount,
  tag,
  TestAuthenticator,
  nextEmployeeId,
} from './fixtures';
import { addDays, call, customRole, insertGrant, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Phase 4.8 F5 kiosk and PIN administration screens. Only synthetic
 * people, accounts, devices and server-generated PINs and codes (never a fixed PIN or code in
 * source). IOK is one organization, so "cross-organization" privacy is covered as cross-program
 * and age-protection privacy.
 *
 * People (all with current assignments):
 * - `target` (Program A): the main PIN subject.
 * - `multi` (Programs A and B): a Program A PIN administrator cannot change this PIN (a kiosk PIN
 *   works for every program, 4.2-Q3).
 * - `minor` (KNOWN_MINOR, Program A): age-protected; hidden without `workforce.read_minors`.
 * - `self` (Program A): linked to `pinAdmin`, who may never manage their own PIN.
 * - `outside` (Program B): outside the Program A administrator's scope.
 *
 * Accounts (MFA enrolled unless noted):
 * - `kioskAdmin`: ORGANIZATION kiosks.manage and organization.read.
 * - `pinAdmin`: PROGRAM A attendance.manage_pins, attendance.read, workforce.read; linked to
 *   `self`.
 * - `reader`: ORGANIZATION attendance.read and workforce.read (no kiosk or PIN authority).
 * - `revocable`: as `kioskAdmin`, with a grant the tests revoke mid-session.
 * - `passwordOnly`: signed in without MFA, then granted the kiosk role (MFA then required).
 */
export interface Person {
  readonly id: string;
  readonly name: string;
  readonly family: string;
  /** Given at profile creation (ID-5); the kiosk identifier (ID-1). */
  readonly employeeId: string;
}

export interface KioskAdminWorld {
  readonly owner: Signed;
  readonly kioskAdmin: Signed;
  readonly pinAdmin: Signed;
  readonly reader: Signed;
  readonly revocable: Signed & { readonly grantId: string };
  readonly passwordOnly: Signed;
  readonly location: { readonly id: string; readonly name: string };
  readonly programs: { readonly a: string; readonly b: string };
  readonly people: {
    readonly target: Person;
    readonly multi: Person;
    readonly minor: Person;
    readonly self: Person;
    readonly outside: Person;
  };
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function signedOrg(label: string, roleId: string): Promise<Signed & { grantId: string }> {
  const account = await createAccount([], { displayName: `${label} ${tag()}` });
  const grantId = await insertGrant(account.id, roleId, 'ORGANIZATION', null);
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
    grantId,
  };
}

export async function buildKioskAdminWorld(): Promise<KioskAdminWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `F5 Owner ${tag()}` });
  const a = await call<{ id: string }>(owner, 'POST', '/organization/programs', {
    name: `Synthetic F5 School ${tag()}`,
  });
  const b = await call<{ id: string }>(owner, 'POST', '/organization/programs', {
    name: `Synthetic F5 Masjid ${tag()}`,
  });
  const position = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `F5 Staff ${tag()}`,
  });
  const locationName = `Synthetic F5 Entrance ${tag()}`;
  const location = await call<{ id: string }>(owner, 'POST', '/organization/work-locations', {
    name: locationName,
  });

  const person = async (
    given: string,
    programs: readonly string[],
    ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ): Promise<Person> => {
    const family = `Kad${letters()}`;
    const employeeId = await nextEmployeeId();
    const p = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId,
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory,
    });
    const engagement = await call<{ id: string }>(owner, 'POST', `/people/${p.id}/engagements`, {
      kind: ageCategory === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: addDays(today, -120),
    });
    for (const programId of programs) {
      await call(owner, 'POST', `/engagements/${engagement.id}/assignments`, {
        positionId: position.id,
        programId,
        startDate: addDays(today, -90),
      });
    }
    return { id: p.id, name: `${given} ${family}`, family, employeeId };
  };
  const people = {
    target: await person('Pintarget', [a.id]),
    multi: await person('Pinmulti', [a.id, b.id]),
    minor: await person('Pinminor', [a.id], 'KNOWN_MINOR'),
    self: await person('Pinself', [a.id]),
    outside: await person('Pinoutside', [b.id]),
  };

  const kioskRole = await customRole(
    'Kiosk administrator',
    ['kiosks.manage', 'organization.read'],
    ['ORGANIZATION'],
  );
  const pinRole = await customRole(
    'Program PIN administrator',
    ['attendance.manage_pins', 'attendance.read', 'workforce.read'],
    ['PROGRAM'],
  );
  const readerRole = await customRole(
    'Attendance reader',
    ['attendance.read', 'workforce.read'],
    ['ORGANIZATION'],
  );
  const kioskAdmin = await signedOrg('Kiosk Admin', kioskRole);
  const revocable = await signedOrg('Revocable Kiosk Admin', kioskRole);
  const reader = await signedOrg('Attendance Reader', readerRole);
  // Linked through the API (audited link history): a link written directly in the database
  // cannot be verified, and the API then refuses every PIN change by the account (fail closed).
  const pinAccount = await createAccount([], { displayName: `PIN Admin ${tag()}` });
  const selfVersion = await call<{ version: number }>(owner, 'GET', `/people/${people.self.id}`);
  const userVersion = await call<{ version: number }>(owner, 'GET', `/users/${pinAccount.id}`);
  await call(owner, 'POST', `/people/${people.self.id}/account-link`, {
    userId: pinAccount.id,
    personVersion: selfVersion.version,
    userVersion: userVersion.version,
    reason: 'Identity confirmed in person (synthetic)',
  });
  await insertGrant(pinAccount.id, pinRole, 'PROGRAM', a.id);
  const pinEnrolled = await enrollViaApi(pinAccount);
  const pinAdmin: Signed = {
    account: pinAccount,
    session: pinEnrolled.session,
    phone: new TestAuthenticator(pinEnrolled.secret),
    cookieValue: pinEnrolled.session.cookie.replace(/^iok_session=/, ''),
  };

  // Signed in with a password only (no role yet, so no MFA was asked), then made a kiosk
  // administrator: the API then requires MFA for every request of this session.
  const passwordAccount = await createAccount([], { displayName: `Password Only ${tag()}` });
  const passwordSession = await loginViaApi(passwordAccount);
  await insertGrant(passwordAccount.id, kioskRole, 'ORGANIZATION', null);
  const passwordOnly: Signed = {
    account: passwordAccount,
    session: passwordSession,
    cookieValue: passwordSession.cookie.replace(/^iok_session=/, ''),
  };

  return {
    owner,
    kioskAdmin,
    pinAdmin,
    reader,
    revocable,
    passwordOnly,
    location: { id: location.id, name: locationName },
    programs: { a: a.id, b: b.id },
    people,
  };
}

/** Audit rows of one action for one subject (counts the changes the API actually made). */
export async function auditCount(action: string, subjectId: string): Promise<number> {
  const r = await db().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM audit_events WHERE action = $1 AND subject_id = $2',
    [action, subjectId],
  );
  return r.rows[0]?.n ?? 0;
}

/** A temporary Person-wide lockout (fixture; the identity guard still validates the row). */
export async function lockIdentity(personId: string): Promise<void> {
  await db().query(
    `UPDATE attendance_identities SET locked_until = now() + interval '10 minutes', lock_level = 1
     WHERE person_id = $1`,
    [personId],
  );
}
