import { randomInt } from 'node:crypto';
import { createAccount, loginViaApi, signedInAccount, tag, nextEmployeeId } from './fixtures';
import { addDays, call, customRole, scopedAccount, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Batch 3.6 scheduling frontend tests. People, work, duties,
 * templates and publications are created through the real API; roles and unit-scope grants are
 * fixture rows (the database still validates every scope anchor). Only synthetic names.
 *
 * - School: T (teacher, also an Imam in the Masjid), H (helper), M (age-protected minor).
 * - Masjid: T (Imam), A and B (Imams) for the timetable.
 * - schoolManager: read, manage and publish schedules in School only (no read_minors).
 * - selfManager: the same rights in School, linked to T's Person (R6 self-involvement).
 * - schoolReader: read schedules in School only.
 * - employee: an Employee account (SELF only).
 */
export interface ScheduleWorld {
  owner: Signed;
  admin: Signed;
  schoolManager: Signed;
  selfManager: Signed;
  schoolReader: Signed;
  employee: Signed;
  programs: { school: Named; masjid: Named };
  positions: { teacher: string; imam: string };
  people: Record<'T' | 'H' | 'M' | 'A' | 'B', Person>;
}

export interface Named {
  readonly id: string;
  readonly name: string;
}

export interface Person {
  readonly id: string;
  readonly name: string;
  readonly assignments: Record<string, string>;
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

export async function buildScheduleWorld(): Promise<ScheduleWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Sched Owner ${tag()}` });
  const admin = await signedInAccount(['ADMIN'], { displayName: `Sched Admin ${tag()}` });
  const school = await call<Named>(owner, 'POST', '/organization/programs', {
    name: `Synthetic School ${tag()}`,
  });
  const masjid = await call<Named>(owner, 'POST', '/organization/programs', {
    name: `Synthetic Masjid ${tag()}`,
  });
  const teacher = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Teacher ${tag()}`,
    })
  ).id;
  const imam = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', { title: `Imam ${tag()}` })
  ).id;

  async function person(
    given: string,
    work: { key: string; program: string; position: string }[],
    ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ): Promise<Person> {
    // Full-entropy family names: the Phase 2 duplicate rule never matches two fixtures.
    const family = `Sched${letters()}`;
    const created = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory,
    });
    const engagement = await call<{ id: string }>(
      owner,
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
        owner,
        'POST',
        `/engagements/${engagement.id}/assignments`,
        {
          positionId: w.position,
          programId: w.program,
          startDate: addDays(today, -90),
        },
      );
      assignments[w.key] = a.id;
    }
    return { id: created.id, name: `${given} ${family}`, assignments };
  }

  const T = await person('Tahir', [
    { key: 'school', program: school.id, position: teacher },
    { key: 'masjid', program: masjid.id, position: imam },
  ]);
  const H = await person('Huda', [{ key: 'school', program: school.id, position: teacher }]);
  const M = await person(
    'Mina',
    [{ key: 'school', program: school.id, position: teacher }],
    'KNOWN_MINOR',
  );
  const A = await person('Amir', [{ key: 'masjid', program: masjid.id, position: imam }]);
  const B = await person('Bilal', [{ key: 'masjid', program: masjid.id, position: imam }]);

  const managerRole = await customRole(
    'School schedule manager',
    ['schedules.read', 'schedules.manage', 'schedules.publish', 'workforce.read'],
    ['PROGRAM'],
  );
  const readerRole = await customRole(
    'School schedule reader',
    ['schedules.read', 'workforce.read'],
    ['PROGRAM'],
  );
  const schoolManager = await scopedAccount('School Scheduler', [
    { roleId: managerRole, scopeType: 'PROGRAM', scopeId: school.id },
  ]);
  const selfManager = await scopedAccount(
    'Self Scheduler',
    [{ roleId: managerRole, scopeType: 'PROGRAM', scopeId: school.id }],
    T.id,
  );
  const schoolReader = await scopedAccount('School Reader', [
    { roleId: readerRole, scopeType: 'PROGRAM', scopeId: school.id },
  ]);
  // An Employee needs no second factor: a plain password sign-in.
  const employeeAccount = await createAccount(['EMPLOYEE'], {
    displayName: `Sched Employee ${tag()}`,
  });
  const employeeSession = await loginViaApi(employeeAccount);
  const employee: Signed = {
    account: employeeAccount,
    session: employeeSession,
    cookieValue: employeeSession.cookie.replace(/^iok_session=/, ''),
  };

  return {
    owner,
    admin,
    schoolManager,
    selfManager,
    schoolReader,
    employee,
    programs: { school, masjid },
    positions: { teacher, imam },
    people: { T, H, M, A, B },
  };
}

/** A one-off duty through the API (a draft). */
export async function duty(
  who: Signed,
  assignmentId: string,
  localDate: string,
  localStartTime = '09:00',
  localEndTime = '12:00',
  label?: string,
): Promise<{ id: string; version: number }> {
  return call(
    who,
    'POST',
    '/schedules/occurrences',
    {
      assignmentId,
      localDate,
      localStartTime,
      localEndTime,
      ...(label ? { label } : {}),
      reason: 'Synthetic fixture duty',
    },
    { key: true },
  );
}

/** Publish a program's range through the API (acknowledging the given warnings). */
export async function publish(
  who: Signed,
  programId: string,
  from: string,
  to: string,
  acknowledgeWarnings: string[] = ['UNDELIVERABLE_RECIPIENTS'],
): Promise<{ id: string; itemCount: number }> {
  return call(
    who,
    'POST',
    '/schedules/publications',
    {
      programId,
      from,
      to,
      acknowledgeWarnings,
      previewToken: await previewToken(who, programId, from, to),
    },
    { key: true },
  );
}

/** Batch 3.6 (G7): the token of a publication preview taken now. */
export async function previewToken(
  who: Signed,
  programId: string,
  from: string,
  to: string,
): Promise<string> {
  const preview = await call<{ previewToken: string }>(
    who,
    'GET',
    `/schedules/publications/preview?programId=${programId}&from=${from}&to=${to}`,
  );
  return preview.previewToken;
}

/** A fixture Person's assignment id (fails loudly if the fixture has none). */
export function asg(person: Person, key: 'school' | 'masjid'): string {
  const id = person.assignments[key];
  if (!id) throw new Error(`${person.name} has no ${key} assignment`);
  return id;
}
