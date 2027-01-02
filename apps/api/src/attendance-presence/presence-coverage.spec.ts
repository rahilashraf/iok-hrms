import { describe, expect, it } from 'vitest';
import {
  type CoverageBreak,
  type CoverageSession,
  coverageOf,
  coverageRemovedSince,
  lastRecordedEvidence,
  onBreakAt,
  sessionCovers,
} from './presence-coverage.js';

const MIN = 60_000;
const LOC = '00000000-0000-4000-8000-00000000000a';
const OTHER = '00000000-0000-4000-8000-00000000000b';
/** 2027-03-14 is the Toronto spring-forward day; instants are UTC milliseconds throughout. */
const T = Date.parse('2027-03-14T17:15:00.000Z');
const duty = (location: string | null = LOC, anchor = T) => ({
  occurrenceId: 'occ',
  anchorStart: new Date(anchor),
  context: { workLocationId: location },
});
const session = (over: Partial<CoverageSession> = {}): CoverageSession => ({
  id: 's1',
  status: 'CLOSED',
  start: T - 60 * MIN,
  end: T + 60 * MIN,
  horizon: T + 600 * MIN,
  startLocationId: LOC,
  breaks: [],
  createdAt: T - 60 * MIN,
  voidedAt: null,
  unresolvedAt: null,
  closedAt: T + 60 * MIN,
  ...over,
});
const NOW = new Date(T + 120 * MIN);
/** Recorded long before any instant the tests judge. */
const EARLY = { recordedAt: T - 1000 * MIN, endRecordedAt: T - 1000 * MIN };
const auto = (start: number, end: number): CoverageBreak => ({
  start,
  end,
  autoClosed: true,
  ...EARLY,
});

describe('presence coverage (Imam exception D1–D3)', () => {
  it('D1: a closed session in progress at the scheduled start covers it, inclusive at both ends', () => {
    expect(coverageOf(duty(), [session()], NOW)).toMatchObject({
      occurrenceId: 'occ',
      sessionId: 's1',
      sessionStatus: 'CLOSED',
      provisional: false,
      workLocationId: LOC,
    });
    expect(coverageOf(duty(), [session({ start: T })], NOW)).not.toBeNull();
    expect(coverageOf(duty(), [session({ end: T })], NOW)).not.toBeNull();
    expect(coverageOf(duty(), [session({ start: T + 1 })], NOW)).toBeNull();
    expect(coverageOf(duty(), [session({ end: T - 1 })], NOW)).toBeNull();
  });

  it('D1: an open session covers provisionally, only once the start has passed and within its horizon', () => {
    const open = session({ status: 'OPEN', end: null });
    expect(coverageOf(duty(), [open], NOW)).toMatchObject({ provisional: true, sessionEnd: null });
    expect(coverageOf(duty(), [open], new Date(T))).not.toBeNull();
    expect(coverageOf(duty(), [open], new Date(T - 1))).toBeNull();
    expect(
      coverageOf(duty(), [session({ status: 'OPEN', end: null, horizon: T - 1 })], NOW),
    ).toBeNull();
  });

  it('D1 safeguard: an unresolved session covers only up to its last recorded evidence, never to its horizon', () => {
    const clockInOnly = session({ status: 'UNRESOLVED', end: null, start: T - 60 * MIN });
    expect(lastRecordedEvidence(clockInOnly)).toBe(T - 60 * MIN);
    expect(coverageOf(duty(), [clockInOnly], NOW)).toBeNull();
    expect(
      coverageOf(duty(), [session({ status: 'UNRESOLVED', end: null, start: T })], NOW),
    ).toMatchObject({
      provisional: true,
    });
    // A break recorded after the start is evidence of presence up to its end.
    const withBreak = session({
      status: 'UNRESOLVED',
      end: null,
      breaks: [
        { start: T - 30 * MIN, end: T - 20 * MIN, autoClosed: false, ...EARLY },
        { start: T + 30 * MIN, end: T + 40 * MIN, autoClosed: false, ...EARLY },
      ],
    });
    expect(lastRecordedEvidence(withBreak)).toBe(T + 40 * MIN);
    expect(coverageOf(duty(), [withBreak], NOW)).not.toBeNull();
    // An open break's start is the last evidence.
    const openBreak = session({
      status: 'UNRESOLVED',
      end: null,
      breaks: [{ start: T - 5 * MIN, end: null, autoClosed: false, ...EARLY }],
    });
    expect(lastRecordedEvidence(openBreak)).toBe(T - 5 * MIN);
    expect(coverageOf(duty(), [openBreak], NOW)).toBeNull();
    // D1 with D2 (2027-01-02): the last evidence is a break ending exactly at the start. The
    // evidence reaches the start and the Person is back on duty there, so it covers; one
    // millisecond earlier it does not reach the start.
    const backAtStart = session({
      status: 'UNRESOLVED',
      end: null,
      breaks: [{ start: T - 15 * MIN, end: T, autoClosed: false, ...EARLY }],
    });
    expect(lastRecordedEvidence(backAtStart)).toBe(T);
    expect(coverageOf(duty(), [backAtStart], NOW)).not.toBeNull();
    const backJustBefore = session({
      status: 'UNRESOLVED',
      end: null,
      breaks: [{ start: T - 15 * MIN, end: T - 1, autoClosed: false, ...EARLY }],
    });
    expect(coverageOf(duty(), [backJustBefore], NOW)).toBeNull();
  });

  it('D1: a voided session never covers', () => {
    expect(coverageOf(duty(), [session({ status: 'VOID', voidedAt: T })], NOW)).toBeNull();
  });

  it('D2 (Owner decision 2027-01-02): break start ≤ start < break end; a break ending exactly at the start is back on duty', () => {
    const at = (b: CoverageBreak) => coverageOf(duty(), [session({ breaks: [b] })], NOW);
    // Spanning the start: on break.
    expect(at({ start: T - 10 * MIN, end: T + 10 * MIN, autoClosed: false, ...EARLY })).toBeNull();
    // Ending immediately before the start: covered.
    expect(at({ start: T - 10 * MIN, end: T - MIN, autoClosed: false, ...EARLY })).not.toBeNull();
    expect(at({ start: T - 10 * MIN, end: T - 1, autoClosed: false, ...EARLY })).not.toBeNull();
    // Ending exactly at the start: back on duty, covered (end-exclusive).
    expect(at({ start: T - 10 * MIN, end: T, autoClosed: false, ...EARLY })).not.toBeNull();
    expect(
      onBreakAt({ breaks: [{ start: T - 10 * MIN, end: T, autoClosed: false, ...EARLY }] }, T),
    ).toBe(false);
    // Ending immediately after the start: on break.
    expect(at({ start: T - 10 * MIN, end: T + 1, autoClosed: false, ...EARLY })).toBeNull();
    expect(at({ start: T - 10 * MIN, end: T + MIN, autoClosed: false, ...EARLY })).toBeNull();
    // Starting exactly at the start: on break (start-inclusive).
    expect(at({ start: T, end: T + 10 * MIN, autoClosed: false, ...EARLY })).toBeNull();
    expect(
      onBreakAt({ breaks: [{ start: T, end: T + 10 * MIN, autoClosed: false, ...EARLY }] }, T),
    ).toBe(true);
    // Starting immediately after the start: covered.
    expect(at({ start: T + 1, end: T + 10 * MIN, autoClosed: false, ...EARLY })).not.toBeNull();
    expect(at({ start: T + MIN, end: T + 10 * MIN, autoClosed: false, ...EARLY })).not.toBeNull();
    // Open breaks started before or exactly at the start: on break; after it: not.
    expect(
      onBreakAt({ breaks: [{ start: T - 1, end: null, autoClosed: false, ...EARLY }] }, T),
    ).toBe(true);
    expect(onBreakAt({ breaks: [{ start: T, end: null, autoClosed: false, ...EARLY }] }, T)).toBe(
      true,
    );
    expect(
      onBreakAt({ breaks: [{ start: T + 1, end: null, autoClosed: false, ...EARLY }] }, T),
    ).toBe(false);
    expect(
      coverageOf(
        duty(),
        [
          session({
            status: 'OPEN',
            end: null,
            breaks: [{ start: T - MIN, end: null, autoClosed: false, ...EARLY }],
          }),
        ],
        NOW,
      ),
    ).toBeNull();
    expect(
      coverageOf(
        duty(),
        [
          session({
            status: 'OPEN',
            end: null,
            breaks: [{ start: T, end: null, autoClosed: false, ...EARLY }],
          }),
        ],
        NOW,
      ),
    ).toBeNull();
  });

  it('D2 (Owner decision 2027-01-02, auto-closed breaks): a break closed only by the clock-out at the start still prevents coverage', () => {
    const explicit = (start: number, end: number | null): CoverageBreak => ({
      start,
      end,
      autoClosed: false,
      ...EARLY,
    });
    const closedAt = (end: number, breaks: CoverageBreak[]) =>
      coverageOf(duty(), [session({ end, closedAt: end + 30 * MIN, breaks })], NOW);
    // Automatic closure at exactly the start: the Person never returned, so not covered.
    expect(closedAt(T, [auto(T - 15 * MIN, T)])).toBeNull();
    expect(onBreakAt({ breaks: [auto(T - 15 * MIN, T)] }, T)).toBe(true);
    // Explicit return exactly at the start: covered (unchanged).
    expect(closedAt(T + 60 * MIN, [explicit(T - 15 * MIN, T)])).not.toBeNull();
    // Explicit return, then the clock-out, both exactly at the start: covered.
    expect(closedAt(T, [explicit(T - 15 * MIN, T)])).not.toBeNull();
    // A clock-out exactly at the start with no active break: covered (unchanged).
    expect(closedAt(T, [])).not.toBeNull();
    expect(closedAt(T, [explicit(T - 30 * MIN, T - 20 * MIN)])).not.toBeNull();
    // An auto-closed break that started after the start does not reach back to it.
    expect(onBreakAt({ breaks: [auto(T + 1, T + 10 * MIN)] }, T)).toBe(false);
    // Ended by the clock-out before the start: not on break at the start.
    expect(onBreakAt({ breaks: [auto(T - 20 * MIN, T - 10 * MIN)] }, T)).toBe(false);
    // An auto-closed break's end is the clock-out, not evidence recorded during the session.
    expect(lastRecordedEvidence({ start: T - 60 * MIN, breaks: [auto(T - 20 * MIN, T)] })).toBe(
      T - 20 * MIN,
    );
  });

  it('D6: the session is judged with the breaks recorded when the prompt was closed (review of the auto-closed rule)', () => {
    const decided = T + 30 * MIN;
    const recorded = (
      start: number,
      end: number | null,
      autoClosed: boolean,
      recordedAt: number,
      endRecordedAt: number | null,
    ): CoverageBreak => ({ start, end, autoClosed, recordedAt, endRecordedAt });
    // On a break open at the decision (not covered then); the clock-out recorded later closes it
    // automatically at or before the start: nothing covered at the decision, no removal.
    for (const end of [T, T - 5 * MIN]) {
      const s = session({
        end,
        closedAt: T + 45 * MIN,
        breaks: [recorded(T - 20 * MIN, end, true, T - 20 * MIN, T + 45 * MIN)],
      });
      expect(coverageOf(duty(), [s], NOW)).toBeNull();
      expect(coverageRemovedSince(duty(), [s], new Date(decided))).toBe(false);
    }
    // Covered (OPEN, no break) at the decision; a backdated paper break and clock-out entered
    // afterwards end it at or before the start: the break did not exist then, so coverage was
    // removed and the prompt is re-raised.
    for (const end of [T, T - 5 * MIN]) {
      const s = session({
        end,
        closedAt: T + 45 * MIN,
        breaks: [recorded(T - 20 * MIN, end, true, T + 44 * MIN, T + 45 * MIN)],
      });
      expect(coverageOf(duty(), [s], NOW)).toBeNull();
      expect(coverageRemovedSince(duty(), [s], new Date(decided))).toBe(true);
    }
    // A break whose explicit return was recorded after the decision was still open then.
    const lateReturn = session({
      end: T - 5 * MIN,
      closedAt: T + 45 * MIN,
      breaks: [recorded(T - 20 * MIN, T - 10 * MIN, false, T - 20 * MIN, T + 40 * MIN)],
    });
    expect(coverageRemovedSince(duty(), [lateReturn], new Date(decided))).toBe(false);
    // A recorded return before the decision: covering then, so a removal once the backdated
    // clock-out ends the session before the start (unchanged, review H1).
    // UNRESOLVED at the decision: its last evidence is a break end recorded only after the
    // decision (a backdated BREAK_END), so at the decision the break was open and its evidence
    // stopped at the break start, before the start: nothing covered, no removal.
    const lateEvidence = session({
      end: T - 5 * MIN,
      closedAt: T + 45 * MIN,
      unresolvedAt: T + 20 * MIN,
      breaks: [recorded(T - 20 * MIN, T + 5 * MIN, false, T - 20 * MIN, T + 40 * MIN)],
    });
    expect(coverageRemovedSince(duty(), [lateEvidence], new Date(decided))).toBe(false);
    // A break after the start, fully recorded before the decision: its end was evidence then,
    // so the UNRESOLVED session covered, and closing it before the start is a removal.
    const evidenceAfter = (endRecordedAt: number) =>
      session({
        end: T - 5 * MIN,
        closedAt: T + 45 * MIN,
        unresolvedAt: T + 20 * MIN,
        breaks: [recorded(T + 5 * MIN, T + 10 * MIN, false, T + 5 * MIN, endRecordedAt)],
      });
    expect(coverageRemovedSince(duty(), [evidenceAfter(T + 10 * MIN)], new Date(decided))).toBe(
      true,
    );
    // Evidence after the start but its break start recorded after the decision: no evidence then.
    expect(
      coverageRemovedSince(
        duty(),
        [
          session({
            end: T - 5 * MIN,
            closedAt: T + 45 * MIN,
            unresolvedAt: T + 20 * MIN,
            breaks: [recorded(T + 5 * MIN, T + 10 * MIN, false, T + 40 * MIN, T + 40 * MIN)],
          }),
        ],
        new Date(decided),
      ),
    ).toBe(false);
    // VOID after the decision: judged with the breaks recorded then. A paper break over the
    // start recorded after the decision did not exist; one recorded before did.
    const voided = (recordedAt: number) =>
      session({
        status: 'VOID',
        voidedAt: T + 50 * MIN,
        breaks: [recorded(T - 10 * MIN, T + 10 * MIN, false, recordedAt, recordedAt)],
      });
    expect(coverageRemovedSince(duty(), [voided(T + 40 * MIN)], new Date(decided))).toBe(true);
    expect(coverageRemovedSince(duty(), [voided(T - 10 * MIN)], new Date(decided))).toBe(false);
    const returned = session({
      end: T - 5 * MIN,
      closedAt: T + 45 * MIN,
      breaks: [recorded(T - 20 * MIN, T - 10 * MIN, false, T - 20 * MIN, T - 10 * MIN)],
    });
    expect(coverageRemovedSince(duty(), [returned], new Date(decided))).toBe(true);
  });

  it('D3: the clock-in kiosk location must equal the duty location; unknown on either side never covers', () => {
    expect(coverageOf(duty(OTHER), [session()], NOW)).toBeNull();
    expect(coverageOf(duty(), [session({ startLocationId: OTHER })], NOW)).toBeNull();
    expect(coverageOf(duty(null), [session()], NOW)).toBeNull();
    expect(coverageOf(duty(), [session({ startLocationId: null })], NOW)).toBeNull();
    expect(
      sessionCovers(session({ startLocationId: null }), 'CLOSED', T, null, NOW.getTime()),
    ).toBe(false);
  });

  it('picks the covering session among several (only one can cover an instant)', () => {
    const before = session({ id: 's0', start: T - 300 * MIN, end: T - 200 * MIN });
    const after = session({ id: 's2', start: T + 10 * MIN, end: T + 100 * MIN });
    expect(coverageOf(duty(), [after, session(), before], NOW)?.sessionId).toBe('s1');
    expect(coverageOf(duty(), [after, before], NOW)).toBeNull();
  });

  it('D6: coverage removed since a reviewer closed the prompt — voided or unresolved later, judged as it was then', () => {
    const closedAt = new Date(T + 200 * MIN);
    // A covering session voided after the decision (a correction or void).
    expect(
      coverageRemovedSince(
        duty(),
        [session({ status: 'VOID', voidedAt: T + 300 * MIN })],
        closedAt,
      ),
    ).toBe(true);
    // Voided before the decision: the reviewer did not rely on it.
    expect(
      coverageRemovedSince(
        duty(),
        [session({ status: 'VOID', voidedAt: T + 100 * MIN })],
        closedAt,
      ),
    ).toBe(false);
    // Written after the decision: not the reviewer's evidence.
    expect(
      coverageRemovedSince(
        duty(),
        [session({ status: 'VOID', createdAt: T + 250 * MIN, voidedAt: T + 300 * MIN })],
        closedAt,
      ),
    ).toBe(false);
    // Open at the decision, unresolved later (a forgotten clock-out).
    expect(
      coverageRemovedSince(
        duty(),
        [session({ status: 'UNRESOLVED', end: null, unresolvedAt: T + 500 * MIN })],
        closedAt,
      ),
    ).toBe(true);
    // A voided session that never covered (another location) is not a removal.
    expect(
      coverageRemovedSince(
        duty(),
        [session({ status: 'VOID', voidedAt: T + 300 * MIN, startLocationId: OTHER })],
        closedAt,
      ),
    ).toBe(false);
    // A live session (still covering) is not a removal.
    expect(coverageRemovedSince(duty(), [session()], closedAt)).toBe(false);
  });

  it('D6: a session closed in place after the decision, before the start, is a removal (review H1)', () => {
    const decided = new Date(T + 30 * MIN);
    // OPEN at the decision (covering provisionally); a backdated clock-out recorded afterwards
    // ends it before the start.
    const backdated = session({ end: T - 15 * MIN, closedAt: T + 45 * MIN });
    expect(coverageOf(duty(), [backdated], NOW)).toBeNull();
    expect(coverageRemovedSince(duty(), [backdated], decided)).toBe(true);
    // Already closed before the start at the decision: the reviewer did not rely on it.
    expect(
      coverageRemovedSince(
        duty(),
        [session({ end: T - 15 * MIN, closedAt: T + 10 * MIN })],
        decided,
      ),
    ).toBe(false);
    // UNRESOLVED at the decision (last evidence after the start) and closed in place later.
    const resolved = session({
      end: T - 15 * MIN,
      closedAt: T + 45 * MIN,
      unresolvedAt: T + 20 * MIN,
      breaks: [{ start: T + 5 * MIN, end: T + 10 * MIN, autoClosed: false, ...EARLY }],
    });
    expect(coverageRemovedSince(duty(), [resolved], decided)).toBe(true);
    // A session closed after the decision that still covers is not a removal by itself (the
    // caller only asks when the duty is not covered now), and OPEN at the decision before the
    // start had passed covered nothing.
    expect(coverageRemovedSince(duty(), [backdated], new Date(T - 1))).toBe(false);
  });

  it('DST: instants are absolute; the spring-forward day changes nothing', () => {
    // 2027-03-14 02:00 EST → 03:00 EDT. A session from 01:30 EST to 03:30 EDT lasts one hour.
    const start = Date.parse('2027-03-14T06:30:00.000Z');
    const end = Date.parse('2027-03-14T07:30:00.000Z');
    const anchor = Date.parse('2027-03-14T07:00:00.000Z'); // 03:00 EDT
    expect(coverageOf(duty(LOC, anchor), [session({ start, end })], NOW)).not.toBeNull();
    expect(coverageOf(duty(LOC, end + 1), [session({ start, end })], NOW)).toBeNull();
  });
});
