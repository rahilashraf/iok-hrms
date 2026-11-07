import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDocumentStore } from './local-store.js';

const KEY = 'doc-00000000-0000-4000-8000-0000000000aa';

describe('LocalDocumentStore (development only)', () => {
  let dir: string;
  let store: LocalDocumentStore;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'iok-docs-'));
    store = new LocalDocumentStore(dir);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores under the opaque key, never overwrites, and lists only HRMS keys', async () => {
    const bytes = Buffer.from('%PDF-1.4 synthetic %%EOF');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const stored = await store.put({ objectKey: KEY, bytes, sha256, mediaType: 'application/pdf' });
    expect(stored).toEqual({ ref: KEY, objectKey: KEY, sizeBytes: bytes.length, sha256 });
    await expect(
      store.put({
        objectKey: KEY,
        bytes: Buffer.from('other'),
        sha256,
        mediaType: 'application/pdf',
      }),
    ).rejects.toMatchObject({ failure: 'CONFLICT' });
    expect(Buffer.compare(await store.get(KEY, KEY), bytes)).toBe(0);
    const listed = [];
    for await (const o of store.list()) listed.push(o.objectKey);
    expect(listed).toEqual([KEY]);
  });

  it('refuses paths and mismatched references', async () => {
    await expect(
      store.put({
        objectKey: '../escape',
        bytes: Buffer.from('x'),
        sha256: 'a'.repeat(64),
        mediaType: 'application/pdf',
      }),
    ).rejects.toMatchObject({ failure: 'BOUNDARY' });
    await expect(store.get('../../etc/passwd', KEY)).rejects.toMatchObject({ failure: 'BOUNDARY' });
    await expect(store.get(KEY.replace('aa', 'bb'), KEY.replace('aa', 'bb'))).rejects.toMatchObject(
      {
        failure: 'NOT_FOUND',
      },
    );
  });
});
