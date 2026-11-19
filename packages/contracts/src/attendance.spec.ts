import { describe, expect, it } from 'vitest';
import {
  ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS,
  type AttendancePolicyRules,
  createAttendancePolicyBindingRequestSchema,
  createAttendancePolicyRequestSchema,
  createAttendancePolicyRevisionRequestSchema,
} from './attendance.js';

const base = {
  rounding: 'NONE' as const,
  approval: { required: true, blockingExceptionTypes: ['MISSING_CLOCK_OUT' as const] },
  corrections: { employeeRequestsEnabled: true },
};

const timedRules: AttendancePolicyRules = {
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
  session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
};

const presenceRules: AttendancePolicyRules = {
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
};

const create = (mode: string, rules: unknown) =>
  createAttendancePolicyRequestSchema.safeParse({
    name: 'Synthetic policy',
    reason: 'Synthetic test',
    revision: { mode, rules, effectiveFrom: '2027-01-02' },
  });

describe('attendance policy contracts (Batch 4.1)', () => {
  it('accepts valid TIMED, PRESENCE and NONE policies', () => {
    expect(create('TIMED', timedRules).success).toBe(true);
    expect(create('PRESENCE', presenceRules).success).toBe(true);
    expect(
      create('NONE', { ...base, recordingMethods: ['MANUAL'], kioskActions: [] }).success,
    ).toBe(true);
  });

  it('accepts only the approved fixed values (rejected alternatives are not configurable)', () => {
    expect(create('TIMED', { ...timedRules, rounding: 'NEAREST_15' }).success).toBe(false);
    expect(
      create('TIMED', {
        ...timedRules,
        timed: { ...timedRules.timed, earlyArrival: 'ATTRIBUTE_TO_NEXT_SEGMENT' },
      }).success,
    ).toBe(false);
    expect(
      create('PRESENCE', {
        ...presenceRules,
        presence: { ...presenceRules.presence, outsideWindow: 'REFUSE' },
      }).success,
    ).toBe(false);
    expect(
      create('PRESENCE', {
        ...presenceRules,
        presence: { ...presenceRules.presence, unscheduled: 'REFUSE' },
      }).success,
    ).toBe(false);
  });

  it('validates field compatibility with the mode', () => {
    expect(create('TIMED', { ...timedRules, session: undefined }).success).toBe(false);
    expect(create('TIMED', { ...timedRules, presence: presenceRules.presence }).success).toBe(
      false,
    );
    expect(create('PRESENCE', { ...presenceRules, timed: timedRules.timed }).success).toBe(false);
    expect(create('NONE', { ...base, recordingMethods: ['KIOSK'], kioskActions: [] }).success).toBe(
      false,
    );
    expect(create('TIMED', { ...timedRules, kioskActions: ['CLOCK'] }).success).toBe(false);
    expect(
      create('TIMED', { ...timedRules, recordingMethods: ['MANUAL'], kioskActions: ['CLOCK'] })
        .success,
    ).toBe(false);
  });

  it('never fills in documented defaults and rejects unknown fields', () => {
    expect(ATTENDANCE_POLICY_DOCUMENTED_DEFAULTS).toEqual({
      maxSessionMinutes: 960,
      presenceWindowBeforeMinutes: 30,
      presenceWindowAfterMinutes: 60,
    });
    const { session: _session, ...withoutSession } = timedRules;
    expect(create('TIMED', withoutSession).success).toBe(false);
    expect(create('TIMED', { ...timedRules, overtime: { after: 40 } }).success).toBe(false);
    expect(
      create('TIMED', {
        ...timedRules,
        session: { maxSessionMinutes: 960, longSessionMinutes: 960, requiredBreaks: [] },
      }).success,
    ).toBe(false);
  });

  it('refuses the inactive DEPARTMENT level and requires a target below ORGANIZATION', () => {
    const binding = (level: string, targetId?: string) =>
      createAttendancePolicyBindingRequestSchema.safeParse({
        policyId: '0193c000-0000-7000-8000-000000000001',
        level,
        ...(targetId ? { targetId } : {}),
        effectiveFrom: '2027-01-02',
        reason: 'Synthetic',
      });
    expect(binding('DEPARTMENT', '0193c000-0000-7000-8000-000000000002').success).toBe(false);
    expect(binding('PROGRAM').success).toBe(false);
    expect(binding('ORGANIZATION').success).toBe(true);
    expect(binding('PROGRAM', '0193c000-0000-7000-8000-000000000002').success).toBe(true);
  });

  it('revision requests carry the policy version and are strict', () => {
    const ok = createAttendancePolicyRevisionRequestSchema.safeParse({
      version: 1,
      mode: 'TIMED',
      rules: timedRules,
      effectiveFrom: '2027-02-01',
      reason: 'Synthetic',
    });
    expect(ok.success).toBe(true);
    expect(
      createAttendancePolicyRevisionRequestSchema.safeParse({
        mode: 'TIMED',
        rules: timedRules,
        effectiveFrom: '2027-02-01',
        reason: 'Synthetic',
      }).success,
    ).toBe(false);
  });
});
