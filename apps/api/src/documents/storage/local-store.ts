import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  assertObjectKey,
  type DocumentStore,
  OBJECT_KEY,
  type PutRequest,
  StorageError,
  type StoredObject,
} from './document-store.js';

/**
 * Local-disk store for non-production development only (refused in production, P43). Files are
 * named by the opaque object key inside one configured directory (no user-supplied paths), are
 * created exclusively (never overwritten) and are flushed before the database commit.
 */
export class LocalDocumentStore implements DocumentStore {
  readonly provider = 'local' as const;
  private readonly root: string;

  constructor(directory: string) {
    this.root = resolve(directory);
  }

  async put(request: PutRequest): Promise<StoredObject> {
    assertObjectKey(request.objectKey);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    let handle;
    try {
      handle = await open(this.path(request.objectKey), 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new StorageError('CONFLICT', 'The object already exists.');
      }
      throw new StorageError('UNAVAILABLE', 'The document store is unavailable.');
    }
    try {
      await handle.writeFile(request.bytes);
      await handle.sync();
    } catch {
      throw new StorageError('UNAVAILABLE', 'The document store is unavailable.');
    } finally {
      await handle.close();
    }
    return this.stat(request.objectKey, request.objectKey);
  }

  async get(ref: string, objectKey: string): Promise<Buffer> {
    this.assertRef(ref, objectKey);
    try {
      return await readFile(this.path(objectKey));
    } catch (error) {
      throw this.failure(error);
    }
  }

  async stat(ref: string, objectKey: string): Promise<StoredObject> {
    this.assertRef(ref, objectKey);
    try {
      const info = await stat(this.path(objectKey));
      const bytes = await readFile(this.path(objectKey));
      return {
        ref,
        objectKey,
        sizeBytes: info.size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    } catch (error) {
      throw this.failure(error);
    }
  }

  async find(objectKey: string): Promise<StoredObject | null> {
    assertObjectKey(objectKey);
    try {
      return await this.stat(objectKey, objectKey);
    } catch (error) {
      if (error instanceof StorageError && error.failure === 'NOT_FOUND') return null;
      throw error;
    }
  }

  async *list(): AsyncIterable<StoredObject> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (OBJECT_KEY.test(name)) yield await this.stat(name, name);
    }
  }

  private assertRef(ref: string, objectKey: string): void {
    assertObjectKey(objectKey);
    if (ref !== objectKey) {
      throw new StorageError('BOUNDARY', 'The stored object does not belong to this record.');
    }
  }

  private path(objectKey: string): string {
    return join(this.root, objectKey);
  }

  private failure(error: unknown): StorageError {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? new StorageError('NOT_FOUND', 'The stored object was not found.')
      : new StorageError('UNAVAILABLE', 'The document store is unavailable.');
  }
}
