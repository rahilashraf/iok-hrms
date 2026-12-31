import { randomInt } from 'node:crypto';
import { signedInAccount, tag, nextEmployeeId } from './fixtures';
import { addDays, call, type Signed, today } from './scoped-world';
import { bindSyntheticTimedPolicy } from './timed-policy';

/**
 * Synthetic world for the Batch 4.7A kiosk browser tests. Only synthetic data: a synthetic
 * Person, a synthetic 7-digit employee ID and a server-generated random PIN (never a fixed PIN in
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

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

/**
 * `employeeId`: a specific synthetic employee ID (for example one with leading zeros, or ten
 * digits) instead of the next free 7-digit one. The caller keeps it unique.
 */
export async function buildKioskWorld(opts: { employeeId?: string } = {}): Promise<KioskWorld> {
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
  // The kiosk tests use a 7-digit employee ID (5 to 10 digits are accepted).
  const employeeId = opts.employeeId ?? (await nextEmployeeId(7));
  const person = await call<{ id: string }>(owner, 'POST', '/people', {
    employeeId,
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

  await bindSyntheticTimedPolicy(owner, 'CORRECTIONS_OFF', [assignment.id]);

  // ID-1: the employee ID given at profile creation is the kiosk identifier.
  const identity = await call<{ attendanceNumber: string }>(
    owner,
    'GET',
    `/attendance/identities?personId=${person.id}`,
  );
  if (identity.attendanceNumber !== employeeId) throw new Error('employee ID not used at kiosk');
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
