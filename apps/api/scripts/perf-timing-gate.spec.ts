import { describe, expect, it } from 'vitest';
import {
  GROSS_REGRESSION_FACTOR,
  TimingGate,
  timingModeFrom,
  TIMING_MODE_VARIABLE,
} from './perf-timing-gate.js';

describe('perf timing gate', () => {
  describe('mode selection', () => {
    it('defaults to enforce when unset or empty', () => {
      expect(timingModeFrom({})).toBe('enforce');
      expect(timingModeFrom({ [TIMING_MODE_VARIABLE]: '' })).toBe('enforce');
      expect(timingModeFrom({ [TIMING_MODE_VARIABLE]: 'enforce' })).toBe('enforce');
    });

    it('accepts diagnostic only when set exactly', () => {
      expect(timingModeFrom({ [TIMING_MODE_VARIABLE]: 'diagnostic' })).toBe('diagnostic');
    });

    it('fails closed on any other value', () => {
      for (const bad of ['Diagnostic', 'off', 'false', '0', 'report', ' diagnostic']) {
        expect(() => timingModeFrom({ [TIMING_MODE_VARIABLE]: bad })).toThrow(
          /must be "enforce" or "diagnostic"/,
        );
      }
    });
  });

  describe('verdicts', () => {
    it('passes within the limit in both modes, with the same strict/inclusive semantics', () => {
      for (const mode of ['enforce', 'diagnostic'] as const) {
        const g = new TimingGate(mode);
        expect(g.check('a', 'p95', 59.9, 60)).toEqual({ kind: 'pass' });
        expect(g.check('a', 'p50', 300, 300, true)).toEqual({ kind: 'pass' });
        // Strict comparison: equal to the limit is a miss, as with toBeLessThan.
        expect(g.check('a', 'p95', 60, 60).kind).not.toBe('pass');
        // Inclusive comparison: just above is a miss, as with toBeLessThanOrEqual.
        expect(g.check('a', 'p50', 300.01, 300, true).kind).not.toBe('pass');
      }
    });

    it('enforce mode reports every miss as enforce-miss, including gross ones', () => {
      const g = new TimingGate('enforce');
      expect(g.check('m', 'p50', 329, 300, true)).toEqual({ kind: 'enforce-miss' });
      expect(g.check('m', 'p50', 100_000, 300, true)).toEqual({ kind: 'enforce-miss' });
      expect(g.annotations()).toEqual([]);
    });

    it('diagnostic mode records ordinary misses without failing', () => {
      const g = new TimingGate('diagnostic');
      expect(g.check('materialize', 'p50', 329.25, 300, true)).toEqual({
        kind: 'diagnostic-miss',
      });
      expect(g.misses()).toHaveLength(1);
      expect(g.misses()[0]).toMatchObject({ actualMs: 329.25, limitMs: 300, withinLimit: false });
    });

    it('diagnostic mode still fails beyond the gross-regression backstop', () => {
      const g = new TimingGate('diagnostic');
      const limit = 300;
      expect(g.check('m', 'p50', limit * GROSS_REGRESSION_FACTOR, limit, true)).toEqual({
        kind: 'diagnostic-miss',
      });
      expect(g.check('m', 'p50', limit * GROSS_REGRESSION_FACTOR + 0.1, limit, true)).toEqual({
        kind: 'gross-miss',
      });
    });
  });

  it('treats a non-finite measurement as gross: it fails in both modes', () => {
    for (const actual of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(new TimingGate('diagnostic').check('m', 'execution', actual, 60)).toEqual({
        kind: 'gross-miss',
      });
      expect(new TimingGate('enforce').check('m', 'execution', actual, 60)).toEqual({
        kind: 'enforce-miss',
      });
    }
  });

  describe('reporting', () => {
    it('makes diagnostic misses visible as annotations, a log report and a summary table', () => {
      const g = new TimingGate('diagnostic');
      g.check('program week', 'p95', 100, 1_800);
      g.check('materialize 26 weeks', 'p50', 329.25, 300, true);
      expect(g.banner()).toMatch(/DIAGNOSTIC/);
      expect(g.banner()).toMatch(/Not valid for acceptance/);
      const report = g.report();
      expect(report).toMatch(/1 of 2 thresholds missed/);
      // Misses are listed first.
      expect(report.split('\n')[1]).toMatch(
        /^MISS materialize 26 weeks p50 329.3 ms \(limit ≤ 300 ms\)/,
      );
      const annotations = g.annotations();
      expect(annotations).toHaveLength(1);
      expect(annotations[0]).toMatch(
        /^::warning title=Perf timing threshold missed \(diagnostic\)::/,
      );
      expect(annotations[0]).toMatch(/materialize 26 weeks p50 329.3 ms, limit ≤ 300 ms/);
      const md = g.summaryMarkdown('Scheduling performance smoke');
      expect(md).toMatch(/diagnostic, not enforced/);
      expect(md).toMatch(/\| \*\*MISS\*\* \| materialize 26 weeks \| p50 \| 329.3 \| ≤ 300 \|/);
    });

    it('escapes workflow-command data so a label cannot inject a command', () => {
      const g = new TimingGate('diagnostic');
      g.check('bad%label\n::error::x', 'p95', 10, 1);
      const [line] = g.annotations();
      expect(line).not.toMatch(/\n/);
      expect(line).toMatch(/bad%25label%0A::error::x/);
    });

    it('enforce mode says so in its banner', () => {
      expect(new TimingGate('enforce').banner()).toMatch(/enforce/);
    });
  });
});
