import {
  CORRELATION_ID_HEADER,
  CSRF_HEADER,
  type ProblemDetails,
  problemDetailsSchema,
} from '@iok/contracts';
import type { z } from 'zod';

/**
 * Browser API client. Every call goes to same-origin `/api/v1/*` (forwarded to the private
 * API by this app), with the HttpOnly session cookie; state-changing calls carry the
 * session-bound CSRF token. Errors are classified by the API's stable `code`, never by
 * message text. Nothing here persists credentials, challenges or codes.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Stable error code from `application/problem+json` (e.g. MFA_CODE_INVALID). */
    readonly code: string,
    readonly detail: string,
    readonly fieldErrors: readonly { path: string; message: string; code: string }[],
    /** Quote this to support staff to find the request in the logs. */
    readonly correlationId: string | null,
    /** Seconds, from Retry-After on 429. */
    readonly retryAfter: number | null,
    /**
     * `409 POSSIBLE_DUPLICATE` extension members (Phase 2): only records the caller may see,
     * whether others exist, and (Persons only) the single-use confirmation token.
     */
    readonly duplicate: DuplicateProblem | null = null,
    /**
     * Batch 3.6: the parsed problem body with its extension members (scheduling problems,
     * warnings, undeliverable recipients, eligibility findings, overlaps). Null when the
     * response was not a problem document.
     */
    readonly problem: ProblemDetails | null = null,
  ) {
    super(detail);
    this.name = 'ApiError';
  }

  /** The session ended (expired, revoked or signed out elsewhere). */
  get sessionEnded(): boolean {
    return this.code === 'UNAUTHENTICATED';
  }

  /** The account requires a second factor this session has not proved. */
  get mfaRequired(): boolean {
    return this.code === 'MFA_REQUIRED';
  }
}

export interface DuplicateProblem {
  readonly subject: NonNullable<ProblemDetails['subject']>;
  readonly candidates: NonNullable<ProblemDetails['candidates']>;
  readonly hiddenCandidates: boolean;
  readonly duplicateConfirmationToken: string | null;
}

export const NETWORK_ERROR_CODE = 'NETWORK_ERROR';

export interface RequestOptions<S extends z.ZodType> {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
  readonly body?: unknown;
  /** Validate the success body with a shared contract schema. */
  readonly schema?: S;
  /** Required by the API for state-changing requests made with a session. */
  readonly csrfToken?: string | null;
  /** GETs are retried once on network failure or 503; mutations never are. */
  readonly retry?: boolean;
  readonly signal?: AbortSignal;
  /**
   * Optional `Idempotency-Key` (UUID) for create requests. Generate one per logical
   * operation and reuse it only to retry that same operation (see `useIdempotencyKey`).
   */
  readonly idempotencyKey?: string;
}

export interface ApiResponse<T> {
  readonly status: number;
  readonly data: T;
  /** The API returned the stored response of an earlier identical request (idempotency). */
  readonly replayed: boolean;
}

async function toError(res: Response): Promise<ApiError> {
  const correlationId = res.headers.get(CORRELATION_ID_HEADER);
  const retryAfter = Number(res.headers.get('retry-after')) || null;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: fall through to a generic error.
  }
  const parsed = problemDetailsSchema.safeParse(body);
  if (parsed.success) {
    return new ApiError(
      res.status,
      parsed.data.code,
      parsed.data.detail ?? parsed.data.title,
      (parsed.data.errors ?? []).map((e) => ({ path: e.path, message: e.message, code: e.code })),
      parsed.data.correlationId ?? correlationId,
      retryAfter,
      parsed.data.code === 'POSSIBLE_DUPLICATE' && parsed.data.subject
        ? {
            subject: parsed.data.subject,
            candidates: parsed.data.candidates ?? [],
            hiddenCandidates: parsed.data.hiddenCandidates ?? false,
            duplicateConfirmationToken: parsed.data.duplicateConfirmationToken ?? null,
          }
        : null,
      parsed.data,
    );
  }
  return new ApiError(
    res.status,
    'INTERNAL_ERROR',
    'Something went wrong. Please try again.',
    [],
    correlationId,
    retryAfter,
  );
}

export async function apiRequest<S extends z.ZodType = z.ZodUnknown>(
  path: string,
  options: RequestOptions<S> = {},
): Promise<ApiResponse<z.output<S>>> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && options.csrfToken) headers[CSRF_HEADER] = options.csrfToken;
  if (method !== 'GET' && options.idempotencyKey)
    headers['idempotency-key'] = options.idempotencyKey;
  const attempts = method === 'GET' && options.retry !== false ? 2 : 1;

  for (let attempt = 1; ; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(`/api/v1${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        credentials: 'same-origin',
        cache: 'no-store',
        signal: options.signal,
      });
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      if (attempt < attempts) continue;
      throw new ApiError(
        0,
        NETWORK_ERROR_CODE,
        'Cannot reach the server. Check your connection and try again.',
        [],
        null,
        null,
      );
    }
    if (res.status === 503 && attempt < attempts) continue;
    if (!res.ok) throw await toError(res);
    const data: unknown = res.status === 204 ? null : await res.json();
    return {
      status: res.status,
      data: (options.schema ? options.schema.parse(data) : data) as z.output<S>,
      replayed: res.headers.get('idempotency-replayed') === 'true',
    };
  }
}

/** Where to send the user when a request shows the session is no longer usable. */
export function authRedirectFor(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.sessionEnded) return '/login?reason=expired';
  if (error.mfaRequired) return '/login?reason=mfa';
  return null;
}
