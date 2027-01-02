import { randomInt } from 'node:crypto';
import { nextEmployeeId, signedInAccount, tag } from './fixtures';
import { publish } from './schedule-world';
import { addDays, call, type Signed, today } from './scoped-world';
import { bindSyntheticTimedPolicy } from './timed-policy';

/**
 * Synthetic world for the Imam PRESENCE exception browser tests (Stage 1: automatic TIMED
 * coverage). Only synthetic people, programs, locations and a test kiosk device. Everything goes
 * through the real API except the attendance policy rows (timed-policy.ts: the API only accepts
 * policies effective from tomorrow, P4-D34).
 *
 * - Programs `masjid` and `office`, both linked to the work locations `hall` and `campus`.
 * - `mixed`: an Imam assignment in the masjid (PRESENCE 30/10) and a teacher assignment in the
 *   office (TIMED).
 * - `imam`: an Imam assignment in the masjid only (PRESENCE 30/10).
 * - A kiosk device at the hall with clock, break and presence actions (enrolled by the browser).
 */
export interface Kiosker {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly attendanceNumber: string;
  readonly pin: string;
  readonly masjidAssignment: string;
}

export interface PresenceWorld {
  readonly owner: Signed;
  readonly hall: { readonly id: string; readonly name: string };
  readonly campus: { readonly id: string; readonly name: string };
  readonly masjid: { readonly id: string; readonly name: string };
  readonly device: { readonly id: string; readonly code: string; readonly name: string };
  readonly mixed: Kiosker;
  readonly imam: Kiosker;
}

function letters(n = 10): string {
  return Array.from({ length: n }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

/** The organization's local calendar date (America/Toronto), `YYYY-MM-DD`, of an instant. */
export function localDateOf(instant: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

/** The organization's local wall-clock time (America/Toronto), `HH:MM`, of an instant. */
export function localTime(instant: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Toronto',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
}

export async function buildPresenceWorld(): Promise<PresenceWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Imam Owner ${tag()}` });
  const masjidName = `Synthetic Masjid ${tag()}`;
  const masjid = await call<{ id: string }>(owner, 'POST', '/organization/programs', {
    name: masjidName,
  });
  const office = await call<{ id: string }>(owner, 'POST', '/organization/programs', {
    name: `Synthetic School ${tag()}`,
  });
  const imamPosition = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `Imam ${tag()}`,
  });
  const teacherPosition = await call<{ id: string }>(owner, 'POST', '/organization/positions', {
    title: `Teacher ${tag()}`,
  });
  const hallName = `Synthetic Masjid Hall ${tag()}`;
  const campusName = `Synthetic Campus ${tag()}`;
  const hall = await call<{ id: string }>(owner, 'POST', '/organization/work-locations', {
    name: hallName,
  });
  const campus = await call<{ id: string }>(owner, 'POST', '/organization/work-locations', {
    name: campusName,
  });
  for (const programId of [masjid.id, office.id]) {
    for (const workLocationId of [hall.id, campus.id]) {
      await call(
        owner,
        'POST',
        `/organization/programs/${programId}/work-locations`,
        { workLocationId, startDate: addDays(today, -60) },
        { key: true },
      );
    }
  }

  async function person(given: string, withOffice: boolean): Promise<Kiosker> {
    const family = `Imam${letters()}`;
    const created = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(7),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory: 'KNOWN_ADULT',
    });
    const engagement = await call<{ id: string }>(
      owner,
      'POST',
      `/people/${created.id}/engagements`,
      { kind: 'EMPLOYMENT', startDate: addDays(today, -120) },
    );
    const imamAssignment = await call<{ id: string }>(
      owner,
      'POST',
      `/engagements/${engagement.id}/assignments`,
      { positionId: imamPosition.id, programId: masjid.id, startDate: addDays(today, -90) },
    );
    await bindSyntheticTimedPolicy(owner, 'PRESENCE_30_10', [imamAssignment.id]);
    if (withOffice) {
      const teaching = await call<{ id: string }>(
        owner,
        'POST',
        `/engagements/${engagement.id}/assignments`,
        { positionId: teacherPosition.id, programId: office.id, startDate: addDays(today, -90) },
      );
      await bindSyntheticTimedPolicy(owner, 'CORRECTIONS_OFF', [teaching.id]);
    }
    const identity = await call<{ attendanceNumber: string }>(
      owner,
      'GET',
      `/attendance/identities?personId=${created.id}`,
    );
    const issued = await call<{ pin: string }>(
      owner,
      'POST',
      `/attendance/identities/${created.id}/pin`,
      { reason: 'Synthetic e2e fixture' },
      { key: true },
    );
    return {
      id: created.id,
      name: `${given} ${family}`,
      displayName: `${given} ${family[0]}.`,
      attendanceNumber: identity.attendanceNumber,
      pin: issued.pin,
      masjidAssignment: imamAssignment.id,
    };
  }

  const mixed = await person('Mixedtest', true);
  const imam = await person('Imamtest', false);

  const deviceName = `Synthetic hall tablet ${tag()}`;
  const created = await call<{ device: { id: string }; enrollmentCode: string }>(
    owner,
    'POST',
    '/attendance/kiosks',
    {
      name: deviceName,
      workLocationId: hall.id,
      permittedActions: ['CLOCK', 'BREAK', 'PRESENCE'],
    },
    { key: true },
  );

  return {
    owner,
    hall: { id: hall.id, name: hallName },
    campus: { id: campus.id, name: campusName },
    masjid: { id: masjid.id, name: masjidName },
    device: { id: created.device.id, code: created.enrollmentCode, name: deviceName },
    mixed,
    imam,
  };
}

/**
 * A published Dhuhr duty at the hall from `startAt` (not yet started) to `endAt`, on the local date
 * of its start; it ends the next local day (overnight) when the two instants straddle midnight.
 */
export async function publishDhuhr(
  w: PresenceWorld,
  startAt: Date,
  endAt: Date,
  assignmentIds: readonly string[],
): Promise<string> {
  const localDate = localDateOf(startAt);
  const endDayOffset = localDateOf(endAt) === localDate ? 0 : 1;
  for (const assignmentId of assignmentIds) {
    await call(
      w.owner,
      'POST',
      '/schedules/occurrences',
      {
        assignmentId,
        localDate,
        localStartTime: localTime(startAt),
        localEndTime: localTime(endAt),
        endDayOffset,
        label: 'Dhuhr',
        workLocationId: w.hall.id,
        reason: 'Synthetic fixture duty',
      },
      { key: true },
    );
  }
  await publish(w.owner, w.masjid.id, localDate, localDate);
  return localDate;
}
