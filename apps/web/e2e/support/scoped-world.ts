import { randomInt, randomUUID } from 'node:crypto';
import { API_ORIGIN, WEB_ORIGIN } from '../env';
import {
  createAccount,
  DESKTOP_AGENT,
  db,
  enrollViaApi,
  grantCustomPermissions,
  loginViaApi,
  signedInAccount,
  tag,
  TestAuthenticator,
  nextEmployeeId,
} from './fixtures';

/**
 * Synthetic world for the Batch 2.9 supervision and scoped-access frontend tests. Data is
 * created through the real API (people, work, supervision, oversight); roles and scoped grants
 * are inserted as fixtures (the database triggers still validate every scope anchor). Only
 * synthetic names and example.test addresses.
 */

export interface Session {
  readonly cookie: string;
  readonly csrf: string;
}

export interface Signed {
  readonly account: { id: string; email: string; password: string; displayName: string };
  readonly session: Session;
  readonly cookieValue: string;
  readonly phone?: TestAuthenticator;
}

/** Call the API as a signed-in account; `key` adds an Idempotency-Key. */
export async function call<T = Record<string, unknown>>(
  who: { session: Session },
  method: string,
  path: string,
  body?: unknown,
  options: { key?: boolean; expected?: number[] } = {},
): Promise<T> {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: WEB_ORIGIN,
    'user-agent': DESKTOP_AGENT,
    cookie: who.session.cookie,
    'x-csrf-token': who.session.csrf,
  });
  if (options.key) headers.set('idempotency-key', randomUUID());
  const res = await fetch(`${API_ORIGIN}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const expected = options.expected ?? [200, 201];
  if (!expected.includes(res.status)) {
    throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function letters(n = 7): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

/** A custom role with exactly these permissions, grantable at these scopes. */
export async function customRole(
  name: string,
  permissions: readonly string[],
  scopes: readonly string[],
): Promise<string> {
  const id = randomUUID();
  await db().query(
    `INSERT INTO roles (id, name, kind, grantable_scopes) VALUES ($1, $2, 'CUSTOM', $3::scope_type[])`,
    [id, `${name} ${tag()}`, scopes],
  );
  for (const permission of permissions) {
    await db().query(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1, $2)`, [
      id,
      permission,
    ]);
  }
  return id;
}

/** Link an account to a Person (fixture; the link guard still validates it). */
export async function link(userId: string, personId: string): Promise<void> {
  await db().query(`UPDATE users SET person_id = $2 WHERE id = $1`, [userId, personId]);
}

export async function insertGrant(
  userId: string,
  roleId: string,
  scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE' | 'ORGANIZATION',
  scopeId: string | null,
  options: { validUntil?: string } = {},
): Promise<string> {
  const id = randomUUID();
  await db().query(
    `INSERT INTO user_role_grants (id, user_id, role_id, scope_type, scope_id, valid_from, granted_at, valid_until)
     VALUES ($1, $2, $3, $4::scope_type, $5, now() - interval '1 day', now() - interval '1 day', $6)`,
    [id, userId, roleId, scopeType, scopeId, options.validUntil ?? null],
  );
  return id;
}

/**
 * An account holding only unit-scope grants (PROGRAM or ASSIGNED_PEOPLE), optionally linked to
 * a Person first, signed in through the real MFA enrollment (unit grants require MFA).
 */
export async function scopedAccount(
  displayName: string,
  grants: readonly { roleId: string; scopeType: 'PROGRAM' | 'ASSIGNED_PEOPLE'; scopeId: string }[],
  linkTo: string | null = null,
): Promise<Signed> {
  const account = await createAccount([], { displayName: `${displayName} ${tag()}` });
  if (linkTo) await link(account.id, linkTo);
  for (const g of grants) await insertGrant(account.id, g.roleId, g.scopeType, g.scopeId);
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
}

export interface ScopedWorld {
  owner: Signed;
  admin: Signed;
  safeguarding: Signed;
  payroll: Signed;
  schoolManager: Signed;
  weekendManager: Signed;
  supervisor: Signed;
  employee: Signed;
  programs: { school: { id: string; name: string }; weekend: { id: string; name: string } };
  positions: { teacher: string; helper: string };
  roles: { programManager: string; supervisor: string };
  people: Record<
    'T' | 'S' | 'W' | 'G' | 'Q' | 'M' | 'F' | 'C',
    { id: string; name: string; assignments: Record<string, string> }
  >;
}

/**
 * - T: School teacher and Weekend helper (two programs, one person); S supervises T's School
 *   assignment (PRIMARY), W (Weekend only) supervises T's Weekend assignment (PRIMARY).
 * - G: Weekend helper, generally supervised by Q (School). Q's account holds ASSIGNED_PEOPLE.
 * - M: age-protected (minor) School helper. F: upcoming School teacher (A11).
 * - C: Weekend helper, no access of their own (for oversight designations).
 */
export async function buildScopedWorld(): Promise<ScopedWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Scoped Owner ${tag()}` });
  const admin = await signedInAccount(['ADMIN'], { displayName: `Scoped Admin ${tag()}` });
  const safeguarding = await signedInAccount(['ADMIN'], {
    displayName: `Safeguarding Officer ${tag()}`,
  });
  await grantCustomPermissions(safeguarding.account.id, [
    'workforce.read_minors',
    'workforce.read_protected',
  ]);
  const payroll = await signedInAccount(['PAYROLL_STAFF'], { displayName: `Payroll ${tag()}` });

  const school = await call<{ id: string; name: string }>(owner, 'POST', '/organization/programs', {
    name: `Synthetic School ${tag()}`,
  });
  const weekend = await call<{ id: string; name: string }>(
    owner,
    'POST',
    '/organization/programs',
    {
      name: `Synthetic Weekend ${tag()}`,
    },
  );
  const teacher = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Teacher ${tag()}`,
    })
  ).id;
  const helper = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Helper ${tag()}`,
    })
  ).id;

  async function person(
    given: string,
    work: { key: string; program: string; position: string; start?: string }[],
    ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ) {
    const family = `Scoped${letters()}`;
    const created = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory,
    });
    const engagement = await call<{ id: string }>(
      safeguarding,
      'POST',
      `/people/${created.id}/engagements`,
      {
        kind: 'VOLUNTEER',
        startDate: addDays(today, -120),
      },
    );
    const assignments: Record<string, string> = {};
    for (const w of work) {
      const a = await call<{ id: string }>(
        safeguarding,
        'POST',
        `/engagements/${engagement.id}/assignments`,
        {
          positionId: w.position,
          programId: w.program,
          startDate: w.start ?? addDays(today, -90),
        },
      );
      assignments[w.key] = a.id;
    }
    return { id: created.id, name: `${given} ${family}`, assignments };
  }

  const T = await person('Tariq', [
    { key: 'school', program: school.id, position: teacher },
    { key: 'weekend', program: weekend.id, position: helper },
  ]);
  const S = await person('Sana', [{ key: 'school', program: school.id, position: helper }]);
  const W = await person('Wahid', [{ key: 'weekend', program: weekend.id, position: helper }]);
  const G = await person('Ghazal', [{ key: 'weekend', program: weekend.id, position: helper }]);
  const Q = await person('Qasim', [{ key: 'school', program: school.id, position: helper }]);
  const M = await person(
    'Maryam',
    [{ key: 'school', program: school.id, position: helper }],
    'KNOWN_MINOR',
  );
  const F = await person('Faris', [
    { key: 'school', program: school.id, position: teacher, start: addDays(today, 30) },
  ]);
  const C = await person('Cyrus', [{ key: 'weekend', program: weekend.id, position: helper }]);

  const supervise = (assignmentId: string, supervisorPersonId: string) =>
    call(
      admin,
      'POST',
      `/assignments/${assignmentId}/supervision`,
      {
        supervisorPersonId,
        kind: 'PRIMARY',
        startDate: addDays(today, -30),
      },
      { key: true },
    );
  await supervise(T.assignments.school!, S.id);
  await supervise(T.assignments.weekend!, W.id);
  await call(
    admin,
    'POST',
    `/people/${G.id}/supervision`,
    {
      supervisorPersonId: Q.id,
      kind: 'PRIMARY',
      startDate: addDays(today, -30),
      reason: 'Synthetic general supervision',
    },
    { key: true },
  );

  const programManager = await customRole(
    'Program manager',
    ['workforce.read', 'assignments.manage'],
    ['PROGRAM'],
  );
  const supervisorRole = await customRole('Supervisor', ['workforce.read'], ['ASSIGNED_PEOPLE']);
  const schoolManager = await scopedAccount('School Program Manager', [
    { roleId: programManager, scopeType: 'PROGRAM', scopeId: school.id },
  ]);
  const weekendManager = await scopedAccount('Weekend Program Manager', [
    { roleId: programManager, scopeType: 'PROGRAM', scopeId: weekend.id },
  ]);
  const supervisor = await scopedAccount(
    'Supervisor Qasim',
    [{ roleId: supervisorRole, scopeType: 'ASSIGNED_PEOPLE', scopeId: Q.id }],
    Q.id,
  );
  const employeeAccount = await createAccount(['EMPLOYEE'], {
    displayName: `Employee Tariq ${tag()}`,
  });
  await link(employeeAccount.id, T.id);
  const employeeSession = await loginViaApi(employeeAccount);
  const employee: Signed = {
    account: employeeAccount,
    session: employeeSession,
    cookieValue: employeeSession.cookie.replace(/^iok_session=/, ''),
  };

  return {
    owner,
    admin,
    safeguarding,
    payroll,
    schoolManager,
    weekendManager,
    supervisor,
    employee,
    programs: { school, weekend },
    positions: { teacher, helper },
    roles: { programManager, supervisor: supervisorRole },
    people: { T, S, W, G, Q, M, F, C },
  };
}
