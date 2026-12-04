import { randomInt, randomUUID } from 'node:crypto';
import { db, signedInAccount, tag } from './fixtures';
import { addDays, call, type Signed, today } from './scoped-world';

/**
 * Synthetic world for the Batch 4.7A kiosk browser tests. Only synthetic data: a synthetic
 * Person, a generated attendance number and a server-generated random PIN (never a fixed PIN in
 * source), and a test kiosk device enrolled by the browser under test.
 *
 * Everything goes through the real API except the attendance policy, which is a fixture row: the
 * API only accepts policies that take effect from tomorrow (P4-D34), and the browser test needs
 * one in force today. The rows are inserted (never updated) through the database's own
 * append-only guards, as other suites insert role and grant fixtures.
 */
export interface KioskWorld {
  readonly owner: Signed;
  readonly locationId: string;
  readonly person: { id: string; given: string; family: string; displayName: string };
  readonly attendanceNumber: string;
  readonly pin: string;
}

const TIMED_RULES = {
  rounding: 'NONE',
  approval: { required: true, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: false },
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

export async function buildKioskWorld(): Promise<KioskWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Kiosk Owner ${tag()}` });
  const program = await call<{ id: string }>(owner, 'POST', '/organization/programs', {
    name: `Synthetic Kiosk Program ${tag()}`,
  });
  const position = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `Kiosk Staff ${tag()}`,
  });
  const location = await call<{ id: string }>(owner, 'POST', '/organization/work-locations', {
    name: `Synthetic Entrance ${tag()}`,
  });

  const given = 'Kiosktest';
  const family = `Synth${letters()}`;
  const person = await call<{ id: string }>(owner, 'POST', '/people', {
    legalGivenNames: given,
    legalFamilyName: family,
    ageCategory: 'KNOWN_ADULT',
  });
  const engagement = await call<{ id: string }>(owner, 'POST', `/people/${person.id}/engagements`, {
    kind: 'VOLUNTEER',
    startDate: addDays(today, -120),
  });
  const assignment = await call<{ id: string }>(
    owner,
    'POST',
    `/engagements/${engagement.id}/assignments`,
    { positionId: position.id, programId: program.id, startDate: addDays(today, -90) },
  );

  const policyId = randomUUID();
  const from = addDays(today, -30);
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO attendance_policies (id, name, created_by_id) VALUES ($1, $2, $3)`,
      [policyId, `Synthetic kiosk policy ${tag()}`, owner.account.id],
    );
    await client.query(
      `INSERT INTO attendance_policy_revisions
         (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
       VALUES ($1, $2, 1, $3::date, 'TIMED', $4::jsonb, 'Synthetic e2e fixture', $5)`,
      [randomUUID(), policyId, from, JSON.stringify(TIMED_RULES), owner.account.id],
    );
    await client.query(
      `INSERT INTO attendance_policy_bindings
         (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id)
       VALUES ($1, $2, $3, 'ASSIGNMENT', $4, $5::date, 'Synthetic e2e fixture', $6)`,
      [randomUUID(), randomUUID(), policyId, assignment.id, from, owner.account.id],
    );
    // A new session takes its maximum length from the ORGANIZATION default (4.3-Q3: no default
    // is invented). Bind the same synthetic policy there unless the organization already has one.
    // Note: binding rows are append-only, so this default stays in the disposable e2e database
    // (recreated by e2e/prepare-db.ts for every run) for the rest of the run. No other browser
    // suite captures attendance or relies on the organization having no default.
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

  const identity = await call<{ attendanceNumber: string }>(
    owner,
    'POST',
    `/attendance/identities/${person.id}/number`,
    { reason: 'Synthetic e2e fixture' },
  );
  const issued = await call<{ pin: string }>(
    owner,
    'POST',
    `/attendance/identities/${person.id}/pin`,
    { reason: 'Synthetic e2e fixture' },
    { key: true },
  );
  return {
    owner,
    locationId: location.id,
    person: { id: person.id, given, family, displayName: `${given} ${family[0]}.` },
    attendanceNumber: identity.attendanceNumber,
    pin: issued.pin,
  };
}

/** A new test kiosk device and its one-time enrollment code. */
export async function newKioskDevice(
  world: KioskWorld,
  permittedActions: ('CLOCK' | 'BREAK' | 'PRESENCE')[] = ['CLOCK', 'BREAK'],
): Promise<{ id: string; code: string }> {
  const created = await call<{ device: { id: string }; enrollmentCode: string }>(
    world.owner,
    'POST',
    '/attendance/kiosks',
    { name: `Synthetic tablet ${tag()}`, workLocationId: world.locationId, permittedActions },
    { key: true },
  );
  return { id: created.device.id, code: created.enrollmentCode };
}

export async function suspendKioskDevice(
  world: KioskWorld,
  deviceId: string,
  suspend: boolean,
): Promise<void> {
  const device = await call<{ version: number }>(
    world.owner,
    'GET',
    `/attendance/kiosks/${deviceId}`,
  );
  await call(
    world.owner,
    'POST',
    `/attendance/kiosks/${deviceId}/${suspend ? 'suspend' : 'resume'}`,
    {
      version: device.version,
      reason: 'Synthetic e2e fixture',
    },
  );
}

export async function revokeKioskDevice(world: KioskWorld, deviceId: string): Promise<void> {
  const device = await call<{ version: number }>(
    world.owner,
    'GET',
    `/attendance/kiosks/${deviceId}`,
  );
  await call(world.owner, 'POST', `/attendance/kiosks/${deviceId}/revoke`, {
    version: device.version,
    reason: 'Synthetic e2e fixture',
  });
}

/** A six-digit PIN that is not the issued one (for the generic-failure test). */
export function otherPin(pin: string): string {
  const last = (Number(pin[5]) + 5) % 10;
  return `${pin.slice(0, 5)}${last}`;
}
