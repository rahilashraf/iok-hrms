import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/** Format version byte: v1 = AES-256-GCM, 96-bit IV, 128-bit tag. */
const FORMAT_V1 = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretBoxError';
  }
}

/** Short, non-secret identifier of a key (for rotation bookkeeping): 16 hex characters. */
export function keyIdOf(key: Buffer): string {
  return createHash('sha256')
    .update('iok-hrms/mfa-key-id/v1')
    .update(key)
    .digest('hex')
    .slice(0, 16);
}

export interface Sealed {
  readonly ciphertext: Uint8Array<ArrayBuffer>;
  readonly keyId: string;
}

/**
 * Authenticated encryption for MFA secrets (AES-256-GCM).
 *
 * - The first key encrypts; every key decrypts (rotation: add the new key first, keep old
 *   keys until every row has been re-encrypted, then remove them).
 * - Associated data binds a ciphertext to its owner and purpose, so a ciphertext copied to
 *   another row or user fails authentication instead of decrypting.
 * - Keys come only from configuration (environment), never from the database or code.
 */
export class SecretBox {
  private readonly keys: ReadonlyMap<string, Buffer>;
  private readonly currentId: string;

  constructor(keys: readonly Buffer[]) {
    const [current] = keys;
    if (!current || keys.some((k) => k.length !== 32)) {
      throw new SecretBoxError('MFA encryption requires 32-byte keys');
    }
    this.keys = new Map(keys.map((k) => [keyIdOf(k), k]));
    this.currentId = keyIdOf(current);
  }

  get currentKeyId(): string {
    return this.currentId;
  }

  seal(plaintext: Uint8Array, associatedData: string): Sealed {
    const key = this.keys.get(this.currentId);
    if (!key) throw new SecretBoxError('No current key');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(associatedData, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const out = Buffer.concat([Buffer.of(FORMAT_V1), iv, cipher.getAuthTag(), body]);
    return { ciphertext: new Uint8Array(out), keyId: this.currentId };
  }

  open(sealed: { ciphertext: Uint8Array; keyId: string }, associatedData: string): Buffer {
    const key = this.keys.get(sealed.keyId);
    if (!key) throw new SecretBoxError('Unknown MFA encryption key');
    const data = Buffer.from(sealed.ciphertext);
    if (data.length < 1 + IV_BYTES + TAG_BYTES + 1 || data[0] !== FORMAT_V1) {
      throw new SecretBoxError('Malformed ciphertext');
    }
    const iv = data.subarray(1, 1 + IV_BYTES);
    const tag = data.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
    const body = data.subarray(1 + IV_BYTES + TAG_BYTES);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(associatedData, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      // Never include key material, plaintext or library detail in the error.
      throw new SecretBoxError('Ciphertext failed authentication');
    }
  }

  /** Whether a ciphertext was sealed with a retired key (re-encrypt it on next use). */
  isStale(keyId: string): boolean {
    return keyId !== this.currentId;
  }
}
