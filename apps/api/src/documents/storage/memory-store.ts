import { createHash } from 'node:crypto';
import {
  assertObjectKey,
  type DocumentStore,
  type PutRequest,
  StorageError,
  type StoredObject,
} from './document-store.js';

/** Let other work run first, as a real store's I/O would. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Entry {
  readonly objectKey: string;
  bytes: Buffer;
}

/**
 * In-memory store for automated tests (never production: refused at startup, P43). Test hooks
 * simulate provider failures and out-of-band changes (files altered or deleted outside HRMS).
 */
export class MemoryDocumentStore implements DocumentStore {
  readonly provider = 'memory' as const;
  private readonly entries = new Map<string, Entry>();
  private readonly failures: { op: 'put' | 'get' | 'any'; error: StorageError }[] = [];
  /** Every call, for assertions (operation and object key only). */
  readonly calls: { op: string; objectKey: string }[] = [];

  async put(request: PutRequest): Promise<StoredObject> {
    await settle();
    assertObjectKey(request.objectKey);
    this.calls.push({ op: 'put', objectKey: request.objectKey });
    this.maybeFail('put');
    for (const entry of this.entries.values()) {
      if (entry.objectKey === request.objectKey) {
        throw new StorageError('CONFLICT', 'The object already exists.');
      }
    }
    const ref = `mem-${request.objectKey.slice(4)}`;
    this.entries.set(ref, { objectKey: request.objectKey, bytes: Buffer.from(request.bytes) });
    return this.describe(ref);
  }

  async get(ref: string, objectKey: string): Promise<Buffer> {
    await settle();
    this.calls.push({ op: 'get', objectKey });
    this.maybeFail('get');
    return Buffer.from(this.entry(ref, objectKey).bytes);
  }

  async stat(ref: string, objectKey: string): Promise<StoredObject> {
    await settle();
    this.calls.push({ op: 'stat', objectKey });
    this.maybeFail('get');
    this.entry(ref, objectKey);
    return this.describe(ref);
  }

  async find(objectKey: string): Promise<StoredObject | null> {
    await settle();
    for (const [ref, entry] of this.entries) {
      if (entry.objectKey === objectKey) return this.describe(ref);
    }
    return null;
  }

  async *list(): AsyncIterable<StoredObject> {
    await settle();
    for (const ref of [...this.entries.keys()]) yield this.describe(ref);
  }

  // ---- test hooks ---------------------------------------------------------------------

  /** Make the next matching operation fail with `error`. */
  failNext(op: 'put' | 'get' | 'any', error: StorageError): void {
    this.failures.push({ op, error });
  }

  /** Change an object's bytes as someone editing it outside HRMS would. */
  tamper(objectKey: string, bytes: Buffer): void {
    for (const entry of this.entries.values()) {
      if (entry.objectKey === objectKey) entry.bytes = Buffer.from(bytes);
    }
  }

  /** Remove an object as someone deleting it outside HRMS would. */
  remove(objectKey: string): void {
    for (const [ref, entry] of this.entries) {
      if (entry.objectKey === objectKey) this.entries.delete(ref);
    }
  }

  /** Add an object HRMS never recorded (e.g. after a database restore). */
  plant(objectKey: string, bytes: Buffer): void {
    this.entries.set(`mem-${objectKey.slice(4)}`, { objectKey, bytes: Buffer.from(bytes) });
  }

  get size(): number {
    return this.entries.size;
  }

  private maybeFail(op: 'put' | 'get'): void {
    const index = this.failures.findIndex((f) => f.op === op || f.op === 'any');
    if (index >= 0) {
      const [failure] = this.failures.splice(index, 1);
      if (failure) throw failure.error;
    }
  }

  private entry(ref: string, objectKey: string): Entry {
    const entry = this.entries.get(ref);
    if (!entry) throw new StorageError('NOT_FOUND', 'The stored object was not found.');
    if (entry.objectKey !== objectKey) {
      throw new StorageError('BOUNDARY', 'The stored object does not belong to this record.');
    }
    return entry;
  }

  private describe(ref: string): StoredObject {
    const entry = this.entries.get(ref);
    if (!entry) throw new StorageError('NOT_FOUND', 'The stored object was not found.');
    return {
      ref,
      objectKey: entry.objectKey,
      sizeBytes: entry.bytes.length,
      sha256: createHash('sha256').update(entry.bytes).digest('hex'),
    };
  }
}
