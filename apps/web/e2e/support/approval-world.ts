import { randomInt } from 'node:crypto';
import type { AttendanceApprovalList } from '@iok/contracts';
import {
  type AttendanceWorld,
  buildAttendanceWorld,
  drainDerivation,
  manualEvent,
} from './attendance-world';
import { createAccount, enrollViaApi, tag, TestAuthenticator, nextEmployeeId } from './fixtures';
import { at, workerEvents } from './review-world';
import { publish } from './schedule-world';
import { addDays, call, customRole, insertGrant, type Signed, today } from './scoped-world';
import { bindSyntheticTimedPolicy } from './timed-policy';

/**
 * Synthetic world for the Phase 4.8 F3 approval screens, built on the F1 attendance world
 * (owner, a read-only Program A reader, Programs A and B). Only synthetic people and accounts.
 * Every Person below has one EMPLOYMENT assignment and a published duty 09:00–12:00 yesterday,
 * with a session recorded as noted, so the assignment-day is completely calculated (FULL) once
 * derived:
 *
 * - `ready1`, `ready2`, `ready3`, `stale` (Program A): a session 09:00–12:00 by the owner, no
 *   exceptions: ready for a decision.
 * - `settle` (Program A): the same, approved in the fixture by `orgApprover`, then given a
 *   corrected clock-out that is left un-derived, so it is APPROVED, recalculation pending and
 *   not settled.
 * - `blocked` (Program A): a session 08:00–12:00; 08:00–09:00 is outside every duty, so a
 *   Person-level UNSCHEDULED_ATTENDANCE exception blocks approval (hidden from program readers).
 * - `sod` (Program A): the session recorded by `orgApprover` (separation of duties: an
 *   ORGANIZATION override is possible). `sodProg` (Program A): recorded by `programApprover`
 *   (no override is available to a program approver).
 * - `selfie` (Program A): linked to `orgApprover` through the audited account-link API, so
 *   approval is refused as self-approval, with no override.
 * - `prot` (UNKNOWN age, age-protected, Program A): never visible without
 *   `workforce.read_minors`, which neither approver holds.
 * - `progB` (Program B): outside `programApprover`'s scope.
 *
 * Accounts: `orgApprover` (ORGANIZATION: attendance read, approve, reopen and manage,
 * workforce.read, schedules.read, organization.read) and `programApprover` (Program A: the same without reopen).
 */
export interface ApprovalPerson {
  readonly id: string;
  readonly name: string;
  readonly assignmentId: string;
}

export interface ApprovalWorld extends AttendanceWorld {
  readonly orgApprover: Signed;
  readonly programApprover: Signed;
  readonly people: {
    readonly ready1: ApprovalPerson;
    readonly ready2: ApprovalPerson;
    readonly ready3: ApprovalPerson;
    readonly stale: ApprovalPerson;
    readonly settle: ApprovalPerson;
    readonly blocked: ApprovalPerson;
    readonly sod: ApprovalPerson;
    readonly sodProg: ApprovalPerson;
    readonly selfie: ApprovalPerson;
    readonly prot: ApprovalPerson;
    readonly progB: ApprovalPerson;
  };
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function signedIn(account: Awaited<ReturnType<typeof createAccount>>): Promise<Signed> {
  const enrolled = await enrollViaApi(account);
  return {
    account,
    session: enrolled.session,
    phone: new TestAuthenticator(enrolled.secret),
    cookieValue: enrolled.session.cookie.replace(/^iok_session=/, ''),
  };
}

async function person(
  w: AttendanceWorld,
  given: string,
  program: 'a' | 'b',
  ageCategory: 'KNOWN_ADULT' | 'UNKNOWN' = 'KNOWN_ADULT',
): Promise<ApprovalPerson> {
  const family = `Appr${letters()}`;
  const p = await call<{ id: string }>(w.owner, 'POST', '/people', {
    employeeId: await nextEmployeeId(),
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory,
  });
  const engagement = await call<{ id: string }>(w.owner, 'POST', `/people/${p.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: addDays(today, -120),
  });
  const assignment = await call<{ id: string }>(
    w.owner,
    'POST',
    `/engagements/${engagement.id}/assignments`,
    {
      positionId: w.positions[program],
      programId: w.programs[program].id,
      startDate: addDays(today, -90),
    },
  );
  return { id: p.id, name: `${given} ${family}`, assignmentId: assignment.id };
}

async function duty(w: AttendanceWorld, p: ApprovalPerson): Promise<void> {
  await call(
    w.owner,
    'POST',
    '/schedules/occurrences',
    {
      assignmentId: p.assignmentId,
      localDate: w.yesterday,
      localStartTime: '09:00',
      localEndTime: '12:00',
      label: 'Morning class',
      backfill: true,
      reason: 'Synthetic fixture backfill duty',
    },
    { key: true },
  );
}

async function session(
  who: Signed,
  p: ApprovalPerson,
  date: string,
  from: string,
  to: string,
): Promise<void> {
  await manualEvent(who, p.id, 'CLOCK_IN', at(date, from));
  await manualEvent(who, p.id, 'CLOCK_OUT', at(date, to));
}

/**
 * Corrects the time of a Person's original clock event on `date` (an evidence correction, which
 * changes the derivation inputs and queues a recalculation; nothing is derived here).
 */
export async function correctClock(
  who: Signed,
  personId: string,
  date: string,
  type: 'CLOCK_IN' | 'CLOCK_OUT',
  time: string,
): Promise<void> {
  const events = await workerEvents(who, personId, date);
  const original = events.items.find((e) => e.type === type && e.localDate === date);
  if (!original) throw new Error(`fixture: no ${type} on ${date}`);
  await call(
    who,
    'POST',
    `/attendance/events/${original.id}/correct`,
    { correctedOccurredAt: at(date, time), reason: 'Synthetic e2e fixture correction' },
    { key: true },
  );
}

/** The approvals list for one Person and date, as `who` sees it. */
export function approvalsFor(
  who: Signed,
  personId: string,
  date: string,
): Promise<AttendanceApprovalList> {
  return call<AttendanceApprovalList>(
    who,
    'GET',
    `/attendance/approvals?personId=${personId}&from=${date}&to=${date}`,
  );
}

export async function buildApprovalWorld(): Promise<ApprovalWorld> {
  const w = await buildAttendanceWorld();
  const people = {
    ready1: await person(w, 'Readyone', 'a'),
    ready2: await person(w, 'Readytwo', 'a'),
    ready3: await person(w, 'Readythree', 'a'),
    stale: await person(w, 'Staletest', 'a'),
    settle: await person(w, 'Settletest', 'a'),
    blocked: await person(w, 'Blockedtest', 'a'),
    sod: await person(w, 'Sodtest', 'a'),
    sodProg: await person(w, 'Sodprogtest', 'a'),
    selfie: await person(w, 'Selfapprove', 'a'),
    prot: await person(w, 'Protectedtest', 'a', 'UNKNOWN'),
    progB: await person(w, 'Programbtest', 'b'),
  };
  const all = Object.values(people);
  await bindSyntheticTimedPolicy(
    w.owner,
    'CORRECTIONS_ON',
    all.map((p) => p.assignmentId),
  );
  for (const p of all) await duty(w, p);
  await publish(w.owner, w.programs.a.id, w.yesterday, w.yesterday, [
    'UNDELIVERABLE_RECIPIENTS',
    'STARTED_DUTY_CHANGE',
  ]);
  await publish(w.owner, w.programs.b.id, w.yesterday, w.yesterday, [
    'UNDELIVERABLE_RECIPIENTS',
    'STARTED_DUTY_CHANGE',
  ]);

  const orgRole = await customRole(
    'Attendance approver',
    [
      'attendance.read',
      'attendance.approve',
      'attendance.reopen',
      'attendance.manage',
      'workforce.read',
      'schedules.read',
      'organization.read',
    ],
    ['ORGANIZATION'],
  );
  const programRole = await customRole(
    'Program attendance approver',
    [
      'attendance.read',
      'attendance.approve',
      'attendance.manage',
      'workforce.read',
      'schedules.read',
    ],
    ['ORGANIZATION', 'PROGRAM'],
  );
  const orgAccount = await createAccount([], { displayName: `Org Approver ${tag()}` });
  // Through the API (audited link history): a link written directly in the database cannot be
  // verified, and the API then refuses every decision by the account (fail closed).
  const pv = await call<{ version: number }>(w.owner, 'GET', `/people/${people.selfie.id}`);
  const uv = await call<{ version: number }>(w.owner, 'GET', `/users/${orgAccount.id}`);
  await call(w.owner, 'POST', `/people/${people.selfie.id}/account-link`, {
    userId: orgAccount.id,
    personVersion: pv.version,
    userVersion: uv.version,
    reason: 'Identity confirmed in person (synthetic)',
  });
  await insertGrant(orgAccount.id, orgRole, 'ORGANIZATION', null);
  const orgApprover = await signedIn(orgAccount);
  const programAccount = await createAccount([], { displayName: `Program Approver ${tag()}` });
  await insertGrant(programAccount.id, programRole, 'PROGRAM', w.programs.a.id);
  const programApprover = await signedIn(programAccount);

  for (const p of [
    people.ready1,
    people.ready2,
    people.ready3,
    people.stale,
    people.settle,
    people.selfie,
    people.prot,
    people.progB,
  ]) {
    await session(w.owner, p, w.yesterday, '09:00', '12:00');
  }
  await session(w.owner, people.blocked, w.yesterday, '08:00', '12:00');
  await session(orgApprover, people.sod, w.yesterday, '09:00', '12:00');
  await session(programApprover, people.sodProg, w.yesterday, '09:00', '12:00');
  await drainDerivation();

  // `settle`: approved by the organization approver, then a further record left un-derived.
  const listed = await approvalsFor(orgApprover, people.settle.id, w.yesterday);
  const day = listed.items[0];
  if (!day?.derivationHash) throw new Error('fixture: settle day is not completely calculated');
  const approved = await call<{ results: { outcome: string }[] }>(
    orgApprover,
    'POST',
    '/attendance/approvals',
    {
      items: [
        {
          personId: day.personId,
          date: day.date,
          assignmentId: day.assignmentId,
          derivationHash: day.derivationHash,
        },
      ],
    },
    { key: true },
  );
  if (approved.results[0]?.outcome !== 'APPROVED') {
    throw new Error(`fixture: settle approval was ${approved.results[0]?.outcome}`);
  }
  await correctClock(w.owner, people.settle.id, w.yesterday, 'CLOCK_OUT', '11:55');

  return { ...w, orgApprover, programApprover, people };
}

export { drainDerivation, manualEvent };
