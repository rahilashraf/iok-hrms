import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../auth/auth-context.js';
import type { AppConfig } from '../../config/app-config.js';
import { ManualClock } from '../clock.js';
import { AppException } from '../errors/app-exception.js';
import { PREVIEW_ROUTES, PreviewRateLimit } from './preview-rate-limit.js';

function limiter(clock: ManualClock, max = 2, windowMs = 60_000, concurrency = 1) {
  const config = { previewRateLimit: { max, windowMs, concurrency } } as unknown as AppConfig;
  return new PreviewRateLimit(clock, config);
}

const auth = (id: string) => ({ user: { id } }) as unknown as AuthContext;
const ok = () => Promise.resolve('done');

async function refusal(promise: Promise<unknown>): Promise<AppException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('PreviewRateLimit (P38C-L2)', () => {
  it('allows max requests per user and route in the window, then answers 429 RATE_LIMITED', async () => {
    const clock = new ManualClock();
    const limit = limiter(clock);
    let ran = 0;
    const work = () => {
      ran += 1;
      return ok();
    };
    await expect(limit.run(auth('a'), 'moveFutureDutiesPreview', work)).resolves.toBe('done');
    await expect(limit.run(auth('a'), 'moveFutureDutiesPreview', work)).resolves.toBe('done');
    clock.advance(15_000);
    const error = await refusal(limit.run(auth('a'), 'moveFutureDutiesPreview', work));
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.status).toBe(429);
    expect(error.headers).toEqual({ 'Retry-After': '45' });
    // The refused request never ran.
    expect(ran).toBe(2);
  });

  it('keys on the user and the route', async () => {
    const limit = limiter(new ManualClock(), 1);
    await limit.run(auth('a'), 'scheduleImpact', ok);
    await expect(limit.run(auth('b'), 'scheduleImpact', ok)).resolves.toBe('done');
    await expect(limit.run(auth('a'), 'attendanceRecalculationPreview', ok)).resolves.toBe('done');
    expect((await refusal(limit.run(auth('a'), 'scheduleImpact', ok))).code).toBe('RATE_LIMITED');
  });

  it('limits the publication preview (Owner decision 2026-12-25) on its own window', async () => {
    expect(PREVIEW_ROUTES).toEqual([
      'scheduleImpact',
      'moveFutureDutiesPreview',
      'attendanceRecalculationPreview',
      'publicationPreview',
    ]);
    const limit = limiter(new ManualClock(), 1);
    await limit.run(auth('a'), 'publicationPreview', ok);
    expect((await refusal(limit.run(auth('a'), 'publicationPreview', ok))).code).toBe(
      'RATE_LIMITED',
    );
    // Every other preview route of the same user, and the same route of another user, are free.
    for (const route of PREVIEW_ROUTES.filter((r) => r !== 'publicationPreview')) {
      await expect(limit.run(auth('a'), route, ok)).resolves.toBe('done');
    }
    await expect(limit.run(auth('b'), 'publicationPreview', ok)).resolves.toBe('done');
  });

  it('resets when the window elapses', async () => {
    const clock = new ManualClock();
    const limit = limiter(clock, 1, 10_000);
    await limit.run(auth('a'), 'scheduleImpact', ok);
    clock.advance(9_999);
    await expect(refusal(limit.run(auth('a'), 'scheduleImpact', ok))).resolves.toBeInstanceOf(
      AppException,
    );
    clock.advance(1);
    await expect(limit.run(auth('a'), 'scheduleImpact', ok)).resolves.toBe('done');
  });

  it('caps concurrent requests per user and route, and releases the slot on success and failure', async () => {
    const limit = limiter(new ManualClock(), 100);
    let release!: () => void;
    const held = limit.run(
      auth('a'),
      'moveFutureDutiesPreview',
      () => new Promise<string>((resolve) => (release = () => resolve('held'))),
    );
    expect(limit.running).toBe(1);
    const busy = await refusal(limit.run(auth('a'), 'moveFutureDutiesPreview', ok));
    expect(busy.code).toBe('RATE_LIMITED');
    expect(busy.headers).toEqual({ 'Retry-After': '1' });
    // Another user, and another route of the same user, are not held up.
    await expect(limit.run(auth('b'), 'moveFutureDutiesPreview', ok)).resolves.toBe('done');
    await expect(limit.run(auth('a'), 'scheduleImpact', ok)).resolves.toBe('done');
    release();
    await expect(held).resolves.toBe('held');
    expect(limit.running).toBe(0);
    await expect(
      limit.run(auth('a'), 'moveFutureDutiesPreview', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    expect(limit.running).toBe(0);
    await expect(limit.run(auth('a'), 'moveFutureDutiesPreview', ok)).resolves.toBe('done');
  });

  it('does not use the window for a request refused by the concurrency cap', async () => {
    const limit = limiter(new ManualClock(), 2);
    let release!: () => void;
    const held = limit.run(
      auth('a'),
      'moveFutureDutiesPreview',
      () => new Promise<string>((resolve) => (release = () => resolve('held'))),
    );
    // Three refusals while the first is running: none of them counts against the window of 2.
    for (let i = 0; i < 3; i += 1) {
      const busy = await refusal(limit.run(auth('a'), 'moveFutureDutiesPreview', ok));
      expect(busy.headers).toEqual({ 'Retry-After': '1' });
    }
    release();
    await expect(held).resolves.toBe('held');
    // The second admitted request of the window still runs; only the third is refused by the window.
    await expect(limit.run(auth('a'), 'moveFutureDutiesPreview', ok)).resolves.toBe('done');
    const windowFull = await refusal(limit.run(auth('a'), 'moveFutureDutiesPreview', ok));
    expect(windowFull.headers).toEqual({ 'Retry-After': '60' });
  });
});
