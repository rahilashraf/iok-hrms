import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { hash, parseOptions, verify } from '@node-rs/argon2';

/**
 * Argon2id parameters (OWASP Password Storage Cheat Sheet minimum, RFC 9106 Argon2id):
 *   memory 19 MiB, 2 iterations, parallelism 1, 32-byte output, 16-byte random salt.
 * Roughly 30-60 ms per hash on a small server.
 *
 * Changing these is safe: stored hashes keep their own parameters, verification still works,
 * and {@link PasswordHasher.needsRehash} upgrades each hash at the user's next sign-in.
 */
export const ARGON2_PARAMETERS = Object.freeze({
  // The library's `Algorithm` is an ambient const enum (unusable with isolatedModules); 2 is Argon2id.
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
});

/**
 * Passwords are NFKC-normalised before hashing and verification (NIST SP 800-63B §5.1.1.2),
 * so the same password typed on different keyboards or systems matches.
 */
export function normalizePassword(password: string): string {
  return password.normalize('NFKC');
}

@Injectable()
export class PasswordHasher {
  private dummyHash: Promise<string> | undefined;

  async hash(password: string): Promise<string> {
    return hash(normalizePassword(password), ARGON2_PARAMETERS);
  }

  /** Constant-time comparison inside Argon2; never throws (malformed hashes fail closed). */
  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, normalizePassword(password));
    } catch {
      return false;
    }
  }

  /**
   * Spend the same effort as a real verification when there is no hash to check (unknown
   * account, inactive account, locked account), so response time does not reveal which.
   */
  async verifyDummy(password: string): Promise<void> {
    this.dummyHash ??= hash(randomBytes(32).toString('base64url'), ARGON2_PARAMETERS);
    await this.verify(await this.dummyHash, password);
  }

  /** True when the stored hash was produced with different (older) parameters. */
  needsRehash(passwordHash: string): boolean {
    try {
      const current = parseOptions(passwordHash);
      return (
        Number(current.algorithm) !== ARGON2_PARAMETERS.algorithm ||
        current.memoryCost !== ARGON2_PARAMETERS.memoryCost ||
        current.timeCost !== ARGON2_PARAMETERS.timeCost ||
        current.parallelism !== ARGON2_PARAMETERS.parallelism ||
        current.outputLen !== ARGON2_PARAMETERS.outputLen
      );
    } catch {
      return true;
    }
  }
}
