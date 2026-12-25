import { randomUUID } from 'node:crypto';
import {
  ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS,
  type AttendanceApprovalListItem,
  attendanceApprovalListSchema,
  attendanceApprovalResultSchema,
  attendanceRecalculationPreviewSchema,
  attendanceRecalculationSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../support/access.js';
import {
  BREAK_MS,
  buildInitialWorld,
  captureTimed,
  dayTotals,
  EXISTING_THRESHOLDS as X,
  expectNoInvariantViolations,
  failedJobRuns,
  freshDerivationOracle,
  identifyTimed,
  type InitialWorld,
  INITIAL_WORKLOAD,
  perfReport,
  pct,
  PROPOSED_THRESHOLDS_OWNER_PENDING as P,
  SHIFT_MS,
  timed,
  timedRules,
  type WorkforcePerson,
} from '../support/initial-workforce.js';

/**
 * IP-2, historical recalculation (INITIAL-DEPLOYMENT-PLAN §5.1). A policy-version change over the
 * whole initial workforce and the maximum reach: 15 Persons × 62 days = 930 historical
 * Person-days, run as two committed recalculations within the existing limits (62 days back, 500
 * Person-days): one per Program, each Program bound to its own TIMED policy (Program A: 8 Persons,
 * 496 Person-days; Program B: 7 Persons, 434 Person-days plus the days the concurrent captures
 * create today). The change: breaks become PAID from day 2 (session rules unchanged, as required).
 *
 * Kiosk captures run concurrently on the 3 kiosks during each preview, commit and re-derivation,
 * by the Persons of the OTHER Program: a capture by a Person the recalculation covers, between its
 * preview and its commit, makes the commit stale by design (409 RECALCULATION_PREVIEW_STALE,
 * nothing written; covered by attendance-recalculations.int-spec.ts).
 *
 * Pass criteria:
 * - every recalculated Person-day equals a fresh derivation of the same evidence under the new
 *   policy (the consumer's own loadWindow/deriveWindow), and the independent arithmetic (days 2–62:
 *   net = 8 h, 30 min paid break; day 1: net = 7.5 h, 30 min unpaid);
 * - approvals change only through the existing invalidation rule: approved days whose derivation
 *   changed return to PENDING (INVALIDATED, DERIVATION_CHANGED); the unchanged day stays APPROVED;
 * - preview p95 ≤ 10 s, commit (to fully re-derived) p95 ≤ 30 s per recalculation (PROPOSED,
 *   Owner PENDING); concurrent captures meet the IP-1 thresholds (existing).
 */
describe('IP-2 initial workforce: historical recalculation (PostgreSQL)', () => {
  const report = perfReport('INITIAL-IP2');
  const { timing } = report;
  let w: InitialWorld;
  const identifyMs: number[] = [];
  const actionMs: number[] = [];
  const statuses: number[] = [];
  const previewMs: number[] = [];
  const commitMs: number[] = [];
  const committedThroughDerivedMs: number[] = [];
  const recalculationIds: string[] = [];
  const NEXT: Record<string, 'CLOCK_IN' | 'BREAK_START' | 'BREAK_END' | 'CLOCK_OUT'> = {
    CLOCK_IN: 'BREAK_START',
    BREAK_START: 'BREAK_END',
    BREAK_END: 'CLOCK_OUT',
    CLOCK_OUT: 'CLOCK_IN',
  };

  /** Kiosk load by `persons` on the 3 kiosks until `stop()`. */
  function kioskLoad(persons: readonly WorkforcePerson[]) {
    let running = true;
    const next = new Map<string, keyof typeof NEXT>(persons.map((p) => [p.id, 'CLOCK_IN']));
    const lanes = w.kiosks.map(async (k, i) => {
      const mine = persons.filter((_, j) => j % w.kiosks.length === i);
      let n = 0;
      while (running && mine.length > 0) {
        const p = mine[n++ % mine.length]!;
        const id = await identifyTimed(k, p);
        statuses.push(id.status);
        expect(id.status).toBe(200);
        identifyMs.push(id.ms);
        const action = next.get(p.id)!;
        w.clock.advance(1_000);
        const cap = await captureTimed(k, id.token!, action);
        statuses.push(cap.res.status);
        expect(cap.res.status, `${action} ${cap.res.text.slice(0, 200)}`).toBe(201);
        actionMs.push(cap.ms);
        next.set(p.id, NEXT[action]!);
      }
    });
    return {
      async stop() {
        running = false;
        await Promise.all(lanes);
      },
    };
  }

  async function approvals(actor: Actor, programId: string, from: string, to: string) {
    const items: AttendanceApprovalListItem[] = [];
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams({ from, to, programId, limit: '100' });
      if (cursor) q.set('cursor', cursor);
      const res = await w.call(await w.fresh(actor))(
        'get',
        `/attendance/approvals?${q.toString()}`,
      );
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      const page = attendanceApprovalListSchema.parse(res.body);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  beforeAll(async () => {
    report.banner();
    w = await buildInitialWorld({ label: 'b6p_ip2' });
    w.clock.moveTo(w.at(w.d(63), '09:00'));
  }, 3_600_000);

  afterAll(async () => {
    report.finish();
    await w?.close();
  });

  it('a policy change over 930 historical Person-days, two commits, captures concurrent: correct, approvals invalidated only by the rule', async () => {
    // An approval cycle first: each Program's supervisor approves days 1–7 of their Program.
    for (const [i, programId] of w.programs.entries()) {
      const sup = await w.fresh(w.supervisors[i]!);
      const pending = (await approvals(sup, programId, w.d(1), w.d(7))).filter(
        (x) => x.approvalStatus === 'PENDING' && x.derivationHash,
      );
      expect(pending).toHaveLength(INITIAL_WORKLOAD.personsPerProgram[i]! * 7);
      for (let s = 0; s < pending.length; s += 100) {
        const res = await w.call(sup)(
          'post',
          '/attendance/approvals',
          {
            items: pending.slice(s, s + 100).map((x) => ({
              personId: x.personId,
              date: x.date,
              assignmentId: x.assignmentId,
              derivationHash: x.derivationHash,
            })),
          },
          randomUUID(),
        );
        expect(res.status, res.text.slice(0, 300)).toBe(200);
        const results = attendanceApprovalResultSchema.parse(res.body).results;
        expect(results.every((r) => r.outcome === 'APPROVED')).toBe(true);
      }
    }

    const newRules = timedRules('PAID');
    for (const [i, policyId] of w.policies.entries()) {
      const others = w.people.filter((p) => p.program !== i);
      const mine = w.people.filter((p) => p.program === i);
      const load = kioskLoad(others);
      try {
        const owner = await w.owner();
        const policy = await w.call(owner)('get', `/attendance/policies/${policyId}`);
        expect(policy.status).toBe(200);
        const proposal = {
          policyId,
          version: (policy.body as { version: number }).version,
          mode: 'TIMED',
          rules: newRules,
          effectiveFrom: w.d(2),
          reason: 'Synthetic: breaks become paid',
        };
        const [pMs, pRes] = await timed(() =>
          w.call(owner)('post', '/attendance/recalculations/preview', proposal),
        );
        expect(pRes.status, pRes.text.slice(0, 400)).toBe(200);
        previewMs.push(pMs);
        const preview = attendanceRecalculationPreviewSchema.parse(pRes.body);
        // The candidates: every Person-day with a stored day on or after effectiveFrom − 2.
        const expected = await w.prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM attendance_days
          WHERE person_id = ANY(${mine.map((p) => p.id)}::uuid[]) AND local_date >= ${w.d(0)}::date`;
        expect(preview.counts.affectedPersonDays).toBe(expected[0]!.n);
        expect(preview.counts.affectedPersonDays).toBeGreaterThanOrEqual(
          mine.length * INITIAL_WORKLOAD.historyDays,
        );
        expect(preview.counts.affectedPersonDays).toBeLessThanOrEqual(
          ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS,
        );
        // Every day from day 2 changes (the revision and the break classification; today's days
        // created by earlier captures too); day 1, before the effective date, does not.
        expect(preview.counts.changedPersonDays).toBe(
          preview.counts.affectedPersonDays - mine.length,
        );
        expect(preview.counts.approvalsInvalidated).toEqual({
          approved: mine.length * 6,
          rejected: 0,
        });

        const started = performance.now();
        const [cMs, cRes] = await timed(() =>
          w.call(owner)(
            'post',
            '/attendance/recalculations',
            { ...proposal, previewToken: preview.previewToken, counts: preview.counts },
            randomUUID(),
          ),
        );
        expect(cRes.status, cRes.text.slice(0, 400)).toBe(201);
        commitMs.push(cMs);
        const committed = attendanceRecalculationSchema.parse(cRes.body);
        recalculationIds.push(committed.id);
        // The consumer re-derives (the load's captures are derived too).
        for (let guard = 0; ; guard++) {
          expect(guard).toBeLessThan(10_000);
          const r = await w.jobs.recompute.run();
          expect(r.failed).toBe(0);
          const rec = attendanceRecalculationSchema.parse(
            (await w.call(owner)('get', `/attendance/recalculations/${committed.id}`)).body,
          );
          if (rec.pendingPersonDays === 0) break;
        }
        committedThroughDerivedMs.push(performance.now() - started);
      } finally {
        await load.stop();
      }
    }
    // Derive whatever the load left.
    for (;;) {
      const r = await w.jobs.recompute.run();
      if ((r.details?.claimed ?? 0) === 0) break;
    }
    expect(statuses.filter((s) => s >= 500)).toEqual([]);

    // Oracle 1: every recalculated Person-day equals a fresh derivation under the new policy.
    const days = await w.prisma.$queryRaw<{ person_id: string; local_date: string }[]>`
      SELECT person_id::text, to_char(local_date, 'YYYY-MM-DD') AS local_date
      FROM attendance_recalculation_days
      WHERE recalculation_id = ANY(${recalculationIds}::uuid[])
      ORDER BY person_id, local_date`;
    const historical = days.filter((x) => x.local_date <= w.d(62));
    expect(historical).toHaveLength(INITIAL_WORKLOAD.persons * INITIAL_WORKLOAD.historyDays);
    const oracle = await freshDerivationOracle(
      w.prisma,
      days.map((x) => ({ personId: x.person_id, date: x.local_date })),
    );
    expect(oracle.mismatches).toEqual([]);
    report.results['oracle'] = { checked: oracle.checked, mismatches: oracle.mismatches.length };

    // Oracle 2: the independent arithmetic of the synthetic history.
    const totals = await dayTotals(
      w.prisma,
      w.people.map((p) => p.id),
      w.d(1),
      w.d(62),
    );
    expect(totals).toHaveLength(930);
    for (const r of totals) {
      const paid = r.local_date >= w.d(2);
      expect(r, `${r.person_id} ${r.local_date}`).toMatchObject({
        state: 'FULL',
        physical_ms: SHIFT_MS,
        net_unique_ms: paid ? SHIFT_MS : SHIFT_MS - BREAK_MS,
        break_paid_ms: paid ? BREAK_MS : 0,
        break_unpaid_ms: paid ? 0 : BREAK_MS,
      });
    }

    // Approvals: changed days back to PENDING by the invalidation rule; day 1 stays APPROVED.
    for (const [i, programId] of w.programs.entries()) {
      const items = await approvals(w.supervisors[i]!, programId, w.d(1), w.d(7));
      for (const x of items) {
        if (x.date === w.d(1)) {
          expect(x.approvalStatus).toBe('APPROVED');
          expect(x.settled).toBe(true);
        } else {
          expect(x.approvalStatus).toBe('PENDING');
          expect(x.approval?.lastAction).toBe('INVALIDATED');
          expect(x.approval?.lastCause).toBe('DERIVATION_CHANGED');
        }
      }
    }
    expect(await failedJobRuns(w.prisma)).toBe(0);
    await expectNoInvariantViolations(w.prisma);

    report.record('recalculation preview (per Program)', previewMs);
    report.record('recalculation commit request (per Program)', commitMs);
    report.record(
      'recalculation commit to fully re-derived (per Program)',
      committedThroughDerivedMs,
    );
    report.record('POST /kiosk/identify (concurrent with recalculation)', identifyMs);
    report.record('POST /kiosk/actions (concurrent with recalculation)', actionMs);
    timing(
      'recalculation preview [PROPOSED, Owner pending]',
      'p95',
      pct(previewMs, 0.95),
      P.recalculationPreviewP95Ms,
    );
    timing(
      'recalculation commit to re-derived [PROPOSED, Owner pending]',
      'p95',
      pct(committedThroughDerivedMs, 0.95),
      P.recalculationCommitP95Ms,
    );
    timing('identify (during recalculation)', 'p50', pct(identifyMs, 0.5), X.identifyP50Ms);
    timing('identify (during recalculation)', 'p95', pct(identifyMs, 0.95), X.identifyP95Ms);
    timing('capture action (during recalculation)', 'p50', pct(actionMs, 0.5), X.actionP50Ms);
    timing('capture action (during recalculation)', 'p95', pct(actionMs, 0.95), X.actionP95Ms);
  }, 3_600_000);
});
