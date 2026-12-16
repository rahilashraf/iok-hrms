import type { AttendancePolicyRules } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import type { PolicyFacts } from '../attendance/policy-resolution.js';
import type {
  AuthorizationFact,
  DecisionFact,
  SegmentFact,
  SessionFact,
  StoredAllocation,
  WindowInputs,
} from './derivation-inputs.js';
import { authorizationInForce, deriveWindow } from './derive.js';

/**
 * Batch 4.5A: the pure derivation over synthetic snapshots (no database). Covers what the
 * integration suite cannot set up through the API: fail-closed UNDERIVABLE inputs, exact
 * revocation and approval boundaries, every authorization kind, daylight saving, cosmetic versus
 * material hash changes, and provisional days.
 */
const ORG = '0193c000-0000-7000-8000-000000000001';
const P = '0193c000-0000-7000-8000-0000000000e1';
const A = '0193c000-0000-7000-8000-0000000000a1'; // School
const B = '0193c000-0000-7000-8000-0000000000a2'; // Hifdh
const PS = '0193c000-0000-7000-8000-0000000000c1';
const PH = '0193c000-0000-7000-8000-0000000000c2';
const POS = '0193c000-0000-7000-8000-0000000000b1';
const H = 3_600_000;
const MIN = 60_000;
const at = (date: string, hhmm: string, off = '-04:00') =>
  Date.parse(`${date}T${hhmm}:00.000${off}`);
const D = '2027-06-15';

const timedRules = (
  classification: 'PAID' | 'UNPAID',
  grace: number | null = null,
): AttendancePolicyRules => ({
  recordingMethods: ['KIOSK', 'MANUAL'],
  kioskActions: ['CLOCK', 'BREAK'],
  rounding: 'NONE',
  approval: { required: true, blockingExceptionTypes: [] },
  corrections: { employeeRequestsEnabled: false },
  timed: {
    graceLateMinutes: grace,
    graceEarlyDepartureMinutes: grace,
    earlyArrival: 'UNSCHEDULED',
    unscheduledTimed: 'FLAG',
  },
  breaks: { kioskBreaksEnabled: true, classification },
  session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
});

function facts(): PolicyFacts {
  const ctx = (program: string) => [
    {
      positionId: POS,
      programId: program,
      reliable: true,
      provenance: 'CREATED',
      validFrom: null,
      validTo: null,
      fromDate: null,
      toDate: null,
    },
  ];
  const assignment = (id: string, program: string) => ({
    assignmentId: id,
    personId: P,
    positionId: POS,
    programId: program,
    startDate: '2027-01-01',
    endDate: null,
    status: 'ACTIVE',
    intervals: ctx(program),
  });
  const binding = (level: 'PROGRAM' | 'ORGANIZATION', target: string, policy: string) => ({
    id: `${policy}-b`,
    policyId: policy,
    level,
    targetId: target,
    effectiveFrom: '2027-01-01',
    effectiveTo: null,
  });
  const revision = (policy: string, mode: 'TIMED' | 'NONE', rules: AttendancePolicyRules) => [
    {
      id: `${policy}-r`,
      policyId: policy,
      revision: 1,
      effectiveFrom: '2027-01-01',
      effectiveTo: null,
      mode,
      rules,
    },
  ];
  return {
    organizationId: ORG,
    assignments: new Map([
      [A, assignment(A, PS)],
      [B, assignment(B, PH)],
    ]),
    bindings: new Map([
      [`PROGRAM:${PS}`, [binding('PROGRAM', PS, 'pS')]],
      [`PROGRAM:${PH}`, [binding('PROGRAM', PH, 'pH')]],
      [`ORGANIZATION:${ORG}`, [binding('ORGANIZATION', ORG, 'pO')]],
    ]),
    revisions: new Map([
      ['pS', revision('pS', 'TIMED', timedRules('UNPAID'))],
      ['pH', revision('pH', 'TIMED', timedRules('UNPAID'))],
      [
        'pO',
        revision('pO', 'NONE', {
          ...timedRules('UNPAID'),
          breaks: undefined,
          timed: undefined,
        }),
      ],
    ]),
  };
}

let fp = 0;
function segment(
  assignmentId: string,
  program: string,
  start: number,
  end: number,
  over: Partial<SegmentFact> = {},
): SegmentFact {
  const occ =
    over.occurrenceId ?? `0193c000-0000-7000-8000-${(++fp).toString(16).padStart(12, '0')}`;
  const fingerprint = Buffer.alloc(32, 0);
  fingerprint.write(`${occ}:${start}:${end}`.slice(0, 32));
  return {
    key: `ORIGINAL:${occ}:-:${start}:${end}`,
    role: 'ORIGINAL',
    occurrenceId: occ,
    occurrenceRevision: 2,
    assignmentId,
    programId: program,
    workLocationId: null,
    slotId: null,
    coverageAssignmentId: null,
    coverageRevision: null,
    releaseRequests: [],
    localDate: D,
    start,
    end,
    fingerprint,
    resolution: {
      ok: true,
      revisionId: assignmentId === A ? 'pS-r' : 'pH-r',
      mode: 'TIMED',
      classification: 'UNPAID',
      graceLateMinutes: null,
      graceEarlyMinutes: null,
    },
    ...over,
  };
}

function session(
  start: number,
  end: number | null,
  breaks: [number, number][] = [],
  over: Partial<SessionFact> = {},
): SessionFact {
  return {
    id: over.id ?? `0193c000-0000-7000-8000-${(++fp).toString(16).padStart(12, '0')}`,
    ownerDate: D,
    status: end === null ? 'OPEN' : 'CLOSED',
    start,
    end,
    horizon: start + 16 * H,
    startEventId: '0193c000-0000-7000-8000-00000000e001',
    endEventId: end === null ? null : '0193c000-0000-7000-8000-00000000e002',
    rulesRevisionId: 'pO-r',
    breaks: breaks.map(([s, e], k) => ({ id: `brk-${k}`, start: s, end: e })),
    startLocationId: null,
    endLocationId: null,
    declaredAssignmentId: null,
    ...over,
  };
}

function auth(over: Partial<AuthorizationFact> = {}): AuthorizationFact {
  return {
    id: '0193c000-0000-7000-8000-00000000f001',
    assignmentA: A < B ? A : B,
    assignmentB: A < B ? B : A,
    programA: A < B ? PS : PH,
    programB: A < B ? PH : PS,
    kind: 'STANDING',
    validFrom: null,
    validTo: null,
    approverScope: 'PROGRAM',
    approvedAt: at('2027-01-01', '00:00'),
    revokedAt: null,
    occurrences: new Map(),
    coverages: new Map(),
    ...over,
  };
}

function inputs(over: Partial<WindowInputs> = {}): WindowInputs {
  return {
    personId: P,
    timeZone: 'America/Toronto',
    center: D,
    owners: [D],
    aggregateDates: [D],
    sessions: [],
    segments: [],
    authorizations: [],
    orgManagedSlots: new Set(),
    occurrenceIntervals: new Map(),
    sessionRules: new Map([
      [
        'pO-r',
        {
          classification: null,
          rules: {
            session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
          } as unknown as AttendancePolicyRules,
        },
      ],
    ]),
    presence: [],
    confirmations: new Map(),
    storedAllocations: [],
    decisions: [],
    storedDayStates: new Map(),
    assignments: new Map([
      [A, { id: A, startDate: '2027-01-01', endDate: null, status: 'ACTIVE', volunteer: false }],
      [B, { id: B, startDate: '2027-01-01', endDate: null, status: 'ACTIVE', volunteer: false }],
    ]),
    policyFacts: facts(),
    existingAssignmentDays: new Set(),
    confirmationDates: new Set(),
    openPromptDates: new Set(),
    ...over,
  };
}

const canonical = (extra: Partial<WindowInputs> = {}, sOver: Partial<SegmentFact> = {}) => {
  const school = segment(A, PS, at(D, '08:30'), at(D, '15:30'), {
    occurrenceId: '0193c000-0000-7000-8000-00000000aaaa',
    ...sOver,
  });
  const hifdh = segment(B, PH, at(D, '11:00'), at(D, '13:00'), {
    occurrenceId: '0193c000-0000-7000-8000-00000000bbbb',
  });
  return inputs({
    sessions: [
      session(at(D, '08:30'), at(D, '15:30'), [], { id: '0193c000-0000-7000-8000-00000000cccc' }),
    ],
    segments: [school, hifdh],
    authorizations: [auth()],
    ...extra,
  });
};

describe('deriveWindow (pure, Batch 4.5A)', () => {
  it('canonical School/Hifdh: unique 7 h, attributed 7 h + 2 h, scheduled 7 h unique / 9 h attributed; deterministic hashes', () => {
    const r = deriveWindow(canonical(), new Set());
    const [o] = r.owners;
    expect([o!.state, o!.physicalMs, o!.netUniqueMs, o!.uniqueScheduledMs]).toEqual([
      'FULL',
      7 * H,
      7 * H,
      7 * H,
    ]);
    const byA = new Map(r.assignmentDays.map((x) => [x.assignmentId, x]));
    expect([byA.get(A)!.attributedMs, byA.get(B)!.attributedMs]).toEqual([7 * H, 2 * H]);
    expect(byA.get(A)!.attributedScheduledMs + byA.get(B)!.attributedScheduledMs).toBe(9 * H);
    const again = deriveWindow(canonical(), new Set());
    expect(again.owners[0]!.hash!.equals(o!.hash!)).toBe(true);
    expect(again.assignmentDays.map((x) => x.hash!.toString('hex'))).toEqual(
      r.assignmentDays.map((x) => x.hash!.toString('hex')),
    );
  });

  it('cosmetic: a new occurrence or coverage revision with the same fingerprint changes no hash; a material re-time does', () => {
    const base = deriveWindow(canonical(), new Set());
    const cosmetic = deriveWindow(
      canonical({}, { occurrenceRevision: 7, coverageRevision: null }),
      new Set(),
    );
    expect(cosmetic.owners[0]!.hash!.equals(base.owners[0]!.hash!)).toBe(true);
    const fp2 = Buffer.alloc(32, 7);
    const material = deriveWindow(
      canonical({}, { end: at(D, '15:00'), fingerprint: fp2 }),
      new Set(),
    );
    expect(material.owners[0]!.hash!.equals(base.owners[0]!.hash!)).toBe(false);
  });

  it('Q2 boundaries: revoked at 12:00 → [11:00,12:00) AUTHORIZED, [12:00,13:00) UNAUTHORIZED; approved at 12:00 → the reverse', () => {
    const revoked = deriveWindow(
      canonical({ authorizations: [auth({ revokedAt: at(D, '12:00') })] }),
      new Set(),
    );
    const h1 = revoked.owners[0]!.allocations.filter((a) => a.segment?.assignmentId === B);
    expect(h1.map((a) => [a.start, a.overlapStatus])).toEqual([
      [at(D, '11:00'), 'AUTHORIZED'],
      [at(D, '12:00'), 'UNAUTHORIZED'],
    ]);
    const approved = deriveWindow(
      canonical({ authorizations: [auth({ approvedAt: at(D, '12:00') })] }),
      new Set(),
    );
    const h2 = approved.owners[0]!.allocations.filter((a) => a.segment?.assignmentId === B);
    expect(h2.map((a) => [a.start, a.overlapStatus])).toEqual([
      [at(D, '11:00'), 'UNAUTHORIZED'],
      [at(D, '12:00'), 'AUTHORIZED'],
    ]);
    expect(
      approved.owners[0]!.exceptions.filter((e) => e.type === 'UNAUTHORIZED_OVERLAP'),
    ).toHaveLength(2);
  });

  it('authorization applicability: programs, TEMPORARY validity, organization-managed slots and ONE_TIME naming', () => {
    const s = segment(A, PS, at(D, '08:00'), at(D, '10:00'));
    const h = segment(B, PH, at(D, '09:00'), at(D, '11:00'));
    const t = at(D, '09:30');
    const none = new Set<string>();
    const occ = new Map();
    expect(authorizationInForce(auth(), s, h, t, none, occ)).toBe(true);
    expect(authorizationInForce(auth({ programA: PH, programB: PS }), s, h, t, none, occ)).toBe(
      false,
    );
    expect(
      authorizationInForce(
        auth({ kind: 'TEMPORARY', validFrom: '2027-06-16', validTo: '2027-06-20' }),
        s,
        h,
        t,
        none,
        occ,
      ),
    ).toBe(false);
    expect(
      authorizationInForce(
        auth({ kind: 'TEMPORARY', validFrom: D, validTo: D }),
        s,
        h,
        t,
        none,
        occ,
      ),
    ).toBe(true);
    expect(
      authorizationInForce(auth({ kind: 'STANDING', validFrom: '2027-06-16' }), s, h, t, none, occ),
    ).toBe(false);
    const slotted = { ...s, slotId: 'slot-1' };
    expect(authorizationInForce(auth(), slotted, h, t, new Set(['slot-1']), occ)).toBe(false);
    expect(
      authorizationInForce(
        auth({ approverScope: 'ORGANIZATION' }),
        slotted,
        h,
        t,
        new Set(['slot-1']),
        occ,
      ),
    ).toBe(true);
    const whole = new Map([
      [s.occurrenceId, { start: s.start, end: s.end }],
      [h.occurrenceId, { start: h.start, end: h.end }],
    ]);
    const oneTime = auth({
      kind: 'ONE_TIME',
      occurrences: new Map([
        [s.occurrenceId, { start: s.start, end: s.end }],
        [h.occurrenceId, { start: h.start, end: h.end }],
      ]),
    });
    expect(authorizationInForce(oneTime, s, h, t, none, whole)).toBe(true);
    expect(
      authorizationInForce(
        auth({
          kind: 'ONE_TIME',
          occurrences: new Map([[s.occurrenceId, { start: s.start, end: s.end }]]),
        }),
        s,
        h,
        t,
        none,
        whole,
      ),
    ).toBe(false);
  });

  it('Q7/Q11: a segment whose policy cannot be established makes the day UNDERIVABLE — no allocation, no zero, no exception', () => {
    const bad = canonical();
    const segs = bad.segments.map((s, k) =>
      k === 1 ? { ...s, resolution: { ok: false as const, code: 'POLICY_CONTEXT_UNRELIABLE' } } : s,
    );
    const r = deriveWindow({ ...bad, segments: segs }, new Set());
    expect([r.owners[0]!.state, r.owners[0]!.underivableCode, r.owners[0]!.hash]).toEqual([
      'UNDERIVABLE',
      'POLICY_CONTEXT_UNRELIABLE',
      null,
    ]);
    expect(r.owners[0]!.allocations).toEqual([]);
    expect(r.owners[0]!.exceptions).toEqual([]);
    const hifdhDay = r.assignmentDays.find((x) => x.assignmentId === B)!;
    expect([hifdhDay.state, hifdhDay.hash]).toEqual(['UNDERIVABLE', null]);
    expect(r.segmentExceptionDates).toEqual([]);
  });

  it('Q11: an OPEN session makes the day PROVISIONAL, from the closed sessions only', () => {
    const r = deriveWindow(
      inputs({
        sessions: [session(at(D, '08:00'), at(D, '10:00')), session(at(D, '11:00'), null)],
        segments: [segment(A, PS, at(D, '08:00'), at(D, '16:00'))],
      }),
      new Set(),
    );
    expect([r.owners[0]!.state, r.owners[0]!.physicalMs]).toEqual(['PROVISIONAL', 2 * H]);
    expect(r.assignmentDays[0]!.state).toBe('PROVISIONAL');
  });

  it('AT19: across the autumn daylight-saving change, durations are instant differences (9 h); spring is 7 h', () => {
    const autumn = '2027-11-06';
    const start = at(autumn, '22:00', '-04:00');
    const end = at('2027-11-07', '06:00', '-05:00');
    const r = deriveWindow(
      inputs({
        center: autumn,
        owners: [autumn],
        aggregateDates: [autumn],
        sessions: [session(start, end, [], { ownerDate: autumn })],
        segments: [segment(A, PS, start, end, { localDate: autumn })],
      }),
      new Set(),
    );
    expect([r.owners[0]!.physicalMs, r.assignmentDays[0]!.attributedMs]).toEqual([9 * H, 9 * H]);
    const spring = '2027-03-13';
    const s2 = at(spring, '22:00', '-05:00');
    const e2 = at('2027-03-14', '06:00', '-04:00');
    const r2 = deriveWindow(
      inputs({
        center: spring,
        owners: [spring],
        aggregateDates: [spring],
        sessions: [session(s2, e2, [], { ownerDate: spring })],
      }),
      new Set(),
    );
    expect(r2.owners[0]!.physicalMs).toBe(7 * H);
  });

  it('AT79 and the required-break clarification: a mixed break is not deducted from unique time and does not satisfy the unpaid minimum', () => {
    const base = canonical();
    const paidH = base.segments.map((s) =>
      s.assignmentId === B
        ? {
            ...s,
            resolution: {
              ...(s.resolution as object),
              classification: 'PAID',
            } as SegmentFact['resolution'],
          }
        : s,
    );
    const rules = {
      session: {
        maxSessionMinutes: 960,
        longSessionMinutes: null,
        requiredBreaks: [{ afterMinutes: 360, minUnpaidMinutes: 30 }],
      },
    } as unknown as AttendancePolicyRules;
    const r = deriveWindow(
      {
        ...base,
        segments: paidH,
        sessions: [session(at(D, '08:30'), at(D, '15:30'), [[at(D, '12:00'), at(D, '12:30')]])],
        sessionRules: new Map([['pO-r', { classification: null, rules }]]),
      },
      new Set(),
    );
    const o = r.owners[0]!;
    expect([o.netUniqueMs, o.breakMixedMs, o.breakUnpaidMs]).toEqual([7 * H, 30 * MIN, 0]);
    const byA = new Map(r.assignmentDays.map((x) => [x.assignmentId, x]));
    expect([byA.get(A)!.attributedMs, byA.get(B)!.attributedMs]).toEqual([6.5 * H, 2 * H]);
    expect(o.exceptions.map((e) => e.type)).toContain('REQUIRED_BREAK_NOT_TAKEN');
  });

  it('AT31: pieces of one assignment published under different programs (a mid-day transfer) keep each segment’s own program', () => {
    const r = deriveWindow(
      inputs({
        sessions: [session(at(D, '09:00'), at(D, '15:00'))],
        segments: [
          segment(A, PS, at(D, '09:00'), at(D, '12:00')),
          segment(A, PH, at(D, '12:00'), at(D, '15:00')),
        ],
      }),
      new Set(),
    );
    expect(r.owners[0]!.allocations.map((a) => [a.segment?.programId, a.start])).toEqual([
      [PS, at(D, '09:00')],
      [PH, at(D, '12:00')],
    ]);
    expect(r.assignmentDays.find((x) => x.assignmentId === A)!.attributedMs).toBe(6 * H);
  });

  it('dedupe keys fit the 200-character column and are stable', () => {
    const r = deriveWindow(canonical({ authorizations: [] }), new Set());
    const keys = r.owners[0]!.exceptions.map((e) => e.dedupe);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.length <= 200)).toBe(true);
    expect(
      deriveWindow(canonical({ authorizations: [] }), new Set()).owners[0]!.exceptions.map(
        (e) => e.dedupe,
      ),
    ).toEqual(keys);
  });

  it('a material change of an unworked scheduled segment (its fingerprint: e.g. the work location) changes the hash', () => {
    const seg = segment(A, PS, at(D, '18:00'), at(D, '19:00'));
    const base = deriveWindow(inputs({ segments: [seg] }), new Set());
    const moved = deriveWindow(
      inputs({
        segments: [{ ...seg, workLocationId: 'elsewhere', fingerprint: Buffer.alloc(32, 9) }],
      }),
      new Set(),
    );
    expect(moved.owners[0]!.hash!.equals(base.owners[0]!.hash!)).toBe(false);
    expect(moved.assignmentDays[0]!.hash!.equals(base.assignmentDays[0]!.hash!)).toBe(false);
  });

  it('P4-D17 clipping: evidence of the shared session outside an assignment’s windows does not change that assignment-day’s hash', () => {
    const at1530 = deriveWindow(canonical(), new Set());
    const later = canonical();
    const at1600 = deriveWindow(
      { ...later, sessions: [{ ...later.sessions[0]!, end: at(D, '16:00') }] },
      new Set(),
    );
    const h = (r: typeof at1530) =>
      r.assignmentDays.find((x) => x.assignmentId === B)!.hash!.toString('hex');
    expect(h(at1600)).toBe(h(at1530));
    expect(at1600.owners[0]!.hash!.equals(at1530.owners[0]!.hash!)).toBe(false);
  });

  it('review F2: an open session is bounded by its horizon — it never makes a later date provisional', () => {
    const D2 = '2027-06-17';
    const r = deriveWindow(
      inputs({
        aggregateDates: [D, D2],
        storedDayStates: new Map([[D2, 'FULL']]),
        sessions: [session(at(D, '08:00'), null)],
        segments: [segment(A, PS, at(D2, '09:00'), at(D2, '12:00'), { localDate: D2 })],
      }),
      new Set(),
    );
    expect(r.assignmentDays.find((x) => x.date === D2)!.state).toBe('FULL');
    expect(r.segmentExceptionDates).toContain(D2);
  });

  it('review F5: an assignment-day reached by an owner day without a valid derivation is PHYSICAL_ONLY, never PROVISIONAL', () => {
    const prev = '2027-06-14';
    const overnight = session(at(prev, '22:00'), at(D, '02:00'), [], { ownerDate: prev });
    const r = deriveWindow(
      inputs({
        storedDayStates: new Map([[prev, 'PHYSICAL_ONLY']]),
        sessions: [overnight],
        segments: [segment(A, PS, at(D, '00:00'), at(D, '02:00'))],
      }),
      new Set(),
    );
    const ad = r.assignmentDays.find((x) => x.assignmentId === A)!;
    expect([ad.state, ad.hash]).toEqual(['PHYSICAL_ONLY', null]);
  });

  it('review F11: overlapping closed sessions (should the AI3 exclusion ever be bypassed) make the day UNDERIVABLE', () => {
    const r = deriveWindow(
      inputs({
        sessions: [
          session(at(D, '08:00'), at(D, '12:00')),
          session(at(D, '11:00'), at(D, '13:00')),
        ],
      }),
      new Set(),
    );
    expect([r.owners[0]!.state, r.owners[0]!.underivableCode]).toEqual([
      'UNDERIVABLE',
      'SESSIONS_OVERLAP',
    ]);
  });
});

// ================================================================================================
// Phase 4.6C PR-1: allocation decisions (pure).
// ================================================================================================

function goldenHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  const record = (name: string, w: ReturnType<typeof deriveWindow>) => {
    for (const o of w.owners) out[`${name}:owner:${o.date}`] = o.hash?.toString('hex') ?? 'null';
    for (const a of w.assignmentDays)
      out[`${name}:ad:${a.date}:${a.assignmentId}`] = a.hash?.toString('hex') ?? 'null';
  };
  // G1: the canonical School/Hifdh day (authorized overlap).
  const school = segment(A, PS, at(D, '08:30'), at(D, '15:30'), {
    occurrenceId: '0193c000-0000-7000-8000-00000000aaaa',
  });
  const hifdh = segment(B, PH, at(D, '11:00'), at(D, '13:00'), {
    occurrenceId: '0193c000-0000-7000-8000-00000000bbbb',
  });
  record(
    'G1',
    deriveWindow(
      inputs({
        sessions: [
          session(at(D, '08:30'), at(D, '15:30'), [], {
            id: '0193c000-0000-7000-8000-00000000d001',
          }),
        ],
        segments: [school, hifdh],
        authorizations: [auth()],
      }),
    ),
  );
  // G2: early arrival and late stay around School only, with a break in unscheduled time
  // (two TIMED assignments in effect: AMBIGUOUS pieces).
  record(
    'G2',
    deriveWindow(
      inputs({
        sessions: [
          session(at(D, '07:00'), at(D, '17:00'), [[at(D, '16:00'), at(D, '16:20')]], {
            id: '0193c000-0000-7000-8000-00000000d002',
          }),
        ],
        segments: [school],
      }),
    ),
  );
  return out;
}

/**
 * Hashes computed by the derivation on `main` (174804c, before Phase 4.6C) for the same inputs.
 * A day without allocation decisions must hash byte-identically, or every stored approval would
 * be invalidated by the deployment.
 */
const MAIN_HASHES: Record<string, string> = {
  'G1:owner:2027-06-15': '24572a0e525d4898131b576d52bb935498866fc3e2ef01bba51a308f3dd8ce9b',
  'G1:ad:2027-06-15:0193c000-0000-7000-8000-0000000000a1':
    '0768499521fc07ecf4b9dacb501b1b669143cbd693b074268b20cfee4d56bdd0',
  'G1:ad:2027-06-15:0193c000-0000-7000-8000-0000000000a2':
    '0881923e2a06ffc722259aa81d047220308017d2a951d95f65ce726d8b788187',
  'G2:owner:2027-06-15': '5474bbe31c7797c0704d531481847210428ca4b46e35b386eb0f871758e68cb2',
  'G2:ad:2027-06-15:0193c000-0000-7000-8000-0000000000a1':
    'adb33df2da3aeca73aab49006afbeaed14cf304ffde68b52a93871f2730111bf',
};

const S2 = '0193c000-0000-7000-8000-00000000d002';
const g2Session = (over: Partial<SessionFact> = {}) =>
  session(at(D, '07:00'), at(D, '17:00'), [[at(D, '16:00'), at(D, '16:20')]], { id: S2, ...over });
const g2School = () =>
  segment(A, PS, at(D, '08:30'), at(D, '15:30'), {
    occurrenceId: '0193c000-0000-7000-8000-00000000aaaa',
  });
let dn = 0;
const decision = (
  assignmentId: string,
  start: number,
  end: number,
  over: Partial<DecisionFact> = {},
): DecisionFact => ({
  id: `0193c000-0000-7000-8000-${(0xdd0000 + ++dn).toString(16).padStart(12, '0')}`,
  assignmentId,
  sessionId: S2,
  ownerDate: D,
  start,
  end,
  ...over,
});
const owner = (w: ReturnType<typeof deriveWindow>, date = D) =>
  w.owners.find((o) => o.date === date)!;
const ad = (w: ReturnType<typeof deriveWindow>, id: string, date = D) =>
  w.assignmentDays.find((a) => a.assignmentId === id && a.date === date);

describe('Phase 4.6C allocation decisions (pure derivation)', () => {
  it('a day without decisions hashes byte-identically to main (Person-day and assignment-days)', () => {
    expect(goldenHashes()).toEqual(MAIN_HASHES);
  });

  it('AT85: two unscheduled intervals of one session are allocated separately; the hash changes', () => {
    const base = inputs({ sessions: [g2Session()], segments: [g2School()] });
    const before = deriveWindow(base);
    expect(owner(before).allocations.filter((a) => a.role === 'UNSCHEDULED')).toHaveLength(2);
    const early = decision(A, at(D, '07:00'), at(D, '08:30'));
    const late = decision(B, at(D, '15:30'), at(D, '17:00'));
    const after = deriveWindow({ ...base, decisions: [early, late] });
    const o = owner(after);
    const decided = o.allocations.filter((a) => a.role === 'DECIDED');
    expect(decided.map((a) => [a.decision!.assignmentId, a.start, a.end])).toEqual([
      [A, at(D, '07:00'), at(D, '08:30')],
      [B, at(D, '15:30'), at(D, '17:00')],
    ]);
    expect(o.allocations.filter((a) => a.role === 'UNSCHEDULED')).toHaveLength(0);
    expect(
      o.exceptions.filter(
        (e) => e.type === 'AMBIGUOUS_ALLOCATION' || e.type === 'UNSCHEDULED_ATTENDANCE',
      ),
    ).toHaveLength(0);
    expect(o.unscheduledMs).toBe(0);
    expect(o.hash!.equals(owner(before).hash!)).toBe(false);
    // School: 7 h scheduled + 1.5 h decided; Hifdh: 1.5 h less the 20-minute UNPAID break (C4).
    expect(ad(after, A)!.attributedMs).toBe(8.5 * H);
    expect(ad(after, A)!.attributedScheduledMs).toBe(7 * H);
    expect(ad(after, B)!.attributedMs).toBe(70 * MIN);
    expect(ad(after, B)!.attributedScheduledMs).toBe(0);
    // Unique time is never double counted: physical 10 h, net unique 10 h − 20 min unpaid.
    expect(o.physicalMs).toBe(10 * H);
    expect(o.netUniqueMs).toBe(10 * H - 20 * MIN);
    expect(ad(after, A)!.hash!.equals(ad(before, A)!.hash!)).toBe(false);
    // Deterministic.
    expect(owner(deriveWindow({ ...base, decisions: [late, early] })).hash).toEqual(o.hash);
  });

  it('C4: break time in decided time follows the target policy; before the decision it was unclassified', () => {
    const base = inputs({ sessions: [g2Session()], segments: [g2School()] });
    expect(owner(deriveWindow(base)).breakUnclassifiedMs).toBe(20 * MIN);
    const o = owner(
      deriveWindow({ ...base, decisions: [decision(B, at(D, '15:30'), at(D, '17:00'))] }),
    );
    expect(o.breakUnclassifiedMs).toBe(0);
    expect(o.breakUnpaidMs).toBe(20 * MIN);
    const row = o.allocations.find((a) => a.role === 'DECIDED')!;
    expect([row.unpaidBreakMs, row.paidBreakMs, row.unclassifiedBreakMs, row.netMs]).toEqual([
      20 * MIN,
      0,
      0,
      70 * MIN,
    ]);
  });

  it('C4: a TIMED target without a break classification keeps the break UNCLASSIFIED (never assumed unpaid)', () => {
    const f = facts();
    const revs = new Map(f.revisions);
    revs.set('pH', [
      { ...revs.get('pH')![0]!, rules: { ...timedRules('UNPAID'), breaks: undefined } },
    ]);
    const o = owner(
      deriveWindow(
        inputs({
          sessions: [g2Session()],
          segments: [g2School()],
          policyFacts: { ...f, revisions: revs },
          decisions: [decision(B, at(D, '15:30'), at(D, '17:00'))],
        }),
      ),
    );
    const row = o.allocations.find((a) => a.role === 'DECIDED')!;
    expect([row.unclassifiedBreakMs, row.unpaidBreakMs, row.netMs]).toEqual([
      20 * MIN,
      0,
      90 * MIN,
    ]);
    expect(o.breakUnclassifiedMs).toBe(20 * MIN);
  });

  it('decided time never overlaps scheduled attribution: a decision reaching into a segment allocates only the unscheduled part', () => {
    const o = owner(
      deriveWindow(
        inputs({
          sessions: [g2Session()],
          segments: [g2School()],
          decisions: [decision(B, at(D, '07:00'), at(D, '09:00'))],
        }),
      ),
    );
    const decided = o.allocations.filter((a) => a.role === 'DECIDED');
    expect(decided.map((a) => [a.start, a.end])).toEqual([[at(D, '07:00'), at(D, '08:30')]]);
    const scheduled = o.allocations.filter((a) => a.role === 'ORIGINAL');
    for (const d of decided)
      for (const x of o.allocations.filter((a) => a !== d))
        expect(x.start < d.end && d.start < x.end).toBe(false);
    expect(scheduled).toHaveLength(1);
  });

  it('a partial decision leaves the rest unscheduled, flagged under its own key', () => {
    const o = owner(
      deriveWindow(
        inputs({
          sessions: [g2Session()],
          segments: [g2School()],
          decisions: [decision(B, at(D, '15:30'), at(D, '16:00'))],
        }),
      ),
    );
    expect(o.allocations.filter((a) => a.role === 'DECIDED').map((a) => [a.start, a.end])).toEqual([
      [at(D, '15:30'), at(D, '16:00')],
    ]);
    const open = o.allocations.filter((a) => a.role === 'UNSCHEDULED').map((a) => [a.start, a.end]);
    expect(open).toEqual([
      [at(D, '07:00'), at(D, '08:30')],
      [at(D, '16:00'), at(D, '17:00')],
    ]);
    expect(o.exceptions.filter((e) => e.type === 'AMBIGUOUS_ALLOCATION')).toHaveLength(2);
  });

  it('C3 and eligibility throughout: a volunteer, ended or non-TIMED target receives nothing; the time stays flagged as an inapplicable decision', () => {
    const base = inputs({ sessions: [g2Session()], segments: [g2School()] });
    const plain = owner(deriveWindow(base));
    const vol = new Map(base.assignments);
    vol.set(B, { ...vol.get(B)!, volunteer: true });
    const f = facts();
    const ended = new Map(f.assignments);
    ended.set(B, { ...ended.get(B)!, endDate: '2027-06-14' });
    const noneMode = new Map(f.revisions);
    noneMode.set('pH', [{ ...noneMode.get('pH')![0]!, mode: 'NONE' }]);
    const d = decision(B, at(D, '15:30'), at(D, '17:00'));
    for (const over of [
      { assignments: vol },
      { policyFacts: { ...f, assignments: ended } },
      { policyFacts: { ...f, revisions: noneMode } },
    ] as Partial<WindowInputs>[]) {
      const o = owner(deriveWindow({ ...base, ...over, decisions: [d] }));
      expect(o.allocations.filter((a) => a.role === 'DECIDED')).toHaveLength(0);
      const flagged = o.exceptions.filter((e) => e.details.decisionInapplicable === true);
      expect(flagged).toHaveLength(1);
      expect(flagged[0]!.details.startAt).toBe(new Date(at(D, '15:30')).toISOString());
      // A new cause, so a new key (re-raised even if the plain interval had been dismissed).
      expect(plain.exceptions.map((e) => e.dedupe)).not.toContain(flagged[0]!.dedupe);
    }
  });

  it('eligibility throughout: a target that leaves its effect partway through the decision applies to none of it', () => {
    const f = facts();
    const ended = new Map(f.assignments);
    // The decision spans midnight; the assignment ends on the first date.
    ended.set(B, { ...ended.get(B)!, endDate: D });
    const night = session(at(D, '22:00'), at('2027-06-16', '02:00'), [], { id: S2 });
    const o = owner(
      deriveWindow(
        inputs({
          sessions: [night],
          policyFacts: { ...f, assignments: ended },
          decisions: [decision(B, at(D, '22:00'), at('2027-06-16', '02:00'))],
        }),
      ),
    );
    expect(o.allocations.filter((a) => a.role === 'DECIDED')).toHaveLength(0);
    expect(o.allocations.filter((a) => a.role === 'UNSCHEDULED')).toHaveLength(1);
  });

  it('overnight: decided time is cut at local midnight and counts for each piece’s own date', () => {
    const night = session(at(D, '22:00'), at('2027-06-16', '02:00'), [], { id: S2 });
    const w = deriveWindow(
      inputs({
        sessions: [night],
        aggregateDates: [D, '2027-06-16'],
        decisions: [decision(B, at(D, '22:00'), at('2027-06-16', '02:00'))],
      }),
    );
    const decided = owner(w).allocations.filter((a) => a.role === 'DECIDED');
    expect(decided.map((a) => [a.localDate, a.start, a.end])).toEqual([
      [D, at(D, '22:00'), at('2027-06-16', '00:00')],
      ['2027-06-16', at('2027-06-16', '00:00'), at('2027-06-16', '02:00')],
    ]);
    expect(ad(w, B)!.attributedMs).toBe(2 * H);
    expect(ad(w, B, '2027-06-16')!.attributedMs).toBe(2 * H);
  });

  it('B-17 / AT85: a replacement session (another id) keeps a still-applicable decision', () => {
    const d = decision(A, at(D, '07:00'), at(D, '08:30'));
    const replaced = session(at(D, '07:15'), at(D, '17:00'), [], {
      id: '0193c000-0000-7000-8000-00000000d0ff',
    });
    const o = owner(
      deriveWindow(inputs({ sessions: [replaced], segments: [g2School()], decisions: [d] })),
    );
    const decided = o.allocations.filter((a) => a.role === 'DECIDED');
    expect(decided.map((a) => [a.sessionId, a.start, a.end])).toEqual([
      ['0193c000-0000-7000-8000-00000000d0ff', at(D, '07:15'), at(D, '08:30')],
    ]);
  });

  it('fail closed: two current decisions covering one instant (a bypassed guard) allocate none of it', () => {
    const o = owner(
      deriveWindow(
        inputs({
          sessions: [g2Session()],
          segments: [g2School()],
          decisions: [
            decision(A, at(D, '07:00'), at(D, '08:30')),
            decision(B, at(D, '08:00'), at(D, '08:30')),
          ],
        }),
      ),
    );
    const decided = o.allocations.filter((a) => a.role === 'DECIDED');
    expect(decided.map((a) => [a.decision!.assignmentId, a.start, a.end])).toEqual([
      [A, at(D, '07:00'), at(D, '08:00')],
    ]);
    expect(o.exceptions.some((e) => e.details.decisionInapplicable === true)).toBe(true);
  });

  it('a window that reads the decided owner day from storage gives the same assignment-day hash', () => {
    const d = decision(B, at(D, '15:30'), at(D, '17:00'));
    const fresh = deriveWindow(
      inputs({ sessions: [g2Session()], segments: [g2School()], decisions: [d] }),
    );
    const stored: StoredAllocation[] = owner(fresh).allocations.map((a) => ({
      ownerDate: a.ownerDate,
      localDate: a.localDate,
      sessionId: a.sessionId,
      role: a.role,
      assignmentId: a.segment?.assignmentId ?? a.decision?.assignmentId ?? null,
      allocationDecisionId: a.decision?.id ?? null,
      occurrenceId: a.segment?.occurrenceId ?? null,
      coverageAssignmentId: a.segment?.coverageAssignmentId ?? null,
      segmentStart: a.segment?.start ?? null,
      segmentEnd: a.segment?.end ?? null,
      segmentFingerprint: a.segment?.fingerprint ?? null,
      policyRevisionId: a.segment
        ? a.segment.resolution.ok
          ? a.segment.resolution.revisionId
          : null
        : (a.decision?.policyRevisionId ?? null),
      start: a.start,
      end: a.end,
      netMs: a.netMs,
      paidBreakMs: a.paidBreakMs,
      unpaidBreakMs: a.unpaidBreakMs,
      overlapStatus: a.overlapStatus,
      overlapAuthorizationIds: [...a.overlapAuthorizationIds],
    }));
    const later = deriveWindow(
      inputs({
        center: '2027-06-16',
        owners: ['2027-06-16'],
        aggregateDates: [D],
        sessions: [g2Session()],
        segments: [g2School()],
        storedAllocations: stored,
        storedDayStates: new Map([[D, 'FULL']]),
      }),
    );
    expect(ad(later, B)!.hash).toEqual(ad(fresh, B)!.hash);
    expect(ad(later, A)!.hash).toEqual(ad(fresh, A)!.hash);
  });
});
