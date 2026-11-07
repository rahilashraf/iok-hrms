import { createHash, generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { StorageError } from './document-store.js';
import {
  DRIVE_SCOPE,
  type DriveRuntime,
  type DriveSettings,
  GoogleDriveDocumentStore,
  TOKEN_URL,
} from './google-drive-store.js';

/**
 * The Google Drive adapter against a mocked Drive API v3 (no network, no credentials: the key
 * pair is generated for this run). Optional live tests against a synthetic test Shared Drive
 * are described in docs/GOOGLE-WORKSPACE-SETUP.md and are not part of the automated suite.
 */
const DRIVE = 'synthetic-shared-drive-0001';
const FOLDER = 'synthetic-folder-0001';
const KEY = 'doc-00000000-0000-4000-8000-000000000001';

interface Call {
  method: string;
  url: string;
  body?: string;
}

type Handler = (call: Call) => Response | Promise<Response>;

let privateKey: string;
beforeAll(() => {
  privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function driveFile(overrides: Record<string, unknown> = {}, bytes = Buffer.from('x')) {
  return {
    id: 'file-id-0000000001',
    name: KEY,
    size: String(bytes.length),
    sha256Checksum: createHash('sha256').update(bytes).digest('hex'),
    mimeType: 'application/pdf',
    parents: [FOLDER],
    driveId: DRIVE,
    trashed: false,
    appProperties: { iokHrms: '1', objectKey: KEY },
    ...overrides,
  };
}

function harness(handlers: Handler[], options: Partial<DriveRuntime> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let tokenRequests = 0;
  const runtime: DriveRuntime = {
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      const body =
        init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('latin1')
          : typeof init?.body === 'string'
            ? init.body
            : undefined;
      const call = { method: init?.method ?? 'GET', url, ...(body ? { body } : {}) };
      if (url === TOKEN_URL) {
        tokenRequests++;
        calls.push(call);
        return json(200, { access_token: `token-${tokenRequests}`, expires_in: 3600 });
      }
      calls.push(call);
      const handler = handlers.shift();
      if (!handler) throw new Error(`unexpected call ${call.method} ${url}`);
      return handler(call);
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 1,
    now: () => Date.UTC(2027, 0, 1),
    maxAttempts: 4,
    baseDelayMs: 100,
    ...options,
  };
  const settings: DriveSettings = {
    sharedDriveId: DRIVE,
    folderId: FOLDER,
    clientEmail: 'hrms-documents@synthetic-project.iam.gserviceaccount.com',
    privateKey,
  };
  return {
    store: new GoogleDriveDocumentStore(settings, runtime),
    calls,
    sleeps,
    tokenRequests: () => tokenRequests,
  };
}

const put = (bytes = Buffer.from('x')) => ({
  objectKey: KEY,
  bytes,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  mediaType: 'application/pdf',
});

describe('GoogleDriveDocumentStore (mocked Drive API v3)', () => {
  it('uploads one file into the Shared Drive folder with the HRMS marker, drive.file scope and no delegation', async () => {
    const h = harness([() => json(200, driveFile())]);
    const stored = await h.store.put(put());
    expect(stored).toMatchObject({ ref: 'file-id-0000000001', objectKey: KEY, sizeBytes: 1 });
    const token = h.calls.find((c) => c.url === TOKEN_URL);
    const assertion = new URLSearchParams(token?.body).get('assertion') ?? '';
    const claims = JSON.parse(
      Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(claims.scope).toBe(DRIVE_SCOPE);
    expect(claims).not.toHaveProperty('sub'); // no domain-wide delegation
    const upload = h.calls.find((c) => c.url.includes('/upload/drive/v3/files'));
    expect(upload?.url).toContain('supportsAllDrives=true');
    expect(upload?.body).toContain(`"parents":["${FOLDER}"]`);
    expect(upload?.body).toContain(`"objectKey":"${KEY}"`);
    expect(upload?.body).toContain('"iokHrms":"1"');
  });

  it('never repeats a create blindly: after a 503 it finds the file by key', async () => {
    const h = harness([() => json(503, {}), () => json(200, { files: [driveFile()] })]);
    const stored = await h.store.put(put());
    expect(stored.ref).toBe('file-id-0000000001');
    expect(h.calls.filter((c) => c.method === 'POST' && c.url.includes('/upload/'))).toHaveLength(
      1,
    );
    expect(h.sleeps).toEqual([100]);
  });

  it('retries a create after 429 when the file does not exist, with exponential backoff', async () => {
    const h = harness([
      () => json(429, {}),
      () => json(200, { files: [] }),
      () => json(500, {}),
      () => json(200, { files: [] }),
      () => json(200, driveFile()),
    ]);
    await h.store.put(put());
    expect(h.sleeps).toEqual([100, 200]);
  });

  it('gives up after the retry budget with a retryable UNAVAILABLE', async () => {
    const h = harness([
      () => json(500, {}),
      () => json(500, {}),
      () => json(500, {}),
      () => json(500, {}),
    ]);
    const error = await h.store.stat('file-id-0000000001', KEY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StorageError);
    expect(error).toMatchObject({ failure: 'UNAVAILABLE', retryable: true });
    expect(h.sleeps).toEqual([100, 200, 400]);
  });

  it('retries Drive rate-limit 403s, but not permission 403s', async () => {
    const rate = harness([
      () => json(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }),
      () => json(200, driveFile()),
    ]);
    await expect(rate.store.stat('file-id-0000000001', KEY)).resolves.toMatchObject({
      ref: 'file-id-0000000001',
    });
    const denied = harness([
      () => json(403, { error: { errors: [{ reason: 'insufficientFilePermissions' }] } }),
    ]);
    await expect(denied.store.stat('file-id-0000000001', KEY)).rejects.toMatchObject({
      failure: 'AUTH',
    });
    expect(denied.sleeps).toEqual([]);
  });

  it('refreshes the token once on 401, and reports revoked credentials as AUTH without retrying', async () => {
    const h = harness([() => json(401, {}), () => json(200, driveFile())]);
    await h.store.stat('file-id-0000000001', KEY);
    expect(h.tokenRequests()).toBe(2);
    const failing: DriveRuntime['fetch'] = () =>
      Promise.resolve(json(400, { error: 'invalid_grant' }));
    const r = new GoogleDriveDocumentStore(
      {
        sharedDriveId: DRIVE,
        folderId: FOLDER,
        clientEmail: 'x@y.iam.gserviceaccount.com',
        privateKey,
      },
      { fetch: failing, sleep: () => Promise.resolve(), random: () => 0, now: () => 0 },
    );
    const error = await r.stat('file-id-0000000001', KEY).catch((e: unknown) => e);
    expect(error).toMatchObject({ failure: 'AUTH' });
    expect(String((error as Error).message)).not.toContain('invalid_grant');
  });

  it('enforces the storage boundary: a file ID alone is never trusted', async () => {
    for (const overrides of [
      { driveId: 'another-shared-drive' },
      { parents: ['another-folder'] },
      { trashed: true },
      { appProperties: { objectKey: KEY } },
      { appProperties: { iokHrms: '1', objectKey: 'doc-00000000-0000-4000-8000-000000000002' } },
      { name: 'renamed.pdf' },
    ]) {
      const h = harness([() => json(200, driveFile(overrides))]);
      await expect(h.store.stat('file-id-0000000001', KEY)).rejects.toMatchObject({
        failure: 'BOUNDARY',
      });
    }
    const missing = harness([() => json(404, {})]);
    await expect(missing.store.get('file-id-0000000001', KEY)).rejects.toMatchObject({
      failure: 'NOT_FOUND',
    });
    const badRef = harness([]);
    await expect(badRef.store.get('../../etc', KEY)).rejects.toMatchObject({ failure: 'BOUNDARY' });
  });

  it('detects an upload whose stored size or digest differs', async () => {
    const h = harness([() => json(200, driveFile({ sha256Checksum: 'f'.repeat(64) }))]);
    await expect(h.store.put(put())).rejects.toMatchObject({ failure: 'INTEGRITY' });
  });

  it('downloads after the boundary check with supportsAllDrives', async () => {
    const bytes = Buffer.from('%PDF-1.4 synthetic %%EOF');
    const h = harness([
      () => json(200, driveFile({}, bytes)),
      () => new Response(new Uint8Array(bytes), { status: 200 }),
    ]);
    const got = await h.store.get('file-id-0000000001', KEY);
    expect(Buffer.compare(got, bytes)).toBe(0);
    expect(
      h.calls
        .filter((c) => c.url !== TOKEN_URL)
        .every((c) => c.url.includes('supportsAllDrives=true')),
    ).toBe(true);
  });

  it('aborts a download that grows past 10 MB after the metadata check', async () => {
    const h = harness([
      () => json(200, driveFile()),
      () => new Response(new Uint8Array(10 * 1024 * 1024 + 1), { status: 200 }),
    ]);
    await expect(h.store.get('file-id-0000000001', KEY)).rejects.toMatchObject({
      failure: 'INTEGRITY',
    });
  });

  it('lists only marked files inside the Shared Drive, across pages', async () => {
    const h = harness([
      () => json(200, { files: [driveFile()], nextPageToken: 'page-2' }),
      () => json(200, { files: [driveFile({ id: 'file-id-0000000002', driveId: 'elsewhere' })] }),
    ]);
    const all = [];
    for await (const o of h.store.list()) all.push(o);
    expect(all.map((o) => o.ref)).toEqual(['file-id-0000000001']);
    expect(h.calls[1]?.url).toContain('corpora=drive');
    expect(h.calls[2]?.url).toContain('pageToken=page-2');
  });

  it('never deletes, moves, updates or shares anything', async () => {
    const h = harness([
      () => json(200, driveFile()),
      () => json(200, { files: [driveFile()] }),
      () => json(200, driveFile()),
      () => new Response(new Uint8Array(Buffer.from('x')), { status: 200 }),
    ]);
    await h.store.put(put());
    await h.store.find(KEY);
    await h.store.get('file-id-0000000001', KEY);
    for (const call of h.calls) {
      expect(['GET', 'POST']).toContain(call.method);
      expect(call.url).not.toMatch(/\/permissions|addParents|removeParents|\/copy|\/trash/);
    }
  });
});
