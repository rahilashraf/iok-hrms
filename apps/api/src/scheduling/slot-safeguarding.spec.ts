import { describe, expect, it } from 'vitest';
import { AppException } from '../common/errors/app-exception.js';
import { mapSlotProtectionErrors } from './slot-safeguarding.js';

/** Review F2: commit-time refusals on the age-correction paths become safe client errors. */
describe('mapSlotProtectionErrors', () => {
  /** A driver error wrapped as Prisma reports it (the SQLSTATE in the cause chain). */
  const pg = (code: string, message: string) =>
    Object.assign(new Error('Transaction failed'), { cause: { code, message } });
  const outcome = async (error: Error) => {
    try {
      await mapSlotProtectionErrors(Promise.reject(error));
      return 'resolved';
    } catch (e) {
      return e instanceof AppException ? e.code : 'rethrown';
    }
  };

  it('maps the slot rule to SLOT_CLASSIFICATION_REQUIRED', async () => {
    expect(
      await outcome(pg('23514', 'slot_management: an age-protected Person may hold only …')),
    ).toBe('SLOT_CLASSIFICATION_REQUIRED');
  });

  it('maps deadlocks, serialization failures, timeouts and the isolation guard to CONFLICT', async () => {
    for (const e of [
      pg('40P01', 'deadlock detected'),
      pg('40001', 'could not serialize access'),
      pg('23514', 'slot_integrity: responsibility slots are written under READ COMMITTED only'),
      Object.assign(new Error('Transaction expired'), { code: 'P2028' }),
    ]) {
      expect(await outcome(e)).toBe('CONFLICT');
    }
  });

  it('rethrows anything else unchanged', async () => {
    expect(await outcome(pg('23505', 'duplicate key'))).toBe('rethrown');
    expect(await outcome(new Error('boom'))).toBe('rethrown');
  });
});
