import { afterEach, describe, expect, it, vi } from 'vitest';

// Only `hash` is wrapped, so each test can make the dummy-hash creation fail once.
const failNext = { hash: false };
vi.mock('@node-rs/argon2', async (importOriginal) => {
  const real = await importOriginal<typeof import('@node-rs/argon2')>();
  return {
    ...real,
    hash: vi.fn((...args: Parameters<typeof real.hash>) => {
      if (failNext.hash) {
        failNext.hash = false;
        return Promise.reject(new Error('synthetic argon2 failure'));
      }
      return real.hash(...args);
    }),
  };
});

const { PasswordHasher } = await import('./password-hasher.js');
const argon2 = await import('@node-rs/argon2');

describe('PasswordHasher start-up dummy hash', () => {
  afterEach(() => {
    failNext.hash = false;
    vi.mocked(argon2.hash).mockClear();
  });

  it('creates the dummy hash exactly once, at start-up', async () => {
    const hasher = new PasswordHasher();
    await hasher.onModuleInit();
    expect(argon2.hash).toHaveBeenCalledTimes(1);
    await hasher.verifyDummy('synthetic-password');
    await hasher.verifyDummy('synthetic-password-2');
    await hasher.onModuleInit();
    expect(argon2.hash).toHaveBeenCalledTimes(1);
  });

  it('fails start-up when Argon2 cannot hash, and does not cache the failure', async () => {
    const hasher = new PasswordHasher();
    failNext.hash = true;
    await expect(hasher.onModuleInit()).rejects.toThrow('synthetic argon2 failure');
    // A later attempt creates a fresh dummy hash instead of reusing the rejected one.
    await expect(hasher.verifyDummy('synthetic-password')).resolves.toBeUndefined();
    expect(argon2.hash).toHaveBeenCalledTimes(2);
  });
});
