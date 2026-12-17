import { randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { localInstant } from '../../src/lib/attendance';
import { E2E_DATABASE_URL } from '../env';
import {
  createAccount,
  db,
  loginViaApi,
  signedInAccount,
  tag,
  TestAuthenticator,
  totp,
} from './fixtures';
import { publish } from './schedule-world';
import { addDays, call, customRole, link, scopedAccount, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Phase 4.8 F1 attendance screens. Only synthetic people, programs and
 * accounts. Everything goes through the real API except:
 *
 * - the attendance policy rows (as in kiosk-world: the API only accepts policies effective from
 *   tomorrow, P4-D34), and roles, grants and the account link (as in scoped-world);
 * - the derivation drain: the API's background jobs are disabled under NODE_ENV=test, so the
 *   test runs the API's own built recompute job (apps/api/dist) once against the disposable e2e
 *   database — the same code the scheduler runs, not a re-implementation.
 *
 * People:
 * - `worker` (adult, paid): an assignment in Program A and one in Program B, a published duty in
 *   each yesterday, a closed session yesterday with one break, and an open session today. Linked
 *   to `employee` (the EMPLOYEE role: SELF attendance.read and schedules.read).
 * - `minor` (KNOWN_MINOR, age-protected): an assignment in Program A only.
 *
 * Readers: `owner` (ORGANIZATION: FULL views) and `programReader` (PROGRAM A only, no
 * `workforce.read_minors`: CLIPPED views, never the protected Person).
 */
export interface AttendanceWorld {
  readonly owner: Signed;
  readonly employee: Signed;
  readonly programReader: Signed;
  readonly worker: { id: string; name: string; programA: string; programB: string };
  readonly minor: { id: string; name: string };
  readonly programs: { a: { id: string; name: string }; b: { id: string; name: string } };
  readonly positions: { a: string; b: string };
  readonly yesterday: string;
  readonly attendanceNumber: string;
}

const TIMED_RULES = {
  rounding: 'NONE',
  approval: { required: true, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: true },
  recordingMethods: ['KIOSK', 'MANUAL'],
  kioskActions: ['CLOCK', 'BREAK'],
  timed: {
    graceLateMinutes: null,
    graceEarlyDepartureMinutes: null,
    earlyArrival: 'UNSCHEDULED',
    unscheduledTimed: 'FLAG',
  },
  breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
  session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
};

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

function at(date: string, time: string): string {
  const instant = localInstant(date, time);
  if (!instant.ok) throw new Error(`fixture time ${date} ${time} is ${instant.reason}`);
  return instant.iso;
}

async function bindTimedPolicy(owner: Signed, assignmentIds: readonly string[]): Promise<void> {
  const policyId = randomUUID();
  const from = addDays(today, -30);
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO attendance_policies (id, name, created_by_id) VALUES ($1, $2, $3)`,
      [policyId, `Synthetic attendance policy ${tag()}`, owner.account.id],
    );
    await client.query(
      `INSERT INTO attendance_policy_revisions
         (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
       VALUES ($1, $2, 1, $3::date, 'TIMED', $4::jsonb, 'Synthetic e2e fixture', $5)`,
      [randomUUID(), policyId, from, JSON.stringify(TIMED_RULES), owner.account.id],
    );
    for (const assignmentId of assignmentIds) {
      await client.query(
        `INSERT INTO attendance_policy_bindings
           (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id)
         VALUES ($1, $2, $3, 'ASSIGNMENT', $4, $5::date, 'Synthetic e2e fixture', $6)`,
        [randomUUID(), randomUUID(), policyId, assignmentId, from, owner.account.id],
      );
    }
    // A session takes its maximum length from the ORGANIZATION default (as in kiosk-world).
    const org = await client.query<{ id: string }>('SELECT id FROM organizations LIMIT 1');
    const orgId = org.rows[0]?.id;
    if (!orgId) throw new Error('the e2e database has no organization row');
    const existing = await client.query(
      `SELECT 1 FROM attendance_policy_bindings
       WHERE level = 'ORGANIZATION' AND target_id = $1 AND effective_to IS NULL`,
      [orgId],
    );
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO attendance_policy_bindings
           (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id)
         VALUES ($1, $2, $3, 'ORGANIZATION', $4, $5::date, 'Synthetic e2e fixture', $6)`,
        [randomUUID(), randomUUID(), policyId, orgId, from, owner.account.id],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** A manual attendance event recorded by the owner (MANUAL recording method). */
export async function manualEvent(
  owner: Signed,
  personId: string,
  type: 'CLOCK_IN' | 'CLOCK_OUT' | 'BREAK_START' | 'BREAK_END',
  occurredAt: string,
): Promise<void> {
  await call(
    owner,
    'POST',
    '/attendance/events',
    { personId, type, occurredAt, reason: 'Synthetic e2e fixture entry' },
    { key: true },
  );
}

/**
 * Runs the API's own recompute job (built in apps/api/dist by the e2e build) until no request is
 * left, so the day views show derived results. Same code as the production scheduler.
 */
interface PrismaLike {
  $disconnect(): Promise<void>;
}
interface ApiModules {
  PrismaService: new (config: { database: { url: string; healthTimeoutMs: number } }) => PrismaLike;
  PhysicalRecomputeJob: new (
    prisma: PrismaLike,
    clock: unknown,
    batchSize: number,
  ) => { run(): Promise<{ processed: number; failed: number }> };
  SystemClock: new () => unknown;
}

export async function drainDerivation(): Promise<void> {
  const dist = join(dirname(fileURLToPath(import.meta.url)), '../../../api/dist');
  const load = async (path: string): Promise<Partial<ApiModules>> =>
    (await import(pathToFileURL(join(dist, path)).href)) as Partial<ApiModules>;
  // Resolved from the API package (it is the API's dependency, not the web app's).
  const fromApi = createRequire(join(dist, 'main.js'));
  await import(pathToFileURL(fromApi.resolve('reflect-metadata')).href);
  const { PrismaService } = await load('prisma/prisma.service.js');
  const { PhysicalRecomputeJob } = await load('attendance-jobs/physical-recompute.job.js');
  const { SystemClock } = await load('common/clock.js');
  if (!PrismaService || !PhysicalRecomputeJob || !SystemClock) {
    throw new Error('build the API (apps/api/dist) before the attendance browser tests');
  }
  const prisma = new PrismaService({ database: { url: E2E_DATABASE_URL, healthTimeoutMs: 5000 } });
  try {
    const job = new PhysicalRecomputeJob(prisma, new SystemClock(), 100);
    for (let round = 0; round < 20; round += 1) {
      const outcome = await job.run();
      if (outcome.failed > 0) throw new Error(`derivation failed for ${outcome.failed} item(s)`);
      if (outcome.processed === 0) return;
    }
    throw new Error('derivation did not settle');
  } finally {
    await prisma.$disconnect();
  }
}

export async function buildAttendanceWorld(): Promise<AttendanceWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Attendance Owner ${tag()}` });
  const programA = `Synthetic School ${tag()}`;
  const programB = `Synthetic Masjid ${tag()}`;
  const a = await call<{ id: string }>(owner, 'POST', '/organization/programs', { name: programA });
  const b = await call<{ id: string }>(owner, 'POST', '/organization/programs', { name: programB });
  const posA = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `Teacher ${tag()}`,
  });
  const posB = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `Caretaker ${tag()}`,
  });

  const familyW = `Attend${letters()}`;
  const worker = await call<{ id: string }>(owner, 'POST', '/people', {
    legalGivenNames: 'Attendtest',
    legalFamilyName: familyW,
    ageCategory: 'KNOWN_ADULT',
  });
  const employment = await call<{ id: string }>(owner, 'POST', `/people/${worker.id}/engagements`, {
    kind: 'EMPLOYMENT',
    startDate: addDays(today, -120),
  });
  const asgA = await call<{ id: string }>(
    owner,
    'POST',
    `/engagements/${employment.id}/assignments`,
    {
      positionId: posA.id,
      programId: a.id,
      startDate: addDays(today, -90),
    },
  );
  const asgB = await call<{ id: string }>(
    owner,
    'POST',
    `/engagements/${employment.id}/assignments`,
    {
      positionId: posB.id,
      programId: b.id,
      startDate: addDays(today, -90),
    },
  );

  const familyM = `Attend${letters()}`;
  const minor = await call<{ id: string }>(owner, 'POST', '/people', {
    legalGivenNames: 'Minortest',
    legalFamilyName: familyM,
    ageCategory: 'KNOWN_MINOR',
  });
  const minorEngagement = await call<{ id: string }>(
    owner,
    'POST',
    `/people/${minor.id}/engagements`,
    { kind: 'VOLUNTEER', startDate: addDays(today, -120) },
  );
  await call(owner, 'POST', `/engagements/${minorEngagement.id}/assignments`, {
    positionId: posA.id,
    programId: a.id,
    startDate: addDays(today, -90),
  });

  await bindTimedPolicy(owner, [asgA.id, asgB.id]);
  const identity = await call<{ attendanceNumber: string }>(
    owner,
    'POST',
    `/attendance/identities/${worker.id}/number`,
    { reason: 'Synthetic e2e fixture' },
  );

  // Published duties yesterday: A 09:00–12:00, B 13:00–16:00.
  const yesterday = addDays(today, -1);
  // Past duties are an explicit, audited ORGANIZATION backfill (D5): they record no attendance.
  for (const [assignmentId, start, end, label] of [
    [asgA.id, '09:00', '12:00', 'Morning class'],
    [asgB.id, '13:00', '16:00', 'Afternoon caretaking'],
  ] as const) {
    await call(
      owner,
      'POST',
      '/schedules/occurrences',
      {
        assignmentId,
        localDate: yesterday,
        localStartTime: start,
        localEndTime: end,
        label,
        backfill: true,
        reason: 'Synthetic fixture backfill duty',
      },
      { key: true },
    );
  }
  const ack = ['UNDELIVERABLE_RECIPIENTS', 'STARTED_DUTY_CHANGE'];
  await publish(owner, a.id, yesterday, yesterday, ack);
  await publish(owner, b.id, yesterday, yesterday, ack);

  // Yesterday: one session 08:55–16:10 with a 12:00–12:30 break. Today: an open session.
  await manualEvent(owner, worker.id, 'CLOCK_IN', at(yesterday, '08:55'));
  await manualEvent(owner, worker.id, 'BREAK_START', at(yesterday, '12:00'));
  await manualEvent(owner, worker.id, 'BREAK_END', at(yesterday, '12:30'));
  await manualEvent(owner, worker.id, 'CLOCK_OUT', at(yesterday, '16:10'));
  const openAt = new Date(Math.max(Date.now() - 20 * 60_000, Date.parse(at(today, '00:01'))));
  await manualEvent(owner, worker.id, 'CLOCK_IN', openAt.toISOString());
  await drainDerivation();

  // The employee (SELF) account, linked to the worker.
  // EMPLOYEE does not require MFA; this account enrols voluntarily (as an employee may) so the
  // kiosk PIN step-up (password + authenticator code) can be exercised.
  const employeeAccount = await createAccount(['EMPLOYEE'], {
    displayName: `Attendtest ${tag()}`,
  });
  const employeeSession = await loginViaApi(employeeAccount);
  const employeeSigned = { session: employeeSession };
  const setup = await call<{ secret: string }>(employeeSigned, 'POST', '/auth/mfa/enrollment', {
    currentPassword: employeeAccount.password,
  });
  await call(employeeSigned, 'POST', '/auth/mfa/enrollment/confirm', { code: totp(setup.secret) });
  const employee: Signed = {
    account: employeeAccount,
    session: employeeSession,
    phone: new TestAuthenticator(setup.secret),
    cookieValue: employeeSession.cookie.replace(/^iok_session=/, ''),
  };
  await link(employee.account.id, worker.id);

  // A Program A reader: attendance, schedules and workforce read, PROGRAM scope only.
  const readerRole = await customRole(
    'Program attendance reader',
    ['attendance.read', 'schedules.read', 'workforce.read'],
    ['PROGRAM'],
  );
  const programReader = await scopedAccount('Program Reader', [
    { roleId: readerRole, scopeType: 'PROGRAM', scopeId: a.id },
  ]);

  return {
    owner,
    employee,
    programReader,
    worker: {
      id: worker.id,
      name: `Attendtest ${familyW}`,
      programA: asgA.id,
      programB: asgB.id,
    },
    minor: { id: minor.id, name: `Minortest ${familyM}` },
    programs: { a: { id: a.id, name: programA }, b: { id: b.id, name: programB } },
    positions: { a: posA.id, b: posB.id },
    yesterday,
    attendanceNumber: identity.attendanceNumber,
  };
}
