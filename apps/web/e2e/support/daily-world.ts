import { randomInt } from 'node:crypto';
import type { AttendanceApprovalList } from '@iok/contracts';
import {
  type AttendanceWorld,
  buildAttendanceWorld,
  drainDerivation,
  manualEvent,
} from './attendance-world';
import { createAccount, enrollViaApi, tag, TestAuthenticator, nextEmployeeId } from './fixtures';
import { at } from './review-world';
import { publish } from './schedule-world';
import { bindSyntheticTimedPolicy } from './timed-policy';
import { addDays, call, customRole, insertGrant, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Phase 4.8 F6-MVP daily list and timesheet screens, built on the F1
 * attendance world (attendance-world.ts: `worker` in Programs A and B with a closed session
 * yesterday and an open session today, `minor` (age-protected, Program A), `owner`, `employee`
 * linked to the worker, and a Program A reader without `workforce.read_minors`). Only synthetic
 * people and accounts. Added here:
 *
 * - `supervisee` (adult, Program B) with closed sessions 12 days ago and yesterday. `boss`
 *   (a Person) supervised the supervisee's assignment from 30 days ago until 10 days ago only.
 *   `supervisor` is boss's account (attendance.read and workforce.read, ASSIGNED_PEOPLE),
 *   linked through the API: it covers 12 days ago but not yesterday (historical supervision).
 * - `open` (adult, Program B): a clock-in 9 days ago with no clock-out (incomplete).
 * - `pending` (adult, Program B): a session 8 days ago recorded after the last derivation
 *   drain, so that day's recalculation is pending.
 * - Program C with 27 adults (assignments only, no attendance): more than one page of the daily
 *   list (25 per page) and three pages of program timesheets (10 per page, the API's limit).
 * - `approved` (adult, Program A): a published duty 09:00–12:00 yesterday worked exactly, approved
 *   by the owner through the API (the owner recorded the manual evidence, so with the audited
 *   ORGANIZATION separation override). The worker's own days stay awaiting a decision.
 */
export interface DailyWorld extends AttendanceWorld {
  readonly supervisor: Signed;
  readonly supervisee: { id: string; name: string };
  readonly open: { id: string; name: string };
  readonly pending: { id: string; name: string };
  readonly approved: { id: string; name: string };
  readonly programC: { id: string; name: string; people: readonly string[] };
  /**
   * Fixture dates are 8–12 days ago, outside the 7-day default window of the existing exception
   * and approval queues, so this world never changes what those specs expect (the suite shares
   * one disposable database). 12 days ago is covered by the supervisor; the supervision's last
   * day is 10 days ago; the open session is 9 days ago; the pending recalculation 8 days ago.
   */
  readonly covered: string;
  readonly supervisionEnd: string;
  readonly openDay: string;
  readonly pendingDay: string;
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function adult(
  w: AttendanceWorld,
  given: string,
  programId: string,
  positionId: string,
): Promise<{ id: string; name: string; assignmentId: string }> {
  const family = `Daily${letters()}`;
  const person = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory: 'KNOWN_ADULT',
  });
  const engagement = await call<{ id: string }>(
    w.owner,
    'POST',
    `/people/${person.id}/engagements`,
    { kind: 'EMPLOYMENT', startDate: addDays(today, -120) },
  );
  const assignment = await call<{ id: string }>(
    w.owner,
    'POST',
    `/engagements/${engagement.id}/assignments`,
    { positionId, programId, startDate: addDays(today, -90) },
  );
  return { id: person.id, name: `${given} ${family}`, assignmentId: assignment.id };
}

async function session(owner: Signed, personId: string, date: string, from: string, to: string) {
  await manualEvent(owner, personId, 'CLOCK_IN', at(date, from));
  await manualEvent(owner, personId, 'CLOCK_OUT', at(date, to));
}

/** An account linked to a Person through the API (audited link history), with one grant. */
async function linkedAccount(
  owner: Signed,
  displayName: string,
  roleId: string,
  scope: { type: 'ASSIGNED_PEOPLE' | 'PROGRAM'; id: string },
  linkTo: string,
): Promise<Signed> {
  const account = await createAccount([], { displayName: `${displayName} ${tag()}` });
  const p = await call<{ version: number }>(owner, 'GET', `/people/${linkTo}`);
  const u = await call<{ version: number }>(owner, 'GET', `/users/${account.id}`);
  await call(owner, 'POST', `/people/${linkTo}/account-link`, {
    userId: account.id,
    personVersion: p.version,
    userVersion: u.version,
    reason: 'Identity confirmed in person (synthetic)',
  });
  await insertGrant(account.id, roleId, scope.type, scope.id);
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
}

export async function buildDailyWorld(): Promise<DailyWorld> {
  const w = await buildAttendanceWorld();
  const covered = addDays(today, -12);
  const supervisionEnd = addDays(today, -10);
  const openDay = addDays(today, -9);
  const pendingDay = addDays(today, -8);

  const supervisee = await adult(w, 'Superviseetest', w.programs.b.id, w.positions.b);
  const boss = await adult(w, 'Bosstest', w.programs.b.id, w.positions.b);
  const open = await adult(w, 'Opentest', w.programs.b.id, w.positions.b);
  const pending = await adult(w, 'Pendingtest', w.programs.b.id, w.positions.b);
  const approved = await adult(w, 'Approvedtest', w.programs.a.id, w.positions.a);
  await bindSyntheticTimedPolicy(w.owner, 'CORRECTIONS_ON', [
    approved.assignmentId,
    supervisee.assignmentId,
    open.assignmentId,
    pending.assignmentId,
  ]);
  await call(
    w.owner,
    'POST',
    `/assignments/${supervisee.assignmentId}/supervision`,
    {
      supervisorPersonId: boss.id,
      kind: 'PRIMARY',
      startDate: addDays(today, -30),
      endDate: supervisionEnd,
    },
    { key: true },
  );
  await session(w.owner, supervisee.id, covered, '09:00', '12:00');
  await session(w.owner, supervisee.id, w.yesterday, '09:00', '11:00');
  await manualEvent(w.owner, open.id, 'CLOCK_IN', at(openDay, '09:00'));
  await call(
    w.owner,
    'POST',
    '/schedules/occurrences',
    {
      assignmentId: approved.assignmentId,
      localDate: w.yesterday,
      localStartTime: '09:00',
      localEndTime: '12:00',
      label: 'Morning class',
      backfill: true,
      reason: 'Synthetic fixture backfill duty',
    },
    { key: true },
  );
  await publish(w.owner, w.programs.a.id, w.yesterday, w.yesterday, [
    'UNDELIVERABLE_RECIPIENTS',
    'STARTED_DUTY_CHANGE',
  ]);
  await session(w.owner, approved.id, w.yesterday, '09:00', '12:00');

  // Program C: 27 people (assignments only) for paging.
  const nameC = `Synthetic Weekend School ${tag()}`;
  const c = await call<{ id: string }>(w.owner, 'POST', '/organization/programs', { name: nameC });
  const people: string[] = [];
  for (let i = 0; i < 27; i += 1) {
    people.push((await adult(w, `Pagetest${i}`, c.id, w.positions.a)).id);
  }
  await drainDerivation();

  // Approve the clean day yesterday (separation override: the owner recorded the evidence).
  const list = await call<AttendanceApprovalList>(
    w.owner,
    'GET',
    `/attendance/approvals?personId=${approved.id}&from=${w.yesterday}&to=${w.yesterday}`,
  );
  const item = list.items.find((i) => i.assignmentId === approved.assignmentId);
  if (!item?.derivationHash) {
    throw new Error(`fixture: no approvable day (${JSON.stringify(list.items)})`);
  }
  const decided = await call<{ results: { outcome: string }[] }>(
    w.owner,
    'POST',
    '/attendance/approvals',
    {
      items: [
        {
          personId: approved.id,
          date: w.yesterday,
          assignmentId: approved.assignmentId,
          derivationHash: item.derivationHash,
          separationOverride: { reason: 'Synthetic e2e separation override' },
        },
      ],
    },
    { key: true },
  );
  if (decided.results[0]?.outcome !== 'APPROVED') {
    throw new Error(`fixture: approval not recorded (${JSON.stringify(decided)})`);
  }

  // Recorded after the last drain: 8 days ago stays "recalculation pending".
  await session(w.owner, pending.id, pendingDay, '09:00', '10:00');

  const role = await customRole(
    'Attendance supervisor',
    ['attendance.read', 'workforce.read'],
    ['ASSIGNED_PEOPLE'],
  );
  const supervisor = await linkedAccount(
    w.owner,
    'Attendance Supervisor',
    role,
    { type: 'ASSIGNED_PEOPLE', id: boss.id },
    boss.id,
  );

  return {
    ...w,
    supervisor,
    supervisee: { id: supervisee.id, name: supervisee.name },
    open: { id: open.id, name: open.name },
    pending: { id: pending.id, name: pending.name },
    approved: { id: approved.id, name: approved.name },
    programC: { id: c.id, name: nameC, people },
    covered,
    supervisionEnd,
    openDay,
    pendingDay,
  };
}
