import {
  CSRF_HEADER,
  DOCUMENT_MAX_BYTES,
  type DocumentMediaType,
  type EligibilityState,
  type ExpiryState,
  type VerificationDecision,
  type VerificationMethod,
} from '@iok/contracts';
import type { z } from 'zod';
import { ApiError, NETWORK_ERROR_CODE } from '@/lib/api-client';

/**
 * Documents, qualifications and eligibility in the browser (Phase 2, Batch 2.11). Everything
 * here is presentation and convenience: the API (Batch 2.10) authorizes and validates every
 * request, and its answer is the only truth. Nothing here persists document bytes or
 * metadata: downloads live in memory only until the browser has taken them.
 */

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

// ---------------------------------------------------------------------------
// Files (decision P29: PDF, JPEG or PNG; at most 10 MB)
// ---------------------------------------------------------------------------

export const ACCEPTED_FILE_TYPES = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png';

export type FileCheck =
  | { readonly ok: true; readonly mediaType: DocumentMediaType }
  | { readonly ok: false; readonly message: string };

/** Signature of the first bytes (the server checks again, and checks the whole file). */
export function sniffMediaType(head: Uint8Array): DocumentMediaType | null {
  const b = head;
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
    return 'application/pdf';
  }
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * Immediate feedback on a chosen file: size, then content signature. A passing check means
 * only "worth sending": the API decides, and no check here makes a file safe.
 */
export async function checkFile(file: File): Promise<FileCheck> {
  if (file.size === 0) return { ok: false, message: 'This file is empty.' };
  if (file.size > DOCUMENT_MAX_BYTES) {
    return {
      ok: false,
      message: `This file is ${formatBytes(file.size)}. The limit is 10 MB.`,
    };
  }
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const mediaType = sniffMediaType(head);
  if (!mediaType) {
    return { ok: false, message: 'Only PDF, JPEG and PNG files can be uploaded.' };
  }
  return { ok: true, mediaType };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const MEDIA_TYPE_LABEL: Record<string, string> = {
  'application/pdf': 'PDF',
  'image/jpeg': 'JPEG image',
  'image/png': 'PNG image',
};

// ---------------------------------------------------------------------------
// Upload: one multipart request through the same-origin forwarder
// ---------------------------------------------------------------------------

export interface UploadProgress {
  /** Bytes the browser has handed to the network (not saved yet). */
  readonly sent: number;
  readonly total: number;
}

/**
 * POST `metadata` + `file` as multipart/form-data with the CSRF token and the Idempotency-Key.
 * XMLHttpRequest is used only because it reports real upload progress; `onProgress` describes
 * the TRANSFER to this site, never the API's storage of the file, which is confirmed only by
 * the response. Never retried here: the caller retries with the SAME key, so a repeat is
 * replayed by the API rather than stored twice.
 */
export function uploadDocument<S extends z.ZodType>(
  path: string,
  metadata: Record<string, unknown>,
  file: File,
  options: {
    readonly csrfToken: string;
    readonly idempotencyKey: string;
    readonly schema: S;
    readonly onProgress?: (progress: UploadProgress) => void;
  },
): Promise<{ status: number; data: z.output<S>; replayed: boolean }> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('metadata', JSON.stringify(metadata));
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/v1${path}`);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    xhr.setRequestHeader('accept', 'application/json');
    xhr.setRequestHeader(CSRF_HEADER, options.csrfToken);
    xhr.setRequestHeader('idempotency-key', options.idempotencyKey);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.({ sent: event.loaded, total: event.total });
    };
    xhr.onerror = () =>
      reject(
        new ApiError(
          0,
          NETWORK_ERROR_CODE,
          'The connection was interrupted. The upload may or may not have been saved.',
          [],
          null,
          null,
        ),
      );
    xhr.onload = () => {
      const response = new Response(xhr.responseText, {
        status: xhr.status,
        headers: {
          'content-type': xhr.getResponseHeader('content-type') ?? 'application/json',
          ...(xhr.getResponseHeader('retry-after')
            ? { 'retry-after': xhr.getResponseHeader('retry-after') ?? '' }
            : {}),
          ...(xhr.getResponseHeader('x-correlation-id')
            ? { 'x-correlation-id': xhr.getResponseHeader('x-correlation-id') ?? '' }
            : {}),
        },
      });
      if (xhr.status >= 200 && xhr.status < 300) {
        response
          .json()
          .then((body: unknown) =>
            resolve({
              status: xhr.status,
              data: options.schema.parse(body),
              replayed: xhr.getResponseHeader('idempotency-replayed') === 'true',
            }),
          )
          .catch(() => reject(unexpected()));
        return;
      }
      problemFrom(response).then(reject, () => reject(unexpected()));
    };
    xhr.send(form);
  });
}

function unexpected(): ApiError {
  return new ApiError(
    0,
    'INTERNAL_ERROR',
    'The response could not be read. Reload to see whether the upload was saved.',
    [],
    null,
    null,
  );
}

/** An ApiError from a problem+json response (same rules as `apiRequest`). */
async function problemFrom(res: Response): Promise<ApiError> {
  const retryAfter = Number(res.headers.get('retry-after')) || null;
  let body: {
    code?: string;
    detail?: string;
    title?: string;
    correlationId?: string;
    errors?: { path: string; message: string; code: string }[];
  } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    body = {};
  }
  return new ApiError(
    res.status,
    typeof body.code === 'string' ? body.code : 'INTERNAL_ERROR',
    typeof body.detail === 'string'
      ? body.detail
      : typeof body.title === 'string'
        ? body.title
        : 'Something went wrong. Please try again.',
    Array.isArray(body.errors) ? body.errors : [],
    typeof body.correlationId === 'string' ? body.correlationId : null,
    retryAfter,
  );
}

// ---------------------------------------------------------------------------
// Download: through the HRMS API only, in memory, never cached
// ---------------------------------------------------------------------------

/**
 * Fetch a version's content from the authenticated HRMS route and hand it to the browser as a
 * download. The bytes live in an in-memory object URL that is revoked immediately; nothing is
 * written to storage the app controls. Errors (expired session, refused, missing, storage
 * unavailable) arrive as ApiError with the API's own explanation.
 */
export async function downloadDocument(path: string, fallbackName: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError(
      0,
      NETWORK_ERROR_CODE,
      'Cannot reach the server. Check your connection and try again.',
      [],
      null,
      null,
    );
  }
  if (!res.ok) throw await problemFrom(res);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filenameFrom(res.headers.get('content-disposition')) ?? fallbackName;
    anchor.rel = 'noopener';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Released shortly after (some browsers cancel a download whose URL is revoked at once);
    // the bytes stay in memory only until then.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

/** The file name from `Content-Disposition` (RFC 5987 form first). */
export function filenameFrom(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header);
  return plain?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Storage availability (decision P43)
// ---------------------------------------------------------------------------

/** The API says document storage is not available (not configured, or not yet enabled). */
export function storageUnavailable(error: ApiError | null): boolean {
  return error?.status === 503;
}

// ---------------------------------------------------------------------------
// Labels and derived presentation (no new persisted state)
// ---------------------------------------------------------------------------

export const DECISION_LABEL: Record<VerificationDecision, { label: string; tone: Tone }> = {
  VERIFIED: { label: 'Verified', tone: 'success' },
  REJECTED: { label: 'Rejected', tone: 'danger' },
  REVOKED: { label: 'Revoked', tone: 'warning' },
};

export const PENDING = { label: 'Pending verification', tone: 'info' as Tone };

/** The verification badge of a version: its latest decision, or pending. */
export function verificationBadge(decision: VerificationDecision | null | undefined): {
  label: string;
  tone: Tone;
} {
  return decision ? DECISION_LABEL[decision] : PENDING;
}

export const EXPIRY_LABEL: Record<ExpiryState, { label: string; tone: Tone } | null> = {
  NONE: null,
  VALID: { label: 'Valid', tone: 'neutral' },
  EXPIRING_SOON: { label: 'Expiring soon', tone: 'warning' },
  EXPIRED: { label: 'Expired', tone: 'danger' },
};

export const METHOD_LABEL: Record<VerificationMethod, string> = {
  ORIGINAL_SIGHTED: 'Original document seen in person',
  COPY_REVIEWED: 'Copy reviewed',
  ISSUER_CONFIRMED: 'Confirmed with the issuer',
  DIGITAL_CHECK: 'Digital verification',
  OTHER: 'Other (explain in the note)',
};

export const DECISION_ACTION: Record<VerificationDecision, string> = {
  VERIFIED: 'Verify',
  REJECTED: 'Reject',
  REVOKED: 'Revoke verification',
};

/**
 * Decisions that can follow the latest one on the SAME version (the API enforces the same
 * order): nothing, rejected or revoked → verify or reject; verified → revoke only.
 */
export function nextDecisions(latest: VerificationDecision | null): VerificationDecision[] {
  if (latest === 'VERIFIED') return ['REVOKED'];
  return (['VERIFIED', 'REJECTED'] as const).filter((d) => d !== latest);
}

export const ELIGIBILITY_LABEL: Record<
  EligibilityState,
  { label: string; tone: Tone; explanation: string }
> = {
  MET: {
    label: 'Met',
    tone: 'success',
    explanation: 'A verified qualification of this type is current.',
  },
  EXPIRING_SOON: {
    label: 'Expiring soon',
    tone: 'warning',
    explanation: 'A verified qualification expires within 30 days.',
  },
  UNVERIFIED: {
    label: 'Unverified',
    tone: 'info',
    explanation: 'A qualification is recorded, but its current version is not verified.',
  },
  EXPIRED: {
    label: 'Expired',
    tone: 'danger',
    explanation: 'The qualification on record has expired.',
  },
  MISSING: {
    label: 'Missing',
    tone: 'danger',
    explanation: 'No qualification of this type is recorded.',
  },
};

export const SELF_VISIBILITY_LABEL: Record<string, string> = {
  HIDDEN: 'Hidden from the person',
  VISIBLE: 'Visible to the person',
};

/** The program-visibility explanation (Decision 14), shown beside the setting. */
export const PROGRAM_VISIBILITY_EXPLANATION =
  'Allowing program visibility lets authorized managers and supervisors in any program covering this person view their person-level documents in this category, including documents added before the person joined or transferred into that program.';
