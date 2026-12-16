import { contextAt } from '../attendance/assignment-context.js';
import { resolveFromFacts } from '../attendance/policy-resolution.js';
import { localDate as localDateOf } from '../common/local-date.js';
import { createHash } from 'node:crypto';
import { type Canonical, derivationHash, iso } from './canonical-hash.js';
import type {
  AuthorizationFact,
  BreakClass,
  DecisionFact,
  SegmentFact,
  SessionFact,
  StoredAllocation,
  WindowInputs,
} from './derivation-inputs.js';
import {
  type Interval,
  boundaries,
  cut,
  intersect,
  measure,
  normalize,
  overlaps,
  subtract,
  union,
} from './intervals.js';

/**
 * Batch 4.5A: the pure attendance derivation (ARCHITECTURE §5, §7; OPEN-DECISIONS §0i).
 *
 * Given one consistent snapshot of a Person's evidence and published expectations, it computes
 * — deterministically, with no clock and no I/O — for each owner date (a session's attribution
 * date, S6):
 *
 * 1. **Physical time** `S`: the union of the owner date's CLOSED sessions. OPEN and UNRESOLVED
 *    sessions have no end, so they contribute nothing and make the day PROVISIONAL (Q11).
 * 2. **Allocations:** each published TIMED segment `t` (ORIGINAL minus published releases, or
 *    published CONFIRMED coverage; never UNCOVERED, never PRESENCE or NONE) intersected with each
 *    closed session, cut where the overlap classification can change, each piece recording the
 *    segment's identity, fingerprint (4.4 version 1) and policy revision.
 * 3. **Overlap classification (Q2, AI20):** a piece overlapped by another assignment's piece is
 *    AUTHORIZED only if, for every such assignment, an authorization was in force at that
 *    instant (approved no later, not yet revoked, every validity, scope and occurrence condition
 *    met); otherwise UNAUTHORIZED, and both allocations are kept.
 * 4. **Unscheduled time** `S − ⋃T`: never attributed; AMBIGUOUS when two or more of the
 *    Person's assignments could have received it (P4-D15).
 * 5. **Breaks** (P4-D14, P4-D29, AT79, Q5): a break piece is UNPAID at Person level only when
 *    it is unpaid under every allocation it overlaps; in unallocated time it follows the
 *    session's ORGANIZATION revision, or is UNCLASSIFIED when that defines none. Net unique time
 *    is `|S| − |unpaid|` (subtracted once); each allocation subtracts its own unpaid part.
 * 6. **Scheduled time (SA24, P4-D33):** unique = the union of the date's TIMED segments; per
 *    assignment = the union of its TIMED segments; PRESENCE only as counts (Q10).
 *
 * Anything that cannot be established — a segment whose policy, or whose assignment's
 * historical context or effective dates, cannot be resolved — makes the owner date UNDERIVABLE
 * with a diagnostic code: no value is guessed and no zero stands in for it (Q7, Q11).
 */

export const DERIVATION_VERSION = 1;

/**
 * AI9 deduplication key of a derivation exception: the cause type and a SHA-256 of its input
 * fingerprint (fits the 200-character key; equal causes give equal keys, a changed input a new
 * one).
 */
export function dedupeKey(type: string, ...parts: readonly (string | number)[]): string {
  return `${type}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
}
/** Q3: the versioned, empty allocation-decision input (the 4.6 workflow extends it). */
export const ALLOCATION_DECISIONS_INPUT = { schema: 1, items: [] as Canonical[] } as const;

export type DerivedState = 'FULL' | 'PROVISIONAL' | 'UNDERIVABLE';
export type AssignmentDayState = DerivedState | 'PHYSICAL_ONLY';

/** Phase 4.6C: the target of a DECIDED allocation, resolved at the piece's instants. */
export interface DecidedTarget {
  readonly id: string;
  readonly assignmentId: string;
  readonly programId: string;
  readonly policyRevisionId: string;
  /** C4: the target's resolved break classification; null keeps breaks UNCLASSIFIED. */
  readonly classification: BreakClass | null;
}

export interface AllocationRow {
  readonly ownerDate: string;
  readonly localDate: string;
  readonly sessionId: string;
  readonly role: 'ORIGINAL' | 'COVERAGE' | 'UNSCHEDULED' | 'DECIDED';
  readonly segment: SegmentFact | null;
  /** Phase 4.6C: set for DECIDED only. */
  readonly decision: DecidedTarget | null;
  readonly start: number;
  readonly end: number;
  readonly netMs: number;
  readonly paidBreakMs: number;
  readonly unpaidBreakMs: number;
  readonly unclassifiedBreakMs: number;
  readonly overlapStatus: 'NONE' | 'AUTHORIZED' | 'UNAUTHORIZED';
  readonly overlapAuthorizationIds: readonly string[];
  readonly ambiguous: boolean;
  readonly declaredAssignmentId: string | null;
}

export interface RaisedException {
  readonly type:
    | 'UNSCHEDULED_ATTENDANCE'
    | 'AMBIGUOUS_ALLOCATION'
    | 'LATE_START'
    | 'EARLY_DEPARTURE'
    | 'UNAUTHORIZED_OVERLAP'
    | 'REQUIRED_BREAK_NOT_TAKEN'
    | 'LOCATION_MISMATCH';
  readonly localDate: string;
  readonly derivationOwnerDate: string;
  readonly dedupe: string;
  readonly details: Record<string, number | string | boolean>;
  readonly sessionId?: string;
  readonly eventId?: string;
  readonly occurrenceId?: string;
  readonly ownerProgramId: string | null;
}

export interface OwnerDayResult {
  readonly date: string;
  readonly state: DerivedState;
  readonly underivableCode: string | null;
  readonly physicalMs: number;
  readonly netUniqueMs: number;
  readonly uniqueScheduledMs: number;
  readonly unscheduledMs: number;
  readonly ambiguousMs: number;
  readonly breakPaidMs: number;
  readonly breakUnpaidMs: number;
  readonly breakMixedMs: number;
  readonly breakUnclassifiedMs: number;
  readonly presenceExpected: number;
  readonly presenceConfirmed: number;
  readonly presenceFlagged: number;
  readonly allocations: readonly AllocationRow[];
  readonly exceptions: readonly RaisedException[];
  /** Null for UNDERIVABLE. */
  readonly hash: Buffer | null;
}

export interface AssignmentDayResult {
  readonly date: string;
  readonly assignmentId: string;
  readonly state: AssignmentDayState;
  readonly underivableCode: string | null;
  readonly attributedMs: number;
  readonly attributedScheduledMs: number;
  readonly paidBreakMs: number;
  readonly unpaidBreakMs: number;
  readonly presenceExpected: number;
  readonly presenceConfirmed: number;
  readonly presenceFlagged: number;
  readonly hash: Buffer | null;
}

export interface WindowResult {
  readonly owners: readonly OwnerDayResult[];
  readonly assignmentDays: readonly AssignmentDayResult[];
  /** LATE_START / EARLY_DEPARTURE of the rebuilt assignment-day dates. */
  readonly segmentExceptions: readonly RaisedException[];
  /** The dates whose segment exceptions were fully evaluated (others are left untouched). */
  readonly segmentExceptionDates: readonly string[];
}

type Piece = Interval;

const timed = (s: SegmentFact) => s.resolution.ok && s.resolution.mode === 'TIMED';

const isClosed = (s: SessionFact): s is SessionFact & { end: number } =>
  s.status === 'CLOSED' && s.end !== null;

/** The closed break intervals of a closed session (an open break cannot exist in one). */
function breaksOf(s: SessionFact): Interval[] {
  return s.breaks
    .filter((b): b is { id: string; start: number; end: number } => b.end !== null)
    .map((b) => ({ start: b.start, end: b.end }));
}

/** Is `auth` in force for the pair (a, b) at instant `t` (Q2, AI20)? */
export function authorizationInForce(
  auth: AuthorizationFact,
  a: SegmentFact,
  b: SegmentFact,
  t: number,
  orgManagedSlots: ReadonlySet<string>,
  occurrenceIntervals: ReadonlyMap<string, Interval>,
): boolean {
  const [lo, hi] = a.assignmentId < b.assignmentId ? [a, b] : [b, a];
  if (auth.assignmentA !== lo.assignmentId || auth.assignmentB !== hi.assignmentId) return false;
  if (auth.programA !== lo.programId || auth.programB !== hi.programId) return false;
  // Effective time: approved no later than t, and its revocation not yet in effect.
  if (auth.approvedAt > t) return false;
  if (auth.revokedAt !== null && auth.revokedAt <= t) return false;
  const orgSlot =
    (lo.slotId !== null && orgManagedSlots.has(lo.slotId)) ||
    (hi.slotId !== null && orgManagedSlots.has(hi.slotId));
  if (orgSlot && auth.approverScope !== 'ORGANIZATION') return false;
  if (auth.kind === 'STANDING') {
    return (
      auth.validFrom === null || (lo.localDate >= auth.validFrom && hi.localDate >= auth.validFrom)
    );
  }
  if (auth.kind === 'TEMPORARY') {
    const inRange = (d: string) =>
      auth.validFrom !== null && auth.validTo !== null && d >= auth.validFrom && d <= auth.validTo;
    return inRange(lo.localDate) && inRange(hi.localDate);
  }
  // ONE_TIME: each side named, with its interval inside the approved one.
  const named = (s: SegmentFact) => {
    if (s.role === 'COVERAGE') {
      const approved = s.coverageAssignmentId
        ? auth.coverages.get(s.coverageAssignmentId)
        : undefined;
      return approved !== undefined && s.start >= approved.start && s.end <= approved.end;
    }
    const approved = auth.occurrences.get(s.occurrenceId);
    const whole = occurrenceIntervals.get(s.occurrenceId);
    return (
      approved !== undefined &&
      whole !== undefined &&
      whole.start >= approved.start &&
      whole.end <= approved.end
    );
  };
  return named(lo) && named(hi);
}

function pairAuthorization(
  inputs: WindowInputs,
  a: SegmentFact,
  b: SegmentFact,
  t: number,
): string | null {
  const found = inputs.authorizations
    .filter((x) =>
      authorizationInForce(x, a, b, t, inputs.orgManagedSlots, inputs.occurrenceIntervals),
    )
    .sort((x, y) => x.kind.localeCompare(y.kind) || x.id.localeCompare(y.id));
  return found[0]?.id ?? null;
}

/**
 * A segment in the hash: its substance only (R-4.4-1). The accepted semantic fingerprint covers
 * the Person, occurrence, role, assignment, work location, interval, coverage and releases;
 * revision numbers are stored with each allocation for reproducibility but are not hashed, so a
 * cosmetic republication (a label) never changes a derivation hash, while any material change
 * does.
 */
const segmentCanonical = (s: SegmentFact): Canonical => ({
  role: s.role,
  occurrenceId: s.occurrenceId,
  assignmentId: s.assignmentId,
  programId: s.programId,
  coverageAssignmentId: s.coverageAssignmentId,
  releaseRequestIds: s.releaseRequests.map((r) => r.id),
  localDate: s.localDate,
  startAt: iso(s.start),
  endAt: iso(s.end),
  fingerprint: s.fingerprint.toString('hex'),
  policyRevisionId: s.resolution.ok ? s.resolution.revisionId : null,
  mode: s.resolution.ok ? s.resolution.mode : null,
});

const allocationCanonical = (a: AllocationRow): Canonical => ({
  ownerDate: a.ownerDate,
  localDate: a.localDate,
  sessionId: a.sessionId,
  role: a.role,
  segmentKey: a.segment?.key ?? null,
  fingerprint: a.segment?.fingerprint.toString('hex') ?? null,
  policyRevisionId: a.segment && a.segment.resolution.ok ? a.segment.resolution.revisionId : null,
  startAt: iso(a.start),
  endAt: iso(a.end),
  netMs: a.netMs,
  paidBreakMs: a.paidBreakMs,
  unpaidBreakMs: a.unpaidBreakMs,
  unclassifiedBreakMs: a.unclassifiedBreakMs,
  overlapStatus: a.overlapStatus,
  overlapAuthorizationIds: [...a.overlapAuthorizationIds],
  ambiguous: a.ambiguous,
  declaredAssignmentId: a.declaredAssignmentId,
  // Phase 4.6C: present on DECIDED rows only, so every other row hashes exactly as before.
  ...(a.decision
    ? {
        decision: {
          id: a.decision.id,
          assignmentId: a.decision.assignmentId,
          programId: a.decision.programId,
          policyRevisionId: a.decision.policyRevisionId,
        },
      }
    : {}),
});

const allocationOrder = (x: AllocationRow, y: AllocationRow) =>
  x.start - y.start ||
  x.end - y.end ||
  x.role.localeCompare(y.role) ||
  (x.segment?.key ?? '').localeCompare(y.segment?.key ?? '') ||
  (x.decision?.id ?? '').localeCompare(y.decision?.id ?? '');

/**
 * Phase 4.6C: the instants strictly inside `[start, end)` where the organization-local date
 * changes (policy revisions, bindings and assignment dates change only there).
 */
function dateChanges(start: number, end: number, timeZone: string): number[] {
  const out: number[] = [];
  const HOUR = 3_600_000;
  let t = start;
  let d = localDateOf(new Date(start), timeZone);
  while (t < end) {
    const next = Math.min(t + HOUR, end);
    const nd = localDateOf(new Date(next), timeZone);
    if (nd !== d) {
      let lo = t;
      let hi = next;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (localDateOf(new Date(mid), timeZone) === d) lo = mid;
        else hi = mid;
      }
      if (hi < end) out.push(hi);
      d = nd;
    }
    t = next;
  }
  return out;
}

/** Phase 4.6C: the instants where the decision's target's recorded context changes. */
function contextChanges(inputs: WindowInputs, d: DecisionFact): number[] {
  const facts = inputs.policyFacts.assignments.get(d.assignmentId);
  if (!facts) return [];
  return facts.intervals.flatMap((i) =>
    [i.validFrom, i.validTo].flatMap((x) => (x === null ? [] : [x.getTime()])),
  );
}

/**
 * Phase 4.6C: the decision's target at instant `t`, or null when it may not receive timed time
 * there (C3 volunteer, not ACTIVE or not in effect, no TIMED policy, unreliable context). Constant
 * between consecutive {@link dateChanges} and {@link contextChanges} instants.
 */
function decidedTargetAt(inputs: WindowInputs, d: DecisionFact, t: number): DecidedTarget | null {
  const a = inputs.assignments.get(d.assignmentId);
  if (!a || a.volunteer) return null;
  const date = localDateOf(new Date(t), inputs.timeZone);
  const r = resolveFromFacts(inputs.policyFacts, d.assignmentId, date, new Date(t));
  if (!r.ok || r.resolution.mode !== 'TIMED') return null;
  const facts = inputs.policyFacts.assignments.get(d.assignmentId);
  const ctx = facts ? contextAt(facts.intervals, new Date(t)) : null;
  if (!ctx || ctx.kind !== 'KNOWN') return null;
  return {
    id: d.id,
    assignmentId: d.assignmentId,
    programId: ctx.programId,
    policyRevisionId: r.resolution.revisionId,
    classification: r.resolution.rules.breaks?.classification ?? null,
  };
}

/**
 * Phase 4.6C ("eligible throughout"): a decision applies only when its target may receive timed
 * time at every instant of its whole interval; otherwise none of it applies (fail closed) and
 * its time stays unscheduled, flagged.
 */
function decisionApplicable(inputs: WindowInputs, d: DecisionFact): boolean {
  const points = [...dateChanges(d.start, d.end, inputs.timeZone), ...contextChanges(inputs, d)];
  return cut({ start: d.start, end: d.end }, points).every(
    (p) => decidedTargetAt(inputs, d, p.start) !== null,
  );
}

/** Phase 4.6C: the hashed decision input (the Q3 empty input when there is none). */
function decisionsInput(
  decisions: readonly DecisionFact[],
  applicable: (d: DecisionFact) => boolean,
): Canonical {
  if (decisions.length === 0) return ALLOCATION_DECISIONS_INPUT;
  return {
    schema: 1,
    items: [...decisions]
      .sort((x, y) => x.start - y.start || x.id.localeCompare(y.id))
      .map((d) => ({
        id: d.id,
        assignmentId: d.assignmentId,
        sessionId: d.sessionId,
        ownerDate: d.ownerDate,
        startAt: iso(d.start),
        endAt: iso(d.end),
        applicable: applicable(d),
      })),
  };
}

/** Which of the Person's assignments could receive unscheduled time at `t` (P4-D15)? */
function candidates(inputs: WindowInputs, t: number): { known: number; unknown: number } {
  const date = localDateOf(new Date(t), inputs.timeZone);
  let known = 0;
  let unknown = 0;
  for (const a of inputs.assignments.values()) {
    const r = resolveFromFacts(inputs.policyFacts, a.id, date, new Date(t));
    if (r.ok) {
      if (r.resolution.mode === 'TIMED') known++;
    } else if (r.code !== 'ASSIGNMENT_NOT_IN_EFFECT') {
      // Fail safe: an assignment whose policy cannot be established might have received it.
      unknown++;
    }
  }
  return { known, unknown };
}

const assignmentCanonical = (inputs: WindowInputs, id: string): Canonical => {
  const a = inputs.assignments.get(id);
  return a
    ? { id: a.id, startDate: a.startDate, endDate: a.endDate, status: a.status }
    : { id, missing: true };
};

/** Derive one owner date. */
function deriveOwner(inputs: WindowInputs, date: string): OwnerDayResult {
  const owned = inputs.sessions.filter((s) => s.ownerDate === date);
  const closed = owned.filter(isClosed);
  const provisional = owned.some((s) => s.status !== 'CLOSED');
  const physical = union(closed.map((s) => ({ start: s.start, end: s.end })));

  const mine = inputs.segments.filter((s) => s.localDate === date);
  const touching = inputs.segments.filter((s) =>
    closed.some((c) => overlaps({ start: s.start, end: s.end }, { start: c.start, end: c.end })),
  );
  // Fail closed (Q7, Q11): a segment of this date, or one the closed sessions touch, whose
  // policy or assignment context cannot be established leaves the day UNDERIVABLE.
  const unresolved = [...mine, ...touching].find((s) => !s.resolution.ok);
  const underivable = (code: string): OwnerDayResult => ({
    date,
    state: 'UNDERIVABLE',
    underivableCode: code,
    physicalMs: 0,
    netUniqueMs: 0,
    uniqueScheduledMs: 0,
    unscheduledMs: 0,
    ambiguousMs: 0,
    breakPaidMs: 0,
    breakUnpaidMs: 0,
    breakMixedMs: 0,
    breakUnclassifiedMs: 0,
    presenceExpected: 0,
    presenceConfirmed: 0,
    presenceFlagged: 0,
    allocations: [],
    exceptions: [],
    hash: null,
  });
  if (unresolved && !unresolved.resolution.ok) return underivable(unresolved.resolution.code);
  for (const s of owned) {
    if (!inputs.sessionRules.has(s.rulesRevisionId))
      return underivable('SESSION_RULES_UNAVAILABLE');
  }
  // AI3 is a database exclusion; should evidence ever overlap, nothing is guessed (Q11).
  if (closed.reduce((t, s) => t + (s.end - s.start), 0) !== measure(physical)) {
    return underivable('SESSIONS_OVERLAP');
  }

  const allocations: AllocationRow[] = [];
  const exceptions: RaisedException[] = [];
  let breakPaid = 0;
  let breakUnpaid = 0;
  let breakMixed = 0;
  let breakUnclassified = 0;
  const unpaidPersonLevel: Interval[] = [];
  const applicability = new Map<string, boolean>();
  const applicable = (d: DecisionFact): boolean => {
    let v = applicability.get(d.id);
    if (v === undefined) {
      v = decisionApplicable(inputs, d);
      applicability.set(d.id, v);
    }
    return v;
  };

  for (const session of closed) {
    const span = { start: session.start, end: session.end };
    const breaks = breaksOf(session);
    const orgClass = inputs.sessionRules.get(session.rulesRevisionId)!.classification;
    const segs = touching
      .filter((s) => timed(s) && overlaps({ start: s.start, end: s.end }, span))
      .sort((x, y) => x.start - y.start || x.key.localeCompare(y.key));
    const raw = segs.map((seg) => ({
      seg,
      piece: { start: Math.max(seg.start, span.start), end: Math.min(seg.end, span.end) },
    }));
    // Elementary cuts: every allocation bound and every authorization approval or revocation.
    const authInstants = inputs.authorizations.flatMap((a) =>
      a.revokedAt === null ? [a.approvedAt] : [a.approvedAt, a.revokedAt],
    );
    const points = boundaries(
      raw.map((r) => r.piece),
      authInstants,
    );
    for (const r of raw) {
      const cls = (r.seg.resolution as { classification: BreakClass | null }).classification;
      const pieces: {
        p: Piece;
        status: 'NONE' | 'AUTHORIZED' | 'UNAUTHORIZED';
        ids: string[];
        unauthorizedWith: string[];
      }[] = [];
      for (const p of cut(r.piece, points)) {
        const others = raw.filter(
          (o) => o.seg.assignmentId !== r.seg.assignmentId && overlaps(o.piece, p),
        );
        if (others.length === 0) {
          pieces.push({ p, status: 'NONE', ids: [], unauthorizedWith: [] });
          continue;
        }
        const ids = new Set<string>();
        const missing: string[] = [];
        for (const o of others) {
          const id = pairAuthorization(inputs, r.seg, o.seg, p.start);
          if (id === null) missing.push(o.seg.assignmentId);
          else ids.add(id);
        }
        pieces.push(
          missing.length === 0
            ? { p, status: 'AUTHORIZED', ids: [...ids].sort(), unauthorizedWith: [] }
            : {
                p,
                status: 'UNAUTHORIZED',
                ids: [],
                unauthorizedWith: [...new Set(missing)].sort(),
              },
        );
      }
      // Merge adjacent pieces with the same classification (canonical rows).
      const merged: typeof pieces = [];
      for (const x of pieces) {
        const last = merged[merged.length - 1];
        if (
          last &&
          last.p.end === x.p.start &&
          last.status === x.status &&
          last.ids.join() === x.ids.join() &&
          last.unauthorizedWith.join() === x.unauthorizedWith.join()
        ) {
          merged[merged.length - 1] = { ...last, p: { start: last.p.start, end: x.p.end } };
        } else {
          merged.push(x);
        }
      }
      for (const m of merged) {
        const inBreak = measure(intersect([m.p], breaks));
        const unpaid = cls === 'UNPAID' ? inBreak : 0;
        allocations.push({
          ownerDate: date,
          localDate: r.seg.localDate,
          sessionId: session.id,
          role: r.seg.role,
          segment: r.seg,
          decision: null,
          start: m.p.start,
          end: m.p.end,
          netMs: m.p.end - m.p.start - unpaid,
          paidBreakMs: cls === 'PAID' ? inBreak : 0,
          unpaidBreakMs: unpaid,
          unclassifiedBreakMs: 0,
          overlapStatus: m.status,
          overlapAuthorizationIds: m.ids,
          ambiguous: false,
          declaredAssignmentId: null,
        });
        if (m.status === 'UNAUTHORIZED') {
          exceptions.push({
            type: 'UNAUTHORIZED_OVERLAP',
            localDate: r.seg.localDate,
            derivationOwnerDate: date,
            dedupe: dedupeKey(
              'UNAUTHORIZED_OVERLAP',
              session.id,
              r.seg.key,
              iso(m.p.start),
              iso(m.p.end),
              m.unauthorizedWith.join(','),
            ),
            details: {
              startAt: iso(m.p.start),
              endAt: iso(m.p.end),
              overlappingAssignments: m.unauthorizedWith.length,
              occurrenceId: r.seg.occurrenceId,
            },
            sessionId: session.id,
            ownerProgramId: r.seg.programId,
          });
        }
      }
    }

    // Unscheduled time: the session minus every TIMED allocation (P4-D15; never attributed
    // automatically). Phase 4.6C: a current, applicable allocation decision gives the part of it
    // that it covers to its target (DECIDED); everything else stays UNSCHEDULED or AMBIGUOUS.
    const allocated = union(raw.map((r) => r.piece));
    const decided: { p: Interval; target: DecidedTarget }[] = [];
    const pushOpen = (u: Interval, inapplicable: boolean) => {
      const c = candidates(inputs, u.start);
      const ambiguous = c.known + c.unknown >= 2;
      const inBreak = measure(intersect([u], breaks));
      allocations.push({
        ownerDate: date,
        localDate: date,
        sessionId: session.id,
        role: 'UNSCHEDULED',
        segment: null,
        decision: null,
        start: u.start,
        end: u.end,
        netMs: u.end - u.start - (orgClass === 'UNPAID' ? inBreak : 0),
        paidBreakMs: orgClass === 'PAID' ? inBreak : 0,
        unpaidBreakMs: orgClass === 'UNPAID' ? inBreak : 0,
        unclassifiedBreakMs: orgClass === null ? inBreak : 0,
        overlapStatus: 'NONE',
        overlapAuthorizationIds: [],
        ambiguous,
        declaredAssignmentId: session.declaredAssignmentId,
      });
      const type = ambiguous ? 'AMBIGUOUS_ALLOCATION' : 'UNSCHEDULED_ATTENDANCE';
      exceptions.push({
        type,
        localDate: date,
        derivationOwnerDate: date,
        // An inapplicable decision is a new cause (a new key): it is raised even where the plain
        // unscheduled time was dismissed earlier (fail closed).
        dedupe: inapplicable
          ? dedupeKey(type, session.id, iso(u.start), iso(u.end), 'DECISION_INAPPLICABLE')
          : dedupeKey(type, session.id, iso(u.start), iso(u.end)),
        details: {
          startAt: iso(u.start),
          endAt: iso(u.end),
          declared: session.declaredAssignmentId !== null,
          ...(inapplicable ? { decisionInapplicable: true } : {}),
        },
        sessionId: session.id,
        ownerProgramId: null,
      });
    };
    for (const u of subtract([span], allocated)) {
      const decs = inputs.decisions.filter((d) => d.start < u.end && u.start < d.end);
      if (decs.length === 0) {
        pushOpen(u, false);
        continue;
      }
      // Elementary pieces: decision bounds, local date changes and target context changes.
      const points = boundaries(
        decs.map((d) => ({ start: d.start, end: d.end })),
        [
          ...dateChanges(u.start, u.end, inputs.timeZone),
          ...decs.flatMap((d) => contextChanges(inputs, d)),
        ],
      );
      type Outcome =
        | { kind: 'DECIDED'; target: DecidedTarget; localDate: string }
        | { kind: 'OPEN'; inapplicable: boolean };
      const outcomes: { p: Interval; o: Outcome }[] = cut(u, points).map((p) => {
        const covering = decs.filter((d) => d.start <= p.start && p.end <= d.end);
        // Current decisions never overlap (database guard); should two ever cover one instant,
        // nothing is chosen (fail closed).
        const only = covering.length === 1 ? covering[0]! : null;
        if (only && applicable(only)) {
          const target = decidedTargetAt(inputs, only, p.start);
          if (target) {
            return {
              p,
              o: {
                kind: 'DECIDED',
                target,
                localDate: localDateOf(new Date(p.start), inputs.timeZone),
              },
            };
          }
        }
        return { p, o: { kind: 'OPEN', inapplicable: covering.length > 0 } };
      });
      const sameOutcome = (x: Outcome, y: Outcome) =>
        x.kind === 'DECIDED' && y.kind === 'DECIDED'
          ? x.localDate === y.localDate &&
            x.target.id === y.target.id &&
            x.target.programId === y.target.programId &&
            x.target.policyRevisionId === y.target.policyRevisionId &&
            x.target.classification === y.target.classification
          : x.kind === 'OPEN' && y.kind === 'OPEN' && x.inapplicable === y.inapplicable;
      const merged: { p: Interval; o: Outcome }[] = [];
      for (const x of outcomes) {
        const last = merged[merged.length - 1];
        if (last && last.p.end === x.p.start && sameOutcome(last.o, x.o)) {
          merged[merged.length - 1] = { p: { start: last.p.start, end: x.p.end }, o: last.o };
        } else merged.push(x);
      }
      for (const { p, o } of merged) {
        if (o.kind === 'OPEN') {
          pushOpen(p, o.inapplicable);
          continue;
        }
        const c = candidates(inputs, p.start);
        const inBreak = measure(intersect([p], breaks));
        const cls = o.target.classification;
        allocations.push({
          ownerDate: date,
          localDate: o.localDate,
          sessionId: session.id,
          role: 'DECIDED',
          segment: null,
          decision: o.target,
          start: p.start,
          end: p.end,
          netMs: p.end - p.start - (cls === 'UNPAID' ? inBreak : 0),
          paidBreakMs: cls === 'PAID' ? inBreak : 0,
          unpaidBreakMs: cls === 'UNPAID' ? inBreak : 0,
          unclassifiedBreakMs: cls === null ? inBreak : 0,
          overlapStatus: 'NONE',
          overlapAuthorizationIds: [],
          ambiguous: c.known + c.unknown >= 2,
          declaredAssignmentId: session.declaredAssignmentId,
        });
        decided.push({ p, target: o.target });
      }
    }

    // Person-level break classification, piece by piece (AT79, Q5).
    const allocCuts = boundaries([...raw.map((r) => r.piece), ...decided.map((x) => x.p)]);
    for (const b of breaks) {
      for (const p of cut(b, allocCuts)) {
        const covering = raw.filter((r) => overlaps(r.piece, p));
        const len = p.end - p.start;
        // Phase 4.6C (C4): break time in decided time follows the target's resolved policy;
        // with no classification it stays UNCLASSIFIED (never assumed unpaid).
        const decidedCover = covering.length === 0 ? decided.find((x) => overlaps(x.p, p)) : null;
        if (decidedCover) {
          const cls = decidedCover.target.classification;
          if (cls === 'UNPAID') {
            breakUnpaid += len;
            unpaidPersonLevel.push(p);
          } else if (cls === 'PAID') breakPaid += len;
          else breakUnclassified += len;
          continue;
        }
        if (covering.length === 0) {
          if (orgClass === 'UNPAID') {
            breakUnpaid += len;
            unpaidPersonLevel.push(p);
          } else if (orgClass === 'PAID') breakPaid += len;
          else breakUnclassified += len;
          continue;
        }
        const classes = new Set(
          covering.map(
            (r) => (r.seg.resolution as { classification: BreakClass | null }).classification,
          ),
        );
        if (classes.size === 1 && classes.has('UNPAID')) {
          breakUnpaid += len;
          unpaidPersonLevel.push(p);
        } else if (classes.size === 1 && classes.has('PAID')) breakPaid += len;
        else breakMixed += len;
      }
    }

    // Required breaks (session rules, P4-D29; Owner clarification): satisfied only by break time
    // unpaid under every applicable overlapping allocation. REVIEW only; nothing deducted.
    const rules = inputs.sessionRules.get(session.rulesRevisionId)!.rules;
    const length = span.end - span.start;
    const unpaidInSession = measure(intersect(unpaidPersonLevel, [span]));
    (rules?.session?.requiredBreaks ?? []).forEach((rule, index) => {
      if (length < rule.afterMinutes * 60_000) return;
      if (unpaidInSession >= rule.minUnpaidMinutes * 60_000) return;
      exceptions.push({
        type: 'REQUIRED_BREAK_NOT_TAKEN',
        localDate: date,
        derivationOwnerDate: date,
        dedupe: dedupeKey('REQUIRED_BREAK_NOT_TAKEN', session.id, index, length, unpaidInSession),
        details: {
          rule: index,
          afterMinutes: rule.afterMinutes,
          minUnpaidMinutes: rule.minUnpaidMinutes,
          unpaidBreakMinutes: Math.floor(unpaidInSession / 60_000),
          meaning: 'REQUIRED_UNPAID_BREAK_NOT_SATISFIED',
        },
        sessionId: session.id,
        ownerProgramId: null,
      });
    });

    // P4-D27: a kiosk location that differs from the work location of the duty it falls in.
    for (const r of raw) {
      const loc = r.seg.workLocationId;
      if (loc === null) continue;
      const events: [string | null, number, string | null][] = [
        [session.startEventId, session.start, session.startLocationId],
        [session.endEventId, session.end, session.endLocationId],
      ];
      for (const [eventId, at, deviceLoc] of events) {
        if (eventId === null || deviceLoc === null || deviceLoc === loc) continue;
        if (at < r.seg.start || at > r.seg.end) continue;
        exceptions.push({
          type: 'LOCATION_MISMATCH',
          localDate: r.seg.localDate,
          derivationOwnerDate: date,
          dedupe: dedupeKey('LOCATION_MISMATCH', eventId, r.seg.key),
          details: { at: iso(at), occurrenceId: r.seg.occurrenceId },
          eventId,
          ownerProgramId: r.seg.programId,
        });
      }
    }
  }

  const unpaid = normalize(unpaidPersonLevel);
  const netUnique = measure(subtract(physical, unpaid));
  const unscheduled = allocations.filter((a) => a.role === 'UNSCHEDULED');
  const timedMine = mine.filter(timed);
  const presence = inputs.presence.filter((p) => p.localDate === date);
  const confirmed = presence.filter(
    (p) => inputs.confirmations.get(p.occurrenceId)?.status === 'CONFIRMED',
  ).length;
  const flagged = presence.filter(
    (p) => inputs.confirmations.get(p.occurrenceId)?.status === 'FLAGGED',
  ).length;
  allocations.sort(allocationOrder);
  exceptions.sort((a, b) => a.dedupe.localeCompare(b.dedupe));

  const result = {
    physicalMs: measure(physical),
    netUniqueMs: netUnique,
    uniqueScheduledMs: measure(timedMine.map((s) => ({ start: s.start, end: s.end }))),
    unscheduledMs: measure(unscheduled),
    ambiguousMs: measure(unscheduled.filter((a) => a.ambiguous)),
    breakPaidMs: breakPaid,
    breakUnpaidMs: breakUnpaid,
    breakMixedMs: breakMixed,
    breakUnclassifiedMs: breakUnclassified,
    presenceExpected: presence.length,
    presenceConfirmed: confirmed,
    presenceFlagged: flagged,
  };
  const assignmentIds = [...new Set([...touching, ...mine].map((s) => s.assignmentId))].sort();
  const hash = derivationHash({
    kind: 'PERSON_DAY',
    version: DERIVATION_VERSION,
    personId: inputs.personId,
    date,
    state: provisional ? 'PROVISIONAL' : 'FULL',
    sessions: owned.map((s) => ({
      id: s.id,
      status: s.status,
      startAt: iso(s.start),
      endAt: s.end === null ? null : iso(s.end),
      startEventId: s.startEventId,
      endEventId: s.endEventId,
      rulesRevisionId: s.rulesRevisionId,
      breaks: s.breaks.map((b) => ({
        id: b.id,
        startAt: iso(b.start),
        endAt: b.end === null ? null : iso(b.end),
      })),
    })),
    segments: [...new Map([...touching, ...mine].map((s) => [s.key, s])).values()]
      .sort((x, y) => x.start - y.start || x.key.localeCompare(y.key))
      .map(segmentCanonical),
    assignments: assignmentIds.map((id) => assignmentCanonical(inputs, id)),
    authorizations: [...new Set(allocations.flatMap((a) => [...a.overlapAuthorizationIds]))]
      .sort()
      .map((id) => {
        const a = inputs.authorizations.find((x) => x.id === id)!;
        return {
          id,
          approvedAt: iso(a.approvedAt),
          revokedAt: a.revokedAt === null ? null : iso(a.revokedAt),
        };
      }),
    presence: presence.map((p) => ({
      occurrenceId: p.occurrenceId,
      fingerprint: p.fingerprint.toString('hex'),
      policyRevisionId: p.policyRevisionId,
      confirmation: inputs.confirmations.get(p.occurrenceId) ?? null,
    })),
    // Phase 4.6C: the current decisions overlapping the day's closed sessions, with whether each
    // applies; a day without any keeps the versioned empty input (its hash is unchanged).
    allocationDecisions: decisionsInput(
      inputs.decisions.filter((d) => closed.some((c) => d.start < c.end && c.start < d.end)),
      applicable,
    ),
    outputs: { ...result, allocations: allocations.map(allocationCanonical) },
  });
  return {
    date,
    state: provisional ? 'PROVISIONAL' : 'FULL',
    underivableCode: null,
    ...result,
    allocations,
    exceptions,
    hash,
  };
}

/** One allocation as the assignment-day stage sees it (fresh or stored). */
interface AggregateAllocation {
  readonly ownerDate: string;
  readonly localDate: string;
  readonly sessionId: string;
  readonly assignmentId: string;
  readonly segmentKeyOrFingerprint: string;
  readonly segmentStart: number;
  readonly segmentEnd: number;
  readonly policyRevisionId: string | null;
  readonly start: number;
  readonly end: number;
  readonly netMs: number;
  readonly paidBreakMs: number;
  readonly unpaidBreakMs: number;
  readonly overlapStatus: string;
  readonly overlapAuthorizationIds: readonly string[];
}

function fromFresh(a: AllocationRow): AggregateAllocation | null {
  if (a.decision) {
    return {
      ownerDate: a.ownerDate,
      localDate: a.localDate,
      sessionId: a.sessionId,
      assignmentId: a.decision.assignmentId,
      segmentKeyOrFingerprint: `decision:${a.decision.id}`,
      segmentStart: a.start,
      segmentEnd: a.end,
      policyRevisionId: a.decision.policyRevisionId,
      start: a.start,
      end: a.end,
      netMs: a.netMs,
      paidBreakMs: a.paidBreakMs,
      unpaidBreakMs: a.unpaidBreakMs,
      overlapStatus: a.overlapStatus,
      overlapAuthorizationIds: a.overlapAuthorizationIds,
    };
  }
  if (!a.segment) return null;
  return {
    ownerDate: a.ownerDate,
    localDate: a.localDate,
    sessionId: a.sessionId,
    assignmentId: a.segment.assignmentId,
    segmentKeyOrFingerprint: a.segment.fingerprint.toString('hex'),
    segmentStart: a.segment.start,
    segmentEnd: a.segment.end,
    policyRevisionId: a.segment.resolution.ok ? a.segment.resolution.revisionId : null,
    start: a.start,
    end: a.end,
    netMs: a.netMs,
    paidBreakMs: a.paidBreakMs,
    unpaidBreakMs: a.unpaidBreakMs,
    overlapStatus: a.overlapStatus,
    overlapAuthorizationIds: a.overlapAuthorizationIds,
  };
}

function fromStored(a: StoredAllocation): AggregateAllocation | null {
  if (a.role === 'DECIDED' && a.assignmentId !== null && a.allocationDecisionId !== null) {
    // The same values `fromFresh` gives a DECIDED row (the hashes match whichever window runs).
    return {
      ownerDate: a.ownerDate,
      localDate: a.localDate,
      sessionId: a.sessionId,
      assignmentId: a.assignmentId,
      segmentKeyOrFingerprint: `decision:${a.allocationDecisionId}`,
      segmentStart: a.start,
      segmentEnd: a.end,
      policyRevisionId: a.policyRevisionId,
      start: a.start,
      end: a.end,
      netMs: a.netMs,
      paidBreakMs: a.paidBreakMs,
      unpaidBreakMs: a.unpaidBreakMs,
      overlapStatus: a.overlapStatus,
      overlapAuthorizationIds: a.overlapAuthorizationIds,
    };
  }
  if (a.role !== 'ORIGINAL' && a.role !== 'COVERAGE') return null;
  if (a.assignmentId === null || a.segmentFingerprint === null) {
    return null;
  }
  return {
    ownerDate: a.ownerDate,
    localDate: a.localDate,
    sessionId: a.sessionId,
    assignmentId: a.assignmentId,
    segmentKeyOrFingerprint: a.segmentFingerprint.toString('hex'),
    segmentStart: a.segmentStart!,
    segmentEnd: a.segmentEnd!,
    policyRevisionId: a.policyRevisionId,
    start: a.start,
    end: a.end,
    netMs: a.netMs,
    paidBreakMs: a.paidBreakMs,
    unpaidBreakMs: a.unpaidBreakMs,
    overlapStatus: a.overlapStatus,
    overlapAuthorizationIds: a.overlapAuthorizationIds,
  };
}

/** Phase 4.6C: the assignment-day decision input, from its DECIDED allocations. */
function assignmentDecisionsInput(allocs: readonly AggregateAllocation[]): Canonical {
  const ids = [
    ...new Set(
      allocs
        .map((a) => a.segmentKeyOrFingerprint)
        .filter((k) => k.startsWith('decision:'))
        .map((k) => k.slice('decision:'.length)),
    ),
  ].sort();
  return ids.length === 0 ? ALLOCATION_DECISIONS_INPUT : { schema: 1, items: ids };
}

/**
 * Derive a window: owners `center − 1 … center + 1`, then the assignment-days and segment
 * classifications of `center − 2 … center + 2` from the fresh owners and the stored allocations
 * of the outer owners (an allocation of a session reaches at most one date either side).
 */
export function deriveWindow(
  inputs: WindowInputs,
  existingAssignmentDays: ReadonlySet<string> = inputs.existingAssignmentDays,
): WindowResult {
  const owners = inputs.owners.map((d) => deriveOwner(inputs, d));
  const ownerState = new Map<string, string>(inputs.storedDayStates);
  for (const o of owners) ownerState.set(o.date, o.state);

  const fresh = owners.flatMap((o) => o.allocations).map(fromFresh);
  const stored = inputs.storedAllocations
    .filter((a) => !inputs.owners.includes(a.ownerDate))
    .map(fromStored);
  const all = [...fresh, ...stored].filter((a): a is AggregateAllocation => a !== null);
  const sessionById = new Map(inputs.sessions.map((s) => [s.id, s]));
  const breakIntervals = (sessionId: string) => {
    const s = sessionById.get(sessionId);
    return s ? breaksOf(s) : [];
  };

  const assignmentDays: AssignmentDayResult[] = [];
  const segmentExceptions: RaisedException[] = [];
  const segmentExceptionDates: string[] = [];
  for (const date of inputs.aggregateDates) {
    const segs = inputs.segments.filter((s) => s.localDate === date);
    const allocs = all.filter((a) => a.localDate === date);
    const presence = inputs.presence.filter((p) => p.localDate === date);
    const ids = new Set<string>([
      ...allocs.map((a) => a.assignmentId),
      ...presence.map((p) => p.assignmentId),
    ]);
    const dateKnown = inputs.owners.includes(date) || inputs.storedDayStates.has(date);
    if (dateKnown) for (const s of segs) ids.add(s.assignmentId);
    for (const key of existingAssignmentDays) {
      const [d, id] = key.split('|');
      if (d === date && id) ids.add(id);
    }
    let segmentDateComplete = true;
    for (const assignmentId of [...ids].sort()) {
      const aSegs = segs.filter((s) => s.assignmentId === assignmentId);
      const aAllocs = allocs
        .filter((a) => a.assignmentId === assignmentId)
        .sort(
          (x, y) =>
            x.start - y.start || x.segmentKeyOrFingerprint.localeCompare(y.segmentKeyOrFingerprint),
        );
      const touchingSessions = inputs.sessions.filter(
        (s) =>
          aSegs.some((g) =>
            overlaps({ start: g.start, end: g.end }, { start: s.start, end: s.end ?? s.horizon }),
          ) || aAllocs.some((a) => a.sessionId === s.id),
      );
      const relevantOwners = new Set(touchingSessions.map((s) => s.ownerDate));
      const unresolved = aSegs.find((s) => !s.resolution.ok);
      const underivableOwner = [...relevantOwners].find((d) => ownerState.get(d) === 'UNDERIVABLE');
      const aPresence = presence.filter((p) => p.assignmentId === assignmentId);
      const notDerived = [...relevantOwners].find((d) => {
        const st = ownerState.get(d);
        return st !== 'FULL' && st !== 'PROVISIONAL' && st !== 'UNDERIVABLE';
      });
      if (!unresolved && !underivableOwner && notDerived) {
        // A contributing owner day has no valid derivation yet (pending, or physical-only after
        // a transient failure): no value may stand (Q11), and the day is not provisional.
        segmentDateComplete = false;
        assignmentDays.push({
          date,
          assignmentId,
          state: 'PHYSICAL_ONLY',
          underivableCode: null,
          attributedMs: 0,
          attributedScheduledMs: 0,
          paidBreakMs: 0,
          unpaidBreakMs: 0,
          presenceExpected: 0,
          presenceConfirmed: 0,
          presenceFlagged: 0,
          hash: null,
        });
        continue;
      }
      if (unresolved || underivableOwner) {
        segmentDateComplete = false;
        assignmentDays.push({
          date,
          assignmentId,
          state: 'UNDERIVABLE',
          underivableCode:
            unresolved && !unresolved.resolution.ok
              ? unresolved.resolution.code
              : 'OWNER_DAY_UNDERIVABLE',
          attributedMs: 0,
          attributedScheduledMs: 0,
          paidBreakMs: 0,
          unpaidBreakMs: 0,
          presenceExpected: 0,
          presenceConfirmed: 0,
          presenceFlagged: 0,
          hash: null,
        });
        continue;
      }
      const provisional =
        touchingSessions.some((s) => s.status !== 'CLOSED') ||
        // A contributing owner day that is provisional (open or unresolved evidence).
        [...relevantOwners].some((d) => ownerState.get(d) === 'PROVISIONAL');
      const allocated = union(aAllocs.map((a) => ({ start: a.start, end: a.end })));
      const unpaidParts: Interval[] = [];
      const paidParts: Interval[] = [];
      for (const a of aAllocs) {
        const inBreak = intersect([{ start: a.start, end: a.end }], breakIntervals(a.sessionId));
        // An allocation's break part is wholly paid or wholly unpaid under its own policy.
        if (a.unpaidBreakMs > 0) unpaidParts.push(...inBreak);
        else if (a.paidBreakMs > 0) paidParts.push(...inBreak);
      }
      const unpaid = union(unpaidParts);
      const attributed = measure(subtract(allocated, unpaid));
      const timedSegs = aSegs.filter(timed);
      const scheduled = measure(timedSegs.map((s) => ({ start: s.start, end: s.end })));
      const confirmed = aPresence.filter(
        (p) => inputs.confirmations.get(p.occurrenceId)?.status === 'CONFIRMED',
      ).length;
      const flaggedCount = aPresence.filter(
        (p) => inputs.confirmations.get(p.occurrenceId)?.status === 'FLAGGED',
      ).length;
      const state: DerivedState = provisional ? 'PROVISIONAL' : 'FULL';
      // The assignment-day hash (P4-D17, review F6): this assignment's allocations, segments and
      // confirmations, the Person-level session and break intervals CLIPPED to them, the ids of
      // the events bounding them, the assignment inputs (Q7) and the empty decision input (Q3).
      const windows = union(
        timedSegs.map((s) => ({ start: s.start, end: s.end })),
        allocated,
      );
      const clippedSessions = touchingSessions
        .filter((s) => s.status === 'CLOSED')
        .map((s) => ({
          id: s.id,
          intervals: intersect([{ start: s.start, end: s.end! }], windows).map((i) => [
            iso(i.start),
            iso(i.end),
          ]),
          breaks: intersect(breaksOf(s), windows).map((i) => [iso(i.start), iso(i.end)]),
          events: [
            ...(windows.some((w) => s.start >= w.start && s.start < w.end) ? [s.startEventId] : []),
            ...(s.end !== null &&
            s.endEventId !== null &&
            windows.some((w) => s.end! > w.start && s.end! <= w.end)
              ? [s.endEventId]
              : []),
          ],
        }));
      const outputs = {
        attributedMs: attributed,
        attributedScheduledMs: scheduled,
        paidBreakMs: measure(subtract(union(paidParts), unpaid)),
        unpaidBreakMs: measure(unpaid),
        presenceExpected: aPresence.length,
        presenceConfirmed: confirmed,
        presenceFlagged: flaggedCount,
      };
      const hash = derivationHash({
        kind: 'ASSIGNMENT_DAY',
        version: DERIVATION_VERSION,
        personId: inputs.personId,
        date,
        assignment: assignmentCanonical(inputs, assignmentId),
        state,
        segments: timedSegs
          .sort((x, y) => x.start - y.start || x.key.localeCompare(y.key))
          .map(segmentCanonical),
        allocations: aAllocs.map((a) => ({
          ownerDate: a.ownerDate,
          sessionId: a.sessionId,
          fingerprint: a.segmentKeyOrFingerprint,
          policyRevisionId: a.policyRevisionId,
          startAt: iso(a.start),
          endAt: iso(a.end),
          netMs: a.netMs,
          paidBreakMs: a.paidBreakMs,
          unpaidBreakMs: a.unpaidBreakMs,
          overlapStatus: a.overlapStatus,
          overlapAuthorizationIds: [...a.overlapAuthorizationIds],
        })),
        sessions: clippedSessions,
        presence: aPresence.map((p) => ({
          occurrenceId: p.occurrenceId,
          fingerprint: p.fingerprint.toString('hex'),
          policyRevisionId: p.policyRevisionId,
          confirmation: inputs.confirmations.get(p.occurrenceId) ?? null,
        })),
        // Phase 4.6C: the decisions this assignment-day's DECIDED time applies (else Q3 empty).
        allocationDecisions: assignmentDecisionsInput(aAllocs),
        outputs,
      });
      assignmentDays.push({
        date,
        assignmentId,
        state,
        underivableCode: null,
        ...outputs,
        hash,
      });
    }

    // Late start and early departure (P4-D13: classification only, INFO), per published TIMED
    // segment piece, from every allocation of it whatever session produced it. Not evaluated
    // while a session touching the segment is still open or unresolved, or while a contributing
    // owner day is not validly derived (nothing would be certain yet).
    for (const seg of segs.filter(timed)) {
      const touchingSessions = inputs.sessions.filter((s) =>
        overlaps({ start: seg.start, end: seg.end }, { start: s.start, end: s.end ?? s.horizon }),
      );
      const uncertain =
        touchingSessions.some((s) => s.status !== 'CLOSED') ||
        touchingSessions.some((s) => {
          const st = ownerState.get(s.ownerDate);
          return st !== 'FULL' && st !== 'PROVISIONAL';
        });
      if (uncertain) {
        segmentDateComplete = false;
        continue;
      }
      const fp = seg.fingerprint.toString('hex');
      const pieces = all.filter(
        (a) =>
          a.segmentKeyOrFingerprint === fp &&
          a.segmentStart === seg.start &&
          a.segmentEnd === seg.end,
      );
      if (pieces.length === 0) continue;
      const firstPiece = pieces.reduce((a, b) => (b.start < a.start ? b : a));
      const lastPiece = pieces.reduce((a, b) => (b.end > a.end ? b : a));
      const first = firstPiece.start;
      const last = lastPiece.end;
      const r = seg.resolution as {
        graceLateMinutes: number | null;
        graceEarlyMinutes: number | null;
      };
      if (r.graceLateMinutes !== null && first > seg.start + r.graceLateMinutes * 60_000) {
        segmentExceptions.push({
          type: 'LATE_START',
          localDate: date,
          derivationOwnerDate: date,
          dedupe: dedupeKey('LATE_START', inputs.personId, seg.key, iso(first)),
          details: {
            scheduledAt: iso(seg.start),
            firstAt: iso(first),
            occurrenceId: seg.occurrenceId,
          },
          sessionId: firstPiece.sessionId,
          ownerProgramId: seg.programId,
        });
      }
      if (r.graceEarlyMinutes !== null && last < seg.end - r.graceEarlyMinutes * 60_000) {
        segmentExceptions.push({
          type: 'EARLY_DEPARTURE',
          localDate: date,
          derivationOwnerDate: date,
          dedupe: dedupeKey('EARLY_DEPARTURE', inputs.personId, seg.key, iso(last)),
          details: {
            scheduledEndAt: iso(seg.end),
            lastAt: iso(last),
            occurrenceId: seg.occurrenceId,
          },
          sessionId: lastPiece.sessionId,
          ownerProgramId: seg.programId,
        });
      }
    }
    if (segmentDateComplete) segmentExceptionDates.push(date);
  }
  segmentExceptions.sort((a, b) => a.dedupe.localeCompare(b.dedupe));
  return { owners, assignmentDays, segmentExceptions, segmentExceptionDates };
}
