import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  blockerKind,
  classifyWait,
  KIOSK_CAUSED_WAIT_LIMIT_MS,
  type LockWaitSample,
  optionCClass,
  optionCGates,
  KIOSK_PATH_TIMEOUTS_MS,
  KIOSK_TX_TIMEOUT_MS,
  SCHEDULER_PATH_TIMEOUTS_MS,
  SCHEDULER_PATH_WAIT_BOUND_MS,
  waitSeries,
} from './initial-workforce-lock-waits.js';

/** A synthetic sampled wait, classified by its waiter as the IP-4 sampler does. */
function wait(
  over: Partial<Omit<LockWaitSample, 'path'>>,
  advisoryClass: number | null = null,
): LockWaitSample {
  const base: Omit<LockWaitSample, 'path'> = {
    at: 1_000,
    ms: 1,
    pid: 100,
    waitstart: '2027-07-03 07:13:16.000+00',
    locktype: 'transactionid',
    mode: 'ShareLock',
    object: 'a transaction id (a row being written by the blocker)',
    waiterHolds: [],
    waiterQuery: 'SELECT 1',
    blockerQueries: [],
    blockerHolds: [],
    ...over,
  };
  return { ...base, path: classifyWait(base, advisoryClass) };
}

/**
 * The only sampled wait of the local 30-minute diagnostic IP-4 run of 2026-12-25 (non-reference),
 * as the run printed it: a consumer (holds the policy fence 7430) waiting at its Person lock
 * behind a kiosk capture (holds 7411, writing its recompute request).
 */
const RECORDED_CONSUMER_BEHIND_CAPTURE = wait({
  ms: 28.1,
  waiterHolds: [7430],
  waiterQuery: 'SELECT id FROM persons WHERE id = $1::uuid FOR NO KEY UPDATE',
  blockerHolds: [7411],
  blockerQueries: [
    ' INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref, created_at) VALUES ($1::uuid,',
  ],
});

describe('IP-4 lock waits, option C (Owner decision 2026-12-25)', () => {
  it('the recorded 28.1 ms consumer-behind-capture wait is kiosk-caused: gated at 15 ms, and over it', () => {
    const x = RECORDED_CONSUMER_BEHIND_CAPTURE;
    expect(x.path).toBe('scheduler-recalculation-other');
    expect(blockerKind(x)).toBe('kiosk');
    expect(optionCClass(x)).toBe('kiosk-caused');
    const gates = optionCGates([x]);
    expect(gates.kioskCaused).toMatchObject({ count: 1, maxMs: 28.1, limitMs: 15 });
    expect(gates.kioskCaused.maxMs).toBeGreaterThan(KIOSK_CAUSED_WAIT_LIMIT_MS);
    expect(gates.schedulerPath.count).toBe(0);
    expect(gates.captureBehindScheduler.count).toBe(0);
  });

  it('a kiosk-caused wait is gated at 15 ms whichever series the waiter is in', () => {
    // Capture waiting behind another capture of the same Person (both hold 7411).
    const captureBehindCapture = wait({
      waiterHolds: [7411],
      waiterQuery: 'SELECT id FROM persons WHERE id = $1::uuid FOR NO KEY UPDATE',
      blockerHolds: [7411],
      blockerQueries: ['INSERT INTO attendance_events ...'],
    });
    expect(captureBehindCapture.path).toBe('capture');
    expect(optionCClass(captureBehindCapture)).toBe('kiosk-caused');
    // Approval waiting behind an identification (the blocker runs on a kiosk table).
    const approvalBehindIdentify = wait({
      waiterHolds: [7101],
      waiterQuery: 'SELECT id FROM persons WHERE id = ANY($1) FOR NO KEY UPDATE',
      blockerQueries: ['SELECT id FROM kiosk_devices WHERE id = $1 FOR SHARE'],
    });
    expect(approvalBehindIdentify.path).toBe('scheduler-recalculation-other');
    expect(optionCClass(approvalBehindIdentify)).toBe('kiosk-caused');
  });

  it('a wait whose blocker the sampler could not see is gated at 15 ms (conservative)', () => {
    const x = wait({ ms: 20, waiterHolds: [7430] });
    expect(blockerKind(x)).toBe('unknown');
    expect(optionCClass(x)).toBe('kiosk-caused');
  });

  it('scheduler, recalculation and approval waits behind non-kiosk work get the timeout-derived bound', () => {
    // A consumer tick waiting for the recalculation commit's exclusive policy fence.
    const fence = wait(
      {
        ms: 1_200,
        locktype: 'advisory',
        mode: 'ShareLock',
        object: 'class 7430 (policy-change fence) key 1',
        waiterQuery: 'SELECT pg_advisory_xact_lock_shared($1, $2)',
        blockerHolds: [7430, 7101],
        blockerQueries: ['INSERT INTO attendance_recompute_requests ... ON CONFLICT'],
      },
      7430,
    );
    expect(fence.path).toBe('scheduler-recalculation-other');
    expect(optionCClass(fence)).toBe('scheduler-path');
    const gates = optionCGates([fence, RECORDED_CONSUMER_BEHIND_CAPTURE]);
    expect(gates.schedulerPath).toMatchObject({ count: 1, maxMs: 1_200, boundMs: 5_000 });
    expect(gates.kioskCaused).toMatchObject({ count: 1, maxMs: 28.1 });
  });

  it('a capture waiting behind an approval batch or the consumer is gated below the kiosk transaction timeout', () => {
    const x = wait({
      ms: 180,
      waiterHolds: [7411],
      waiterQuery: 'SELECT id FROM persons WHERE id = $1::uuid FOR NO KEY UPDATE',
      blockerHolds: [7101],
      blockerQueries: ['INSERT INTO attendance_approvals ...'],
    });
    expect(x.path).toBe('capture');
    expect(optionCClass(x)).toBe('capture-behind-scheduler');
    const gates = optionCGates([x]);
    expect(gates.captureBehindScheduler).toMatchObject({ count: 1, maxMs: 180, boundMs: 15_000 });
    expect(gates.kioskCaused.count).toBe(0);
    expect(gates.schedulerPath.count).toBe(0);
  });

  it('one wait seen by several samples counts once, at its longest observed duration', () => {
    const a = { ...RECORDED_CONSUMER_BEHIND_CAPTURE, ms: 10 };
    const b = { ...RECORDED_CONSUMER_BEHIND_CAPTURE, ms: 28.1 };
    expect(optionCGates([a, b]).kioskCaused).toMatchObject({ count: 1, maxMs: 28.1 });
    const s = waitSeries([a, b]);
    expect(s).toMatchObject({ sampledObservations: 2, count: 1, maxMs: 28.1, over15Ms: 1 });
    expect(s.byBlocker.kioskCaptureOrIdentify).toEqual({ count: 1, maxMs: 28.1 });
  });

  it('the bound is the shortest configured timeout of those paths (5 000 ms), checked against the source', () => {
    expect(SCHEDULER_PATH_WAIT_BOUND_MS).toBe(5_000);
    for (const t of SCHEDULER_PATH_TIMEOUTS_MS) {
      expect(t.ms).toBeGreaterThanOrEqual(SCHEDULER_PATH_WAIT_BOUND_MS);
      const source = readFileSync(fileURLToPath(new URL(`../${t.file}`, import.meta.url)), 'utf8');
      expect(source, `${t.path}: ${t.file} no longer contains ${t.source}`).toContain(t.source);
    }
    // No pool-level statement_timeout or lock_timeout on the API's Prisma connections.
    const prisma = readFileSync(
      fileURLToPath(new URL('../src/prisma/prisma.service.ts', import.meta.url)),
      'utf8',
    );
    expect(prisma).not.toMatch(/statement_timeout|lock_timeout/);
  });

  it('the capture-behind-scheduler bound is the kiosk transaction timeout (15 000 ms), checked against the source', () => {
    expect(KIOSK_TX_TIMEOUT_MS).toBe(15_000);
    for (const t of KIOSK_PATH_TIMEOUTS_MS) {
      const source = readFileSync(fileURLToPath(new URL(`../${t.file}`, import.meta.url)), 'utf8');
      expect(source, `${t.path}: ${t.file} no longer contains ${t.source}`).toContain(t.source);
    }
  });
});
