/**
 * Timing gate for performance specs: separates absolute timing thresholds from functional
 * assertions.
 *
 * - `enforce` (the default, and the only mode valid for acceptance): every timing threshold is
 *   a hard assertion, exactly as before.
 * - `diagnostic` (set explicitly by CI on shared GitHub runners only): a threshold miss is
 *   recorded and reported, both as a log table and as GitHub warning annotations and a
 *   step-summary table. It does not fail the run, unless the measurement exceeds
 *   `GROSS_REGRESSION_FACTOR` times its limit, which still fails.
 *
 * Functional, integrity and plan-shape assertions never go through this gate; they always
 * fail the run. Thresholds are passed in unchanged by the caller. Policy:
 * docs/perf/PERF-TIMING-POLICY.md.
 *
 * Kept dependency-free (no vitest import) so the unit spec can exercise it directly.
 */

export type TimingMode = 'enforce' | 'diagnostic';

/** The environment variable that selects the mode. Unset means `enforce`. */
export const TIMING_MODE_VARIABLE = 'PERF_TIMING_MODE';

/**
 * In diagnostic mode, a measurement above this multiple of its limit still fails the run, so
 * a gross regression (or a pathological plan) is never hidden behind runner noise.
 */
export const GROSS_REGRESSION_FACTOR = 3;

export function timingModeFrom(env: Record<string, string | undefined>): TimingMode {
  const raw = env[TIMING_MODE_VARIABLE];
  if (raw === undefined || raw === '' || raw === 'enforce') return 'enforce';
  if (raw === 'diagnostic') return 'diagnostic';
  // Fail closed: a typo must not silently change how thresholds are treated.
  throw new Error(
    `${TIMING_MODE_VARIABLE} must be "enforce" or "diagnostic" (got ${JSON.stringify(raw)})`,
  );
}

export interface TimingCheck {
  label: string;
  metric: string;
  actualMs: number;
  limitMs: number;
  /** true: actual <= limit passes; false: actual < limit passes. */
  inclusive: boolean;
  withinLimit: boolean;
  /** Above GROSS_REGRESSION_FACTOR × limit: fails in every mode. */
  gross: boolean;
}

export type TimingVerdict =
  | { kind: 'pass' }
  /** Enforce mode: the caller asserts and fails as it always has. */
  | { kind: 'enforce-miss' }
  /** Diagnostic mode: recorded and reported, not failed. */
  | { kind: 'diagnostic-miss' }
  /** Diagnostic mode, beyond the gross-regression backstop: the caller must fail. */
  | { kind: 'gross-miss' };

export class TimingGate {
  readonly checks: TimingCheck[] = [];

  constructor(readonly mode: TimingMode) {}

  check(
    label: string,
    metric: string,
    actualMs: number,
    limitMs: number,
    inclusive = false,
  ): TimingVerdict {
    const withinLimit = inclusive ? actualMs <= limitMs : actualMs < limitMs;
    // A non-finite measurement (NaN from an unparsable value, or Infinity) is never treated
    // as runner noise: it counts as gross, so it fails in every mode.
    const gross = !Number.isFinite(actualMs) || actualMs > limitMs * GROSS_REGRESSION_FACTOR;
    this.checks.push({ label, metric, actualMs, limitMs, inclusive, withinLimit, gross });
    if (withinLimit) return { kind: 'pass' };
    if (this.mode === 'enforce') return { kind: 'enforce-miss' };
    return gross ? { kind: 'gross-miss' } : { kind: 'diagnostic-miss' };
  }

  misses(): TimingCheck[] {
    return this.checks.filter((c) => !c.withinLimit);
  }

  /** The banner printed at the start of a run, so a log can never be misread. */
  banner(): string {
    return this.mode === 'enforce'
      ? 'perf timing mode: enforce (absolute timing thresholds are hard assertions)'
      : `perf timing mode: DIAGNOSTIC — absolute timing thresholds are reported, not enforced ` +
          `(misses beyond ${GROSS_REGRESSION_FACTOR}× still fail). Not valid for acceptance.`;
  }

  /** Plain-text report of every timing check, misses first. */
  report(): string {
    const rows = [...this.misses(), ...this.checks.filter((c) => c.withinLimit)];
    const lines = rows.map(
      (c) =>
        `${c.withinLimit ? 'ok  ' : 'MISS'} ${c.label} ${c.metric} ${round(c.actualMs)} ms ` +
        `(limit ${c.inclusive ? '≤' : '<'} ${c.limitMs} ms)`,
    );
    return [
      `perf timing (${this.mode}): ${this.misses().length} of ${this.checks.length} thresholds missed`,
      ...lines,
    ].join('\n');
  }

  /** GitHub workflow-command warnings, one per miss (diagnostic mode only). */
  annotations(): string[] {
    if (this.mode !== 'diagnostic') return [];
    return this.misses().map(
      (c) =>
        `::warning title=Perf timing threshold missed (diagnostic)::` +
        escapeCommand(
          `${c.label} ${c.metric} ${round(c.actualMs)} ms, limit ${c.inclusive ? '≤' : '<'} ` +
            `${c.limitMs} ms. Not enforced on shared runners; acceptance needs the reference ` +
            `environment (docs/perf/PERF-TIMING-POLICY.md).`,
        ),
    );
  }

  /** A Markdown table for $GITHUB_STEP_SUMMARY. */
  summaryMarkdown(title: string): string {
    const header = [
      `### ${title}: timing ${this.mode === 'diagnostic' ? '(diagnostic, not enforced)' : '(enforced)'}`,
      '',
      `${this.misses().length} of ${this.checks.length} timing thresholds missed. Functional assertions are always enforced.`,
      '',
      '| Result | Measurement | Metric | Actual (ms) | Limit (ms) |',
      '| --- | --- | --- | ---: | ---: |',
    ];
    const rows = [...this.misses(), ...this.checks.filter((c) => c.withinLimit)].map(
      (c) =>
        `| ${c.withinLimit ? 'ok' : '**MISS**'} | ${c.label.replace(/\|/g, '\\|')} | ${c.metric} | ` +
        `${round(c.actualMs)} | ${c.inclusive ? '≤' : '<'} ${c.limitMs} |`,
    );
    return [...header, ...rows, ''].join('\n');
  }
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

/** Workflow-command data escaping (%, CR, LF). */
function escapeCommand(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
