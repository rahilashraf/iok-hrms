import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { timetableClient } from './support/timetable.js';
import { addDays, torontoToday } from './support/work.js';

const SERIES = [
  ['salah:fajr', '05:30', '06:00'],
  ['salah:dhuhr', '13:15', '13:45'],
  ['salah:asr', '15:30', '16:00'],
  ['salah:maghrib', '17:00', '17:20'],
  ['salah:isha', '19:30', '20:00'],
  ['salah:taraweeh', '20:15', '22:00'],
] as const;

/**
 * Batch 3.1B performance smoke (SA80): a 93-day × 6-series timetable (558 slots and duties) in
 * one save, an identical resubmission (no writes), a reassignment of every Dhuhr (93
 * successions), and the 1,000-cell maximum. Smoke limits, not benchmarks; timings are printed
 * for docs/perf/phase-3-3.1b.md. Synthetic data only.
 */
describe('timetable performance (PostgreSQL)', () => {
  let app: INestApplication;
  let t: ReturnType<typeof timetableClient>;
  let owner: Actor;
  let program: string;
  let position: string;
  const today = torontoToday();
  const from = addDays(today, 1);
  const to = addDays(today, 93);
  const results: Record<string, number> = {};

  async function imam(): Promise<string> {
    const person = await t.imamPerson(owner);
    const e = await t.engagement(owner, person, { kind: 'EMPLOYMENT', startDate: '2026-01-01' });
    return (
      await t.assignment(owner, e.id, {
        positionId: position,
        programId: program,
        startDate: '2026-01-01',
      })
    ).id;
  }

  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const value = await fn();
    results[label] = Math.round(performance.now() - start);
    return value;
  };

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
      }),
    );
    t = timetableClient(app);
    owner = await actorWith(app, ['OWNER']);
    program = await t.program(owner, `Synthetic Masjid ${t.letters()}`);
    position = await t.position(owner, `Imam ${t.letters()}`);
  });

  afterAll(async () => {
    process.stdout.write(`timetable perf (ms): ${JSON.stringify(results)}\n`);
    expect(await t.violations()).toEqual([]);
    await app.close();
  });

  it('saves, resubmits and reassigns a 93-day × 6-series timetable', async () => {
    const holders = await Promise.all(SERIES.map(() => imam()));
    const relief = await imam();
    const cells = (dhuhrHolder?: string) =>
      Array.from({ length: 93 }, (_, n) => addDays(from, n)).flatMap((localDate) =>
        SERIES.map(([seriesKey, localStartTime, localEndTime], i) => ({
          localDate,
          seriesKey,
          localStartTime,
          localEndTime,
          holders: [
            { assignmentId: i === 1 && dhuhrHolder ? dhuhrHolder : (holders[i] as string) },
          ],
        })),
      );
    const first = await timed('save 558 cells', () =>
      t.save(owner, { programId: program, from, to, cells: cells() }),
    );
    expect(first.summary).toMatchObject({ slotsCreated: 558, holdersAdded: 558 });
    const again = await timed('resubmit 558 cells (no writes)', () =>
      t.save(owner, { programId: program, from, to, cells: cells() }),
    );
    expect(again.summary.unchanged).toBe(558);
    const moved = await timed('reassign 93 Dhuhr holders', () =>
      t.save(owner, { programId: program, from, to, cells: cells(relief) }),
    );
    expect(moved.summary).toMatchObject({ holdersReassigned: 93, unchanged: 465 });
    const grid = await timed('read 93-day grid', () =>
      t.read(owner, `programId=${program}&from=${from}&to=${to}`),
    );
    expect(grid.slots).toHaveLength(558);
    expect(results['save 558 cells']).toBeLessThan(15_000);
    expect(results['resubmit 558 cells (no writes)']).toBeLessThan(10_000);
    expect(results['read 93-day grid']).toBeLessThan(5_000);
  }, 120_000);

  it('accepts the 1,000-cell maximum in one save', async () => {
    const holder = await imam();
    const series = Array.from({ length: 11 }, (_, i) => `adhan:s${i}`);
    const cells = Array.from({ length: 91 }, (_, n) => addDays(from, n))
      .flatMap((localDate) =>
        series.map((seriesKey, i) => ({
          localDate,
          seriesKey,
          localStartTime: `${String(6 + i).padStart(2, '0')}:00`,
          localEndTime: `${String(6 + i).padStart(2, '0')}:10`,
          holders: [{ assignmentId: holder }],
        })),
      )
      .slice(0, 1000);
    expect(cells).toHaveLength(1000);
    const saved = await timed('save 1,000 cells', () =>
      t.save(owner, { programId: program, from, to, cells }),
    );
    expect(saved.summary.slotsCreated).toBe(1000);
    expect(results['save 1,000 cells']).toBeLessThan(20_000);
  }, 120_000);
  it('saves the worst case: 1,000 JOINT cells × 10 holders in one transaction (review M2)', async () => {
    const holders = await Promise.all(Array.from({ length: 10 }, () => imam()));
    const series = Array.from({ length: 11 }, (_, i) => `adhan:w${i}`);
    const cells = Array.from({ length: 91 }, (_, n) => addDays(from, n))
      .flatMap((localDate) =>
        series.map((seriesKey, i) => ({
          localDate,
          seriesKey,
          localStartTime: `${String(6 + i).padStart(2, '0')}:20`,
          localEndTime: `${String(6 + i).padStart(2, '0')}:40`,
          holderMode: 'JOINT',
          holders: holders.map((assignmentId) => ({ assignmentId })),
        })),
      )
      .slice(0, 1000);
    const saved = await timed('save 1,000 JOINT cells × 10 holders', () =>
      t.save(owner, { programId: program, from, to, cells }),
    );
    expect(saved.summary).toMatchObject({ slotsCreated: 1000, holdersAdded: 10_000 });
    expect(results['save 1,000 JOINT cells × 10 holders']).toBeLessThan(60_000);
  }, 180_000);
});
