import { randomInt } from 'node:crypto';
import type { AttendanceEventList, AttendanceExceptionList } from '@iok/contracts';
import { localInstant } from '../../src/lib/attendance';
import {
  type AttendanceWorld,
  buildAttendanceWorld,
  drainDerivation,
  manualEvent,
} from './attendance-world';
import { createAccount, enrollViaApi, tag, TestAuthenticator, nextEmployeeId } from './fixtures';
import { publish } from './schedule-world';
import { bindSyntheticTimedPolicy } from './timed-policy';
import { addDays, call, customRole, insertGrant, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Phase 4.8 F2 review screens, built on the F1 attendance world
 * (attendance-world.ts: `worker` with a closed session yesterday in Programs A and B, an open
 * session today, `minor`, `owner`, `employee` linked to the worker and a read-only Program A
 * reader). Only synthetic people and accounts. Added here:
 *
 * - `selfie` (adult, Program A) with a closed session yesterday, linked to `orgManager` (an
 *   ORGANIZATION reviewer with attendance.read and attendance.manage), so the API's
 *   self-review refusal can be exercised from the browser.
 * - `late` (adult, Program A) and `kid` (KNOWN_MINOR, age-protected, Program A), each with a
 *   published duty 09:00–12:00 yesterday and a session 09:20–11:30: program-owned LATE_START and
 *   EARLY_DEPARTURE exceptions (INFO). The kid's must never reach a reviewer without
 *   `workforce.read_minors`, although they are of the same types as `late`'s.
 * - `programManager`: attendance.read, attendance.manage, workforce.read and schedules.read for
 *   Program A only.
 * - Two correction requests from `employee` for yesterday: WRONG_TIME (the clock-out) and OTHER.
 */
export interface ReviewWorld extends AttendanceWorld {
  readonly orgManager: Signed;
  readonly programManager: Signed;
  readonly selfie: { id: string; name: string };
  readonly kid: { id: string; name: string };
  readonly late: { id: string; name: string };
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

export function at(date: string, time: string): string {
  const instant = localInstant(date, time);
  if (!instant.ok) throw new Error(`fixture time ${date} ${time} is ${instant.reason}`);
  return instant.iso;
}

async function orgAccount(
  owner: Signed,
  displayName: string,
  roleId: string,
  linkTo: string,
): Promise<Signed> {
  const account = await createAccount([], { displayName: `${displayName} ${tag()}` });
  // Through the API (audited link history): a link written directly in the database cannot be
  // verified, and the API then refuses every review by the account (fail closed).
  const p = await call<{ version: number }>(owner, 'GET', `/people/${linkTo}`);
  const u = await call<{ version: number }>(owner, 'GET', `/users/${account.id}`);
  await call(owner, 'POST', `/people/${linkTo}/account-link`, {
    userId: account.id,
    personVersion: p.version,
    userVersion: u.version,
    reason: 'Identity confirmed in person (synthetic)',
  });
  await insertGrant(account.id, roleId, 'ORGANIZATION', null);
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
}

async function personInA(
  w: AttendanceWorld,
  given: string,
  ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR',
): Promise<{ id: string; name: string; assignmentId: string }> {
  const family = `Review${letters()}`;
  const person = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory,
  });
  const engagement = await call<{ id: string }>(
    w.owner,
    'POST',
    `/people/${person.id}/engagements`,
    {
      kind: ageCategory === 'KNOWN_MINOR' ? 'VOLUNTEER' : 'EMPLOYMENT',
      startDate: addDays(today, -120),
    },
  );
  const assignment = await call<{ id: string }>(
    w.owner,
    'POST',
    `/engagements/${engagement.id}/assignments`,
    { positionId: w.positions.a, programId: w.programs.a.id, startDate: addDays(today, -90) },
  );
  return { id: person.id, name: `${given} ${family}`, assignmentId: assignment.id };
}

export async function buildReviewWorld(): Promise<ReviewWorld> {
  const w = await buildAttendanceWorld();
  const selfie = await personInA(w, 'Selfietest', 'KNOWN_ADULT');
  const kid = await personInA(w, 'Kidtest', 'KNOWN_MINOR');
  const late = await personInA(w, 'Latetest', 'KNOWN_ADULT');
  await bindSyntheticTimedPolicy(w.owner, 'CORRECTIONS_ON', [selfie.assignmentId]);
  await bindSyntheticTimedPolicy(w.owner, 'CORRECTIONS_ON_GRACE', [
    kid.assignmentId,
    late.assignmentId,
  ]);
  // Selfie: an unscheduled session yesterday (Person-level exceptions).
  await manualEvent(w.owner, selfie.id, 'CLOCK_IN', at(w.yesterday, '10:00'));
  await manualEvent(w.owner, selfie.id, 'CLOCK_OUT', at(w.yesterday, '11:00'));
  // Late and kid: a published duty, started late and left early (program-owned, INFO).
  for (const p of [late, kid]) {
    await call(
      w.owner,
      'POST',
      '/schedules/occurrences',
      {
        assignmentId: p.assignmentId,
        localDate: w.yesterday,
        localStartTime: '09:00',
        localEndTime: '12:00',
        label: 'Reading group',
        backfill: true,
        reason: 'Synthetic fixture backfill duty',
      },
      { key: true },
    );
  }
  await publish(w.owner, w.programs.a.id, w.yesterday, w.yesterday, [
    'UNDELIVERABLE_RECIPIENTS',
    'STARTED_DUTY_CHANGE',
  ]);
  for (const p of [late, kid]) {
    await manualEvent(w.owner, p.id, 'CLOCK_IN', at(w.yesterday, '09:20'));
    await manualEvent(w.owner, p.id, 'CLOCK_OUT', at(w.yesterday, '11:30'));
  }
  await drainDerivation();

  const manager = await customRole(
    'Attendance reviewer',
    ['attendance.read', 'attendance.manage', 'workforce.read', 'schedules.read'],
    ['ORGANIZATION', 'PROGRAM'],
  );
  const orgManager = await orgAccount(w.owner, 'Org Reviewer', manager, selfie.id);
  const programAccount = await createAccount([], { displayName: `Program Reviewer ${tag()}` });
  await insertGrant(programAccount.id, manager, 'PROGRAM', w.programs.a.id);
  const enrolled = await enrollViaApi(programAccount);
  const programManager: Signed = {
    account: programAccount,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };

  // The employee's own correction requests for yesterday.
  const events = await workerEvents(w.owner, w.worker.id, w.yesterday);
  const clockOut = events.items.find((e) => e.type === 'CLOCK_OUT' && e.localDate === w.yesterday);
  if (!clockOut) throw new Error('fixture: no clock-out yesterday');
  await call(
    w.employee,
    'POST',
    '/me/attendance/correction-requests',
    {
      localDate: w.yesterday,
      kind: 'WRONG_TIME',
      reason: 'I left at four, the kiosk was slow',
      proposed: { eventId: clockOut.id, correctedOccurredAt: at(w.yesterday, '16:00') },
    },
    { key: true },
  );
  await call(
    w.employee,
    'POST',
    '/me/attendance/correction-requests',
    {
      localDate: w.yesterday,
      kind: 'OTHER',
      reason: 'Please check my break, it felt shorter',
      proposed: {},
    },
    { key: true },
  );

  return {
    ...w,
    orgManager,
    programManager,
    selfie: { id: selfie.id, name: selfie.name },
    kid: { id: kid.id, name: kid.name },
    late: { id: late.id, name: late.name },
  };
}

export function workerEvents(
  who: Signed,
  personId: string,
  date: string,
): Promise<AttendanceEventList> {
  return call<AttendanceEventList>(
    who,
    'GET',
    `/attendance/people/${personId}/events?from=${date}&to=${date}`,
  );
}

export function exceptionsFor(
  who: Signed,
  date: string,
  options: { programId?: string; status?: string } = {},
): Promise<AttendanceExceptionList> {
  const q = new URLSearchParams({ from: date, to: date, limit: '100' });
  if (options.programId) q.set('programId', options.programId);
  if (options.status) q.set('status', options.status);
  return call<AttendanceExceptionList>(who, 'GET', `/attendance/exceptions?${q.toString()}`);
}

export { drainDerivation };
