import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AttendancePolicyRules,
  attendanceIdentitySchema,
  coverageAssignmentSchema,
  coverageRequirementSchema,
  createKioskDeviceResponseSchema,
  issuePinResponseSchema,
  kioskIdentifyResponseSchema,
} from '@iok/contracts';
import type request from 'supertest';
import type { ManualClock } from '../../src/common/clock.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { type Actor, actorWith } from './access.js';
import { signIn } from './identity.js';
import { enrollRequest, newKioskKey, TestKiosk } from './kiosk.js';
import { ackAttendance } from './notifications.js';
import { withPreviewToken } from './publication.js';
import { timetableClient } from './timetable.js';
import { addDays } from './work.js';

/**
 * Batch 4.4: a synthetic responsibility-check-in world through the real API (policies, people,
 * PINs, Phase 3 duties, coverage and publication, enrolled kiosks). Used by the race and
 * performance specs. Program names and labels are synthetic configuration.
 */
export interface PresenceMember {
  readonly id: string;
  readonly cred: { number: string; pin: string };
  readonly masjid: string;
  readonly office?: string;
}

const base = {
  rounding: 'NONE' as const,
  approval: { required: true, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: false },
};
export const PRESENCE_RULES = {
  ...base,
  recordingMethods: ['KIOSK'],
  kioskActions: ['PRESENCE'],
  presence: {
    windowBeforeMinutes: 30,
    windowAfterMinutes: 60,
    outsideWindow: 'FLAG',
    unscheduled: 'FLAG',
    notConfirmedException: true,
  },
} satisfies AttendancePolicyRules;
const TIMED_RULES = {
  ...base,
  recordingMethods: ['KIOSK', 'MANUAL'],
  kioskActions: ['CLOCK', 'BREAK'],
  timed: {
    graceLateMinutes: null,
    graceEarlyDepartureMinutes: null,
    earlyArrival: 'UNSCHEDULED',
    unscheduledTimed: 'FLAG',
  },
  breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
  session: { maxSessionMinutes: 600, longSessionMinutes: null, requiredBreaks: [] },
} satisfies AttendancePolicyRules;
const ORG_RULES = {
  ...base,
  recordingMethods: ['MANUAL'],
  kioskActions: [],
  session: { maxSessionMinutes: 960, longSessionMinutes: 600, requiredBreaks: [] },
} satisfies AttendancePolicyRules;

/** An instant in Toronto summer time (EDT, UTC−4). */
export const edt = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00.000-04:00`);

export async function presenceWorld(
  app: INestApplication,
  clock: ManualClock,
  start: string,
  /**
   * Kiosk capture performance remediation (O1 tests): `orgPolicy: 'PRESENCE'` binds the
   * organization level to the PRESENCE policy (default: NONE), so an assignment in a program
   * with no binding of its own resolves through the organization's id.
   */
  options: { readonly orgPolicy?: 'NONE' | 'PRESENCE' } = {},
) {
  const prisma = app.get(PrismaService);
  const t = timetableClient(app);
  let owner: Actor = await actorWith(app, ['OWNER'], 'Synthetic Owner');
  let signedInAt = clock.now().getTime();
  const d = (n: number) => addDays(start, n);
  const call = (actor: Actor) => t.call.bind(null, actor);
  const must = <T>(res: request.Response, status: number, parse: (v: unknown) => T): T => {
    if (res.status !== status) {
      throw new Error(`expected ${status}, got ${res.status}: ${res.text.slice(0, 600)}`);
    }
    return parse(res.body);
  };
  async function fresh(): Promise<Actor> {
    if (clock.now().getTime() - signedInAt >= 10 * 60_000) {
      owner = { user: owner.user, session: await signIn(app, owner.user) };
      signedInAt = clock.now().getTime();
    }
    return owner;
  }
  async function policy(mode: 'TIMED' | 'PRESENCE' | 'NONE', rules: AttendancePolicyRules) {
    return must(
      await call(owner)(
        'post',
        '/attendance/policies',
        {
          name: `Synthetic ${mode} ${t.letters()}`,
          reason: 'Synthetic test policy',
          revision: { mode, rules, effectiveFrom: d(1) },
        },
        randomUUID(),
      ),
      201,
      (v) => v as { id: string },
    ).id;
  }
  async function bind(policyId: string, level: string, targetId?: string) {
    must(
      await call(owner)(
        'post',
        '/attendance/policy-bindings',
        {
          policyId,
          level,
          ...(targetId ? { targetId } : {}),
          effectiveFrom: d(1),
          reason: 'Synthetic',
        },
        randomUUID(),
      ),
      201,
      (v) => v,
    );
  }

  const locationId = await t.location(owner);
  const masjid = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
  const office = await t.program(owner, `Synthetic Office ${t.letters()}`);
  const imamPosition = await t.position(owner, `Synthetic Imam ${t.letters()}`);
  const adminPosition = await t.position(owner, `Synthetic Administrator ${t.letters()}`);
  const presencePolicy = await policy('PRESENCE', PRESENCE_RULES);
  await bind(
    options.orgPolicy === 'PRESENCE' ? presencePolicy : await policy('NONE', ORG_RULES),
    'ORGANIZATION',
  );
  await bind(presencePolicy, 'PROGRAM', masjid);
  await bind(await policy('TIMED', TIMED_RULES), 'PROGRAM', office);

  const world = {
    prisma,
    t,
    masjid,
    office,
    imamPosition,
    adminPosition,
    owner: () => fresh(),
    call,
    must,
    async member(
      opts: {
        office?: boolean;
        supply?: boolean;
        programId?: string;
        age?: 'KNOWN_ADULT' | 'KNOWN_MINOR';
      } = {},
    ): Promise<PresenceMember> {
      const o = await fresh();
      const id = await t.person(o, opts.age ?? 'KNOWN_ADULT');
      const eng = await t.engagement(o, id, {
        kind: opts.supply ? 'TEMPORARY_PAID' : 'EMPLOYMENT',
        startDate: d(-60),
      });
      const m = (
        await t.assignment(o, eng.id, {
          positionId: imamPosition,
          programId: opts.programId ?? masjid,
          startDate: d(-60),
          ...(opts.supply ? { kind: 'SUPPLY_POOL' } : {}),
        })
      ).id;
      const off = opts.office
        ? (
            await t.assignment(o, eng.id, {
              positionId: adminPosition,
              programId: office,
              startDate: d(-60),
            })
          ).id
        : undefined;
      const identity = must(
        await call(o)('post', `/attendance/identities/${id}/number`, { reason: 'Synthetic' }),
        200,
        (v) => attendanceIdentitySchema.parse(v),
      );
      const issued = must(
        await call(o)(
          'post',
          `/attendance/identities/${id}/pin`,
          { reason: 'Synthetic' },
          randomUUID(),
        ),
        200,
        (v) => issuePinResponseSchema.parse(v),
      );
      return {
        id,
        cred: { number: identity.attendanceNumber as string, pin: issued.pin },
        masjid: m,
        ...(off ? { office: off } : {}),
      };
    },
    async duty(assignmentId: string, date: string, from: string, to: string, label = 'Synthetic') {
      return t.duty(await fresh(), {
        assignmentId,
        localDate: date,
        localStartTime: from,
        localEndTime: to,
        label,
      });
    },
    /** The publication request (with its preview token), ready to send. */
    async publicationBody(programId: string, date: string) {
      return withPreviewToken(t, await fresh(), ackAttendance({ programId, from: date, to: date }));
    },
    sendPublication(body: Record<string, unknown>) {
      return call(owner)('post', '/schedules/publications', body, randomUUID());
    },
    async publish(programId: string, date: string) {
      const body = await world.publicationBody(programId, date);
      must(await world.sendPublication(body), 201, (v) => v);
    },
    async releaseAndCover(
      occurrenceId: string,
      substituteAssignmentId: string,
      window: { from: string; to: string },
    ) {
      const o = await fresh();
      const req = coverageRequirementSchema.parse(
        must(
          await call(o)('post', `/schedules/occurrences/${occurrenceId}/coverage-requirements`, {
            reasonCategory: 'ILLNESS',
            releaseState: 'RELEASED',
            localStartTime: window.from,
            localEndTime: window.to,
          }),
          201,
          (v) => v,
        ),
      );
      return coverageAssignmentSchema.parse(
        must(
          await call(o)('post', `/schedules/coverage-requirements/${req.id}/assignments`, {
            substituteAssignmentId,
            localStartTime: window.from,
            localEndTime: window.to,
            payArrangement: 'SEPARATELY_PAID',
          }),
          201,
          (v) => v,
        ),
      );
    },
    async cancelDuty(occurrenceId: string) {
      const o = await fresh();
      const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
      must(
        await call(o)('post', `/schedules/occurrences/${occurrenceId}/cancel`, {
          version: occ.version,
          reasonCategory: 'SCHEDULE_CHANGE',
          reason: 'Synthetic cancellation',
        }),
        200,
        (v) => v,
      );
    },
    async moveDuty(occurrenceId: string, from: string, to: string) {
      const o = await fresh();
      const occ = await prisma.shiftOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
      must(
        await call(o)('patch', `/schedules/occurrences/${occurrenceId}`, {
          version: occ.version,
          localStartTime: from,
          localEndTime: to,
          reason: 'Synthetic re-time',
        }),
        200,
        (v) => v,
      );
    },
    async kiosk(actions: string[] = ['CLOCK', 'BREAK', 'PRESENCE']): Promise<TestKiosk> {
      const created = must(
        await call(await fresh())(
          'post',
          '/attendance/kiosks',
          {
            name: `Presence kiosk ${t.letters()}${randomUUID().slice(0, 4)}`,
            workLocationId: locationId,
            permittedActions: actions,
          },
          randomUUID(),
        ),
        201,
        (v) => createKioskDeviceResponseSchema.parse(v),
      );
      const key = await newKioskKey();
      const res = await enrollRequest(app, created.enrollmentCode, key, {
        'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
      });
      if (res.status !== 200) throw new Error(`enrollment failed: ${res.status}`);
      const k = new TestKiosk(app, created.device.id, key, 1);
      k.tick = () => clock.advance(1);
      return k;
    },
    async identify(k: TestKiosk, cred: { number: string; pin: string }) {
      return must(await k.identify(cred.number, cred.pin), 200, (v) =>
        kioskIdentifyResponseSchema.parse(v),
      );
    },
    async token(k: TestKiosk, cred: { number: string; pin: string }) {
      return (await world.identify(k, cred)).interactionToken;
    },
  };
  return world;
}
