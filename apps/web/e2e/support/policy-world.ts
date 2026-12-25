import { randomInt } from 'node:crypto';
import type { AttendancePolicyListResponse } from '@iok/contracts';
import {
  type AttendanceWorld,
  buildAttendanceWorld,
  drainDerivation,
  manualEvent,
} from './attendance-world';
import {
  createAccount,
  enrollViaApi,
  loginViaApi,
  tag,
  TestAuthenticator,
  nextEmployeeId,
} from './fixtures';
import { at } from './review-world';
import { publish } from './schedule-world';
import { addDays, call, customRole, insertGrant, type Signed, today } from './scoped-world';
import { bindSyntheticTimedPolicy, policyName } from './timed-policy';

/**
 * Synthetic world for the Phase 4.8 F4 policy and recalculation screens, built on the F1
 * attendance world (owner, a Program A reader, Programs A and B). Only synthetic people, accounts
 * and policies.
 *
 * The suite's historical recalculation runs on its own fixture policy (`F4_RECALC`, a separate
 * TIMED policy bound only to the assignments below), so it re-derives no other suite's attendance.
 *
 * - `late` (Program A): a published duty 09:00–12:00 yesterday and a session 09:07–12:00, so a
 *   LATE_START is raised under the policy (no grace). Approved in the fixture by `approver`, so a
 *   recalculation that adds grace changes the day and returns the decision to awaiting decision.
 * - `onTime` (Program A): the same duty with a session 09:00–12:00 (not changed by grace).
 * - `prot` (UNKNOWN age, age-protected, Program A): bound to the same policy, no attendance; its
 *   binding is never shown without organization-wide `workforce.read_minors`.
 * - `progB` (Program B): bound to the same policy; outside the Program A reader's scope.
 * - `bindee` (Program A): no assignment binding (the organization default applies); the browser
 *   tests bind the policy they create to it, from tomorrow.
 *
 * Accounts (MFA enrolled unless noted):
 * - `manager`: ORGANIZATION attendance.read, attendance.policies.manage, workforce.read,
 *   organization.read, schedules.read (no read_minors).
 * - `reader`: ORGANIZATION attendance.read, workforce.read, organization.read (read only).
 * - `approver`: ORGANIZATION attendance.read, attendance.approve, workforce.read and
 *   schedules.read (the fixture approval, and the approvals queue).
 * - `revocable`: as `manager`, with a grant the tests revoke mid-session.
 * - `passwordOnly`: signed in without MFA, then granted the manager role (MFA is then required).
 */
export interface PolicyPerson {
  readonly id: string;
  readonly name: string;
  readonly assignmentId: string;
}

export interface PolicyWorld extends AttendanceWorld {
  readonly manager: Signed;
  readonly reader: Signed;
  readonly approver: Signed;
  readonly revocable: Signed & { readonly grantId: string };
  readonly passwordOnly: Signed;
  readonly recalcPolicy: { readonly id: string; readonly name: string };
  readonly people: {
    readonly late: PolicyPerson;
    readonly onTime: PolicyPerson;
    readonly prot: PolicyPerson;
    readonly progB: PolicyPerson;
    readonly bindee: PolicyPerson;
  };
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

async function person(
  w: AttendanceWorld,
  given: string,
  program: 'a' | 'b',
  ageCategory: 'KNOWN_ADULT' | 'UNKNOWN' = 'KNOWN_ADULT',
): Promise<PolicyPerson> {
  const family = `Pol${letters()}`;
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

async function duty(w: AttendanceWorld, p: PolicyPerson): Promise<void> {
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

async function signed(
  label: string,
  roleId: string,
): Promise<Signed & { readonly grantId: string }> {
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

const MANAGER_PERMISSIONS = [
  'attendance.read',
  'attendance.policies.manage',
  'workforce.read',
  'organization.read',
  'schedules.read',
];

/** The approvals list for one Person and date, as `who` sees it. */
export function approvalsFor(who: Signed, personId: string, date: string) {
  return call<{
    items: {
      personId: string;
      date: string;
      assignmentId: string;
      derivationHash: string | null;
      approvalStatus: string;
      recomputePending: boolean;
      settled: boolean;
    }[];
  }>(who, 'GET', `/attendance/approvals?personId=${personId}&from=${date}&to=${date}`);
}

export async function buildPolicyWorld(): Promise<PolicyWorld> {
  const w = await buildAttendanceWorld();
  const people = {
    late: await person(w, 'Latestart', 'a'),
    onTime: await person(w, 'Ontime', 'a'),
    prot: await person(w, 'Protpolicy', 'a', 'UNKNOWN'),
    progB: await person(w, 'Polprogb', 'b'),
    bindee: await person(w, 'Bindee', 'a'),
  };
  await bindSyntheticTimedPolicy(w.owner, 'F4_RECALC', [
    people.late.assignmentId,
    people.onTime.assignmentId,
    people.prot.assignmentId,
    people.progB.assignmentId,
  ]);
  for (const p of [people.late, people.onTime]) await duty(w, p);
  await publish(w.owner, w.programs.a.id, w.yesterday, w.yesterday, [
    'UNDELIVERABLE_RECIPIENTS',
    'STARTED_DUTY_CHANGE',
  ]);

  const managerRole = await customRole('Policy manager', MANAGER_PERMISSIONS, ['ORGANIZATION']);
  const readerRole = await customRole(
    'Policy reader',
    ['attendance.read', 'workforce.read', 'organization.read'],
    ['ORGANIZATION'],
  );
  const approverRole = await customRole(
    'Policy suite approver',
    ['attendance.read', 'attendance.approve', 'workforce.read', 'schedules.read'],
    ['ORGANIZATION'],
  );
  const manager = await signed('Policy Manager', managerRole);
  const reader = await signed('Policy Reader', readerRole);
  const approver = await signed('Policy Approver', approverRole);
  const revocable = await signed('Revocable Manager', managerRole);

  // Signed in with a password only (no role yet, so no MFA was asked), then made a policy manager:
  // the API then requires MFA for every request of this session.
  const passwordAccount = await createAccount([], { displayName: `Password Only ${tag()}` });
  const passwordSession = await loginViaApi(passwordAccount);
  await insertGrant(passwordAccount.id, managerRole, 'ORGANIZATION', null);
  const passwordOnly: Signed = {
    account: passwordAccount,
    session: passwordSession,
    phone: new TestAuthenticator('JBSWY3DPEHPK3PXP'),
    cookieValue: passwordSession.cookie.replace(/^iok_session=/, ''),
  };

  await manualEvent(w.owner, people.late.id, 'CLOCK_IN', at(w.yesterday, '09:07'));
  await manualEvent(w.owner, people.late.id, 'CLOCK_OUT', at(w.yesterday, '12:00'));
  await manualEvent(w.owner, people.onTime.id, 'CLOCK_IN', at(w.yesterday, '09:00'));
  await manualEvent(w.owner, people.onTime.id, 'CLOCK_OUT', at(w.yesterday, '12:00'));
  await drainDerivation();

  // `late`: approved, so the recalculation's preview counts an approval returning to PENDING.
  const listed = await approvalsFor(approver, people.late.id, w.yesterday);
  const day = listed.items[0];
  if (!day?.derivationHash) throw new Error('fixture: late day is not completely calculated');
  const approved = await call<{ results: { outcome: string }[] }>(
    approver,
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
    throw new Error(`fixture: late approval was ${approved.results[0]?.outcome}`);
  }

  const policies = await call<AttendancePolicyListResponse>(
    w.owner,
    'GET',
    '/attendance/policies?limit=200',
  );
  const name = policyName('F4_RECALC');
  const recalc = policies.items.find((p) => p.name === name);
  if (!recalc) throw new Error('fixture: no F4 recalculation policy');

  return {
    ...w,
    manager,
    reader,
    approver,
    revocable,
    passwordOnly,
    recalcPolicy: { id: recalc.id, name },
    people,
  };
}

export { drainDerivation };
