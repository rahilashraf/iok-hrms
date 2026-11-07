import { createSign, randomBytes } from 'node:crypto';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { DOCUMENT_MAX_BYTES } from '@iok/contracts';
import {
  assertObjectKey,
  type DocumentStore,
  type PutRequest,
  StorageError,
  type StoredObject,
} from './document-store.js';

/**
 * Google Drive adapter (Drive API v3) for the provider-independent document store
 * (Phase 2, Batch 2.10; approved identity and safeguards in DECISIONS.md, 2026-11-07).
 *
 * Identity: a dedicated service account (no domain-wide delegation: the JWT never names a
 * `sub`), a member of ONE Shared Drive as Contributor (`writer`). OAuth scope: `drive.file`
 * only, with no fallback to a broader scope. Whether `drive.file` suffices for every operation
 * below must be verified against a synthetic test Shared Drive (setup guide); this adapter
 * only ever touches files it created itself, which is what `drive.file` permits.
 *
 * Safeguards implemented here:
 * - one Drive file per document version, named by the opaque HRMS object key; the file's
 *   `appProperties` carry the HRMS marker, the key and the SHA-256;
 * - every request uses `supportsAllDrives=true`;
 * - every object read is checked against the boundary first: inside the configured Shared
 *   Drive (and folder), not trashed, carrying the HRMS marker and the expected key. A file ID
 *   alone is never trusted;
 * - size and SHA-256 are compared on upload (Drive's `sha256Checksum`) and HRMS compares the
 *   downloaded bytes against the database on every read;
 * - retries with exponential backoff and jitter on 429, 5xx and Drive rate-limit 403s; a
 *   create is never blindly repeated: the key is looked up first (no duplicate files);
 * - no delete, move, update, permission or sharing call exists in this adapter (no public
 *   links; a Contributor could not delete or move anyway);
 * - errors carry fixed messages only: never provider bodies, tokens, keys or file content.
 */
export interface DriveSettings {
  readonly sharedDriveId: string;
  readonly folderId: string | null;
  readonly clientEmail: string;
  readonly privateKey: string;
}

export interface DriveRuntime {
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly random: () => number;
  readonly now: () => number;
  /** Attempts per operation, including the first (default 5). */
  readonly maxAttempts?: number;
  /** First backoff delay in ms (default 500); doubled per attempt, capped at 8 s. */
  readonly baseDelayMs?: number;
  /** Per-request timeout in ms (default 30 s). */
  readonly timeoutMs?: number;
}

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FIELDS = 'id,name,size,sha256Checksum,mimeType,parents,driveId,trashed,appProperties';
const MARKER = 'iokHrms';
const MARKER_VALUE = '1';
const MAX_DELAY_MS = 8000;
const UPLOAD_DEADLINE_MS = 3 * 60_000;

interface DriveFile {
  id?: string;
  name?: string;
  size?: string;
  sha256Checksum?: string;
  parents?: string[];
  driveId?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
}

export const realDriveRuntime: DriveRuntime = {
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  random: Math.random,
  now: Date.now,
};

export class GoogleDriveDocumentStore implements DocumentStore {
  readonly provider = 'google_drive' as const;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly settings: DriveSettings,
    private readonly runtime: DriveRuntime = realDriveRuntime,
  ) {
    this.maxAttempts = runtime.maxAttempts ?? 5;
    this.baseDelayMs = runtime.baseDelayMs ?? 500;
    this.timeoutMs = runtime.timeoutMs ?? 30_000;
  }

  private get parent(): string {
    return this.settings.folderId ?? this.settings.sharedDriveId;
  }

  async put(request: PutRequest): Promise<StoredObject> {
    assertObjectKey(request.objectKey);
    const boundary = `iok-${randomBytes(16).toString('hex')}`;
    const metadata = JSON.stringify({
      name: request.objectKey,
      parents: [this.parent],
      mimeType: request.mediaType,
      appProperties: {
        [MARKER]: MARKER_VALUE,
        objectKey: request.objectKey,
        sha256: request.sha256,
      },
    });
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: ${request.mediaType}\r\n\r\n`,
      ),
      request.bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const url =
      `${DRIVE_UPLOAD}?uploadType=multipart&supportsAllDrives=true` +
      `&fields=${encodeURIComponent(FIELDS)}`;

    // Never repeat a create blindly: after a failure that may have created the file anyway
    // (timeout, 5xx), look the key up before trying again.
    let created: DriveFile | null = null;
    // An overall deadline keeps an upload well inside the reconciliation threshold (15 min).
    const deadline = this.runtime.now() + UPLOAD_DEADLINE_MS;
    for (let attempt = 1; created === null; attempt++) {
      try {
        created = await this.json<DriveFile>('POST', url, {
          body,
          contentType: `multipart/related; boundary=${boundary}`,
          retry: false,
        });
      } catch (error) {
        if (
          !(error instanceof StorageError) ||
          !error.retryable ||
          attempt >= this.maxAttempts ||
          this.runtime.now() > deadline
        ) {
          throw error;
        }
        await this.backoff(attempt);
        const existing = await this.findFile(request.objectKey);
        if (existing) created = existing;
      }
    }
    const stored = this.checked(created, request.objectKey);
    if (stored.sizeBytes !== request.bytes.length) {
      throw new StorageError('INTEGRITY', 'The stored object does not match the upload.');
    }
    if (stored.sha256 !== null && stored.sha256 !== request.sha256) {
      throw new StorageError('INTEGRITY', 'The stored object does not match the upload.');
    }
    return stored;
  }

  async get(ref: string, objectKey: string): Promise<Buffer> {
    const meta = await this.stat(ref, objectKey);
    if (meta.sizeBytes > DOCUMENT_MAX_BYTES) {
      throw new StorageError('INTEGRITY', 'The stored object is larger than any upload.');
    }
    const bytes = await this.request(
      'GET',
      `${DRIVE_API}/files/${encodeURIComponent(ref)}?alt=media&supportsAllDrives=true`,
      { retry: true },
    );
    // Read with a running byte count: the file may have been edited since `stat` (security
    // review L6), so the size is never trusted until the bytes are counted.
    return readBounded(bytes, DOCUMENT_MAX_BYTES);
  }

  async stat(ref: string, objectKey: string): Promise<StoredObject> {
    assertObjectKey(objectKey);
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(ref)) {
      throw new StorageError('BOUNDARY', 'Invalid stored object reference.');
    }
    const file = await this.json<DriveFile>(
      'GET',
      `${DRIVE_API}/files/${encodeURIComponent(ref)}?supportsAllDrives=true&fields=${encodeURIComponent(FIELDS)}`,
      { retry: true },
    );
    if (file.id !== ref) throw new StorageError('BOUNDARY', 'Unexpected stored object.');
    return this.checked(file, objectKey);
  }

  async find(objectKey: string): Promise<StoredObject | null> {
    assertObjectKey(objectKey);
    const file = await this.findFile(objectKey);
    return file ? this.checked(file, objectKey) : null;
  }

  async *list(): AsyncIterable<StoredObject> {
    let pageToken: string | undefined;
    do {
      const query = `appProperties has { key='${MARKER}' and value='${MARKER_VALUE}' } and trashed = false`;
      const page = await this.json<{ files?: DriveFile[]; nextPageToken?: string }>(
        'GET',
        this.listUrl(query, 100, pageToken),
        { retry: true },
      );
      for (const file of page.files ?? []) {
        const key = file.appProperties?.objectKey;
        if (!key) continue;
        try {
          yield this.checked(file, key);
        } catch {
          // Outside the boundary or malformed: never reported as an HRMS object.
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  // ---------------------------------------------------------------------------------------

  private async findFile(objectKey: string): Promise<DriveFile | null> {
    // The key is validated against OBJECT_KEY, so it cannot break out of the quoted value.
    const query = `appProperties has { key='objectKey' and value='${objectKey}' } and trashed = false`;
    const page = await this.json<{ files?: DriveFile[] }>('GET', this.listUrl(query, 2), {
      retry: true,
    });
    const files = page.files ?? [];
    if (files.length > 1) {
      throw new StorageError('INTEGRITY', 'More than one stored object has this key.');
    }
    return files[0] ?? null;
  }

  private listUrl(query: string, pageSize: number, pageToken?: string): string {
    const params = new URLSearchParams({
      q: query,
      corpora: 'drive',
      driveId: this.settings.sharedDriveId,
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      pageSize: String(pageSize),
      fields: `nextPageToken,files(${FIELDS})`,
    });
    if (pageToken) params.set('pageToken', pageToken);
    return `${DRIVE_API}/files?${params.toString()}`;
  }

  /** The boundary check: a Drive file is an HRMS object only if every condition holds. */
  private checked(file: DriveFile, objectKey: string): StoredObject {
    if (
      !file.id ||
      file.trashed === true ||
      file.driveId !== this.settings.sharedDriveId ||
      !(file.parents ?? []).includes(this.parent) ||
      file.appProperties?.[MARKER] !== MARKER_VALUE ||
      file.appProperties?.objectKey !== objectKey ||
      file.name !== objectKey
    ) {
      throw new StorageError('BOUNDARY', 'The stored object is outside the HRMS document store.');
    }
    const size = Number(file.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new StorageError('INTEGRITY', 'The stored object has no valid size.');
    }
    const sha256 = file.sha256Checksum?.toLowerCase() ?? null;
    if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new StorageError('INTEGRITY', 'The stored object has no valid digest.');
    }
    return { ref: file.id, objectKey, sizeBytes: size, sha256 };
  }

  private async json<T>(
    method: 'GET' | 'POST',
    url: string,
    options: { body?: Buffer; contentType?: string; retry: boolean },
  ): Promise<T> {
    const response = await this.request(method, url, options);
    try {
      return (await response.json()) as T;
    } catch {
      throw new StorageError(
        'UNAVAILABLE',
        'The document store returned an invalid response.',
        true,
      );
    }
  }

  /**
   * One authorized request with the retry policy. A 401 refreshes the token once; 429, 5xx,
   * rate-limit 403s and network failures back off exponentially (with `retry`).
   */
  private async request(
    method: 'GET' | 'POST',
    url: string,
    options: { body?: Buffer; contentType?: string; retry: boolean },
  ): Promise<Response> {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let failure: StorageError;
      try {
        const token = await this.accessToken();
        const response = await this.runtime.fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(options.contentType ? { 'content-type': options.contentType } : {}),
          },
          ...(options.body ? { body: new Uint8Array(options.body) } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'error',
        });
        if (response.ok) return response;
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          this.token = null;
          attempt--;
          continue;
        }
        failure = await classify(response);
      } catch (error) {
        failure =
          error instanceof StorageError
            ? error
            : new StorageError('UNAVAILABLE', 'The document store is unreachable.', true);
      }
      if (!failure.retryable || !options.retry || attempt >= this.maxAttempts) throw failure;
      await this.backoff(attempt);
    }
  }

  private async backoff(attempt: number): Promise<void> {
    const ceiling = Math.min(this.baseDelayMs * 2 ** (attempt - 1), MAX_DELAY_MS);
    await this.runtime.sleep(Math.round(ceiling * (0.5 + this.runtime.random() / 2)));
  }

  /** A service-account access token (JWT bearer grant, RS256), cached until near expiry. */
  private async accessToken(): Promise<string> {
    const now = this.runtime.now();
    if (this.token && this.token.expiresAt - 60_000 > now) return this.token.value;
    const iat = Math.floor(now / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: this.settings.clientEmail,
      scope: DRIVE_SCOPE,
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    })}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256')
        .update(unsigned)
        .sign(this.settings.privateKey, 'base64url');
    } catch {
      throw new StorageError('AUTH', 'The document store credentials are invalid.');
    }
    for (let attempt = 1; ; attempt++) {
      let failure: StorageError;
      try {
        const response = await this.runtime.fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${unsigned}.${signature}`,
          }).toString(),
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'error',
        });
        if (response.ok) {
          const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
          if (typeof body.access_token !== 'string' || body.access_token === '') {
            throw new StorageError('AUTH', 'The document store refused the credentials.');
          }
          const ttl = typeof body.expires_in === 'number' ? body.expires_in : 3600;
          this.token = { value: body.access_token, expiresAt: now + ttl * 1000 };
          return body.access_token;
        }
        // 400 invalid_grant / 401: revoked, disabled or wrong credentials. Never retried.
        failure =
          response.status === 429 || response.status >= 500
            ? new StorageError('UNAVAILABLE', 'The document store is unavailable.', true)
            : new StorageError('AUTH', 'The document store refused the credentials.');
      } catch (error) {
        failure =
          error instanceof StorageError
            ? error
            : new StorageError('UNAVAILABLE', 'The document store is unreachable.', true);
      }
      if (!failure.retryable || attempt >= this.maxAttempts) throw failure;
      await this.backoff(attempt);
    }
  }
}

/** The response body, aborting as soon as it exceeds `limit` bytes. */
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const body = response.body as unknown as NodeReadableStream<Uint8Array> | null;
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of body) {
    total += value.byteLength;
    // Leaving the loop cancels the stream; nothing more is read.
    if (total > limit) break;
    chunks.push(Buffer.from(value));
  }
  if (total > limit) {
    throw new StorageError('INTEGRITY', 'The stored object is larger than any upload.');
  }
  return Buffer.concat(chunks, total);
}

/** Map an unsuccessful Drive response to a failure (reading only the error reason). */
async function classify(response: Response): Promise<StorageError> {
  const status = response.status;
  if (status === 429 || status >= 500) {
    return new StorageError('UNAVAILABLE', 'The document store is unavailable.', true);
  }
  if (status === 404) return new StorageError('NOT_FOUND', 'The stored object was not found.');
  if (status === 403) {
    let reason: unknown;
    try {
      const body = (await response.json()) as { error?: { errors?: { reason?: unknown }[] } };
      reason = body.error?.errors?.[0]?.reason;
    } catch {
      reason = undefined;
    }
    if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
      return new StorageError('UNAVAILABLE', 'The document store is throttling requests.', true);
    }
    return new StorageError('AUTH', 'The document store refused access.');
  }
  if (status === 401)
    return new StorageError('AUTH', 'The document store refused the credentials.');
  return new StorageError('UNAVAILABLE', 'The document store rejected the request.');
}
