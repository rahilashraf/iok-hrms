import { describe, expect, it } from 'vitest';
import { isDatabaseGuardRefusal } from './database-guard.js';

const refusal = (code: string, message: string) => ({
  name: 'PrismaClientKnownRequestError',
  code: 'P2039',
  meta: { driverAdapterError: { cause: { kind: 'postgres', code, message } } },
});

describe('isDatabaseGuardRefusal', () => {
  const guards = ['position has current or upcoming assignments'];

  it('recognizes the named guard trigger refusal', () => {
    expect(isDatabaseGuardRefusal(refusal('23514', guards[0]!), guards)).toBe(true);
  });

  it('ignores other check violations, other SQLSTATEs and unrelated errors', () => {
    expect(isDatabaseGuardRefusal(refusal('23514', 'some other check'), guards)).toBe(false);
    expect(isDatabaseGuardRefusal(refusal('23505', guards[0]!), guards)).toBe(false);
    expect(isDatabaseGuardRefusal(new Error(guards[0]), guards)).toBe(false);
    expect(isDatabaseGuardRefusal(null, guards)).toBe(false);
    expect(isDatabaseGuardRefusal({ meta: { driverAdapterError: null } }, guards)).toBe(false);
  });
});
