import {
  KIOSK_ROUTES,
  type KioskAttendanceState,
  type KioskCaptureRequest,
  type KioskCaptureResponse,
  type KioskEnrollResponse,
  type KioskHeartbeatResponse,
  type KioskIdentifyResponse,
  kioskAttendanceStateSchema,
  kioskCaptureResponseSchema,
  kioskEnrollResponseSchema,
  kioskHeartbeatResponseSchema,
  kioskIdentifyResponseSchema,
  kioskNonceResponseSchema,
} from '@iok/contracts';
import type { z } from 'zod';
import { type DeviceCredential, jsonBytes, kioskPath, signedHeaders } from './signing';

/**
 * The kiosk's API client (Batch 4.7A). Every device route goes through the web app's same-origin
 * forwarder, signed per request with a fresh single-use nonce. Outcomes are classified so the
 * screens can follow FRONTEND-AND-UX §4.3 and P4-D8 (no offline queue) exactly:
 *
 * - `ok`: a 2xx the server confirmed (only then may a success be shown);
 * - `refused`: a definite answer from the API (4xx problem): nothing was recorded;
 * - `unreachable`: the request was never sent (e.g. no nonce could be obtained): nothing recorded;
 * - `no-answer`: the request may have reached the API but no definite answer came back (network
 *   error, timeout, 5xx or an unreadable body). For a capture this means "Not confirmed": the
 *   retry reuses the same idempotency key and body, so a committed first attempt is replayed and
 *   never duplicated.
 */
export type KioskOutcome<T> =
  | { readonly kind: 'ok'; readonly data: T; readonly replayed: boolean }
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly code: string;
      readonly attendanceState: KioskAttendanceState | null;
    }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'no-answer' };

export const REQUEST_TIMEOUT_MS = 12_000;

type FetchLike = typeof fetch;

interface Options {
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

async function readProblem(
  res: Response,
): Promise<{ code: string; attendanceState: KioskAttendanceState | null }> {
  try {
    const body = (await res.json()) as Record<string, unknown>;
    const state = kioskAttendanceStateSchema.safeParse(body.attendanceState);
    return {
      code: typeof body.code === 'string' ? body.code : 'UNKNOWN',
      attendanceState: state.success ? state.data : null,
    };
  } catch {
    return { code: 'UNKNOWN', attendanceState: null };
  }
}

async function send<S extends z.ZodType>(
  url: string,
  init: RequestInit,
  schema: S,
  options: Options,
): Promise<KioskOutcome<z.infer<S>>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        ...init,
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
    } catch {
      return { kind: 'no-answer' };
    }
    if (res.status >= 500) return { kind: 'no-answer' };
    if (res.status >= 400) {
      const problem = await readProblem(res);
      return { kind: 'refused', status: res.status, ...problem };
    }
    if (res.status === 204) {
      const parsed = schema.safeParse(undefined);
      return parsed.success
        ? { kind: 'ok', data: parsed.data, replayed: false }
        : { kind: 'no-answer' };
    }
    try {
      const parsed = schema.safeParse(await res.json());
      if (!parsed.success) return { kind: 'no-answer' };
      return {
        kind: 'ok',
        data: parsed.data,
        replayed: res.headers.get('idempotency-replayed') === 'true',
      };
    } catch {
      return { kind: 'no-answer' };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Enrollment (unsigned: the one-time code is the credential). */
export async function enroll(
  code: string,
  publicKey: string,
  appVersion: string,
  options: Options = {},
): Promise<KioskOutcome<KioskEnrollResponse>> {
  return send(
    kioskPath(KIOSK_ROUTES.enroll),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonBytes({ code, publicKey, deviceInfo: { appVersion } }) as BodyInit,
    },
    kioskEnrollResponseSchema,
    options,
  );
}

const voidSchema = { safeParse: () => ({ success: true as const, data: undefined }) };

export class KioskClient {
  constructor(
    private readonly credential: DeviceCredential,
    private readonly options: Options = {},
  ) {}

  get deviceId(): string {
    return this.credential.deviceId;
  }

  /** A fresh single-use nonce (signed GET, empty nonce line). */
  async nonce(): Promise<string | null> {
    const headers = await signedHeaders(this.credential, {
      method: 'GET',
      route: KIOSK_ROUTES.nonce,
      body: null,
      nonce: '',
      interactionToken: null,
    });
    const outcome = await send(
      kioskPath(KIOSK_ROUTES.nonce),
      { method: 'GET', headers },
      kioskNonceResponseSchema,
      this.options,
    );
    return outcome.kind === 'ok' ? outcome.data.nonce : null;
  }

  /**
   * One signed request with a fresh nonce. When the nonce itself cannot be obtained the request
   * is never sent (`unreachable`); a refused nonce (unknown or revoked device) reads as
   * `DEVICE_NOT_REGISTERED`, exactly as the API words every device failure.
   */
  private async signed<S extends z.ZodType>(
    route: string,
    body: Uint8Array | null,
    interactionToken: string | null,
    schema: S,
    timeoutMs?: number,
  ): Promise<KioskOutcome<z.infer<S>>> {
    const nonceHeaders = await signedHeaders(this.credential, {
      method: 'GET',
      route: KIOSK_ROUTES.nonce,
      body: null,
      nonce: '',
      interactionToken: null,
    });
    const nonce = await send(
      kioskPath(KIOSK_ROUTES.nonce),
      { method: 'GET', headers: nonceHeaders },
      kioskNonceResponseSchema,
      this.options,
    );
    if (nonce.kind === 'refused') return nonce;
    if (nonce.kind !== 'ok') return { kind: 'unreachable' };
    const headers = await signedHeaders(this.credential, {
      method: 'POST',
      route,
      body,
      nonce: nonce.data.nonce,
      interactionToken,
    });
    if (body !== null) headers['content-type'] = 'application/json';
    return send(
      kioskPath(route),
      { method: 'POST', headers, ...(body !== null ? { body: body as BodyInit } : {}) },
      schema,
      { ...this.options, ...(timeoutMs ? { timeoutMs } : {}) },
    );
  }

  heartbeat(appVersion: string, clientTime: Date): Promise<KioskOutcome<KioskHeartbeatResponse>> {
    return this.signed(
      KIOSK_ROUTES.heartbeat,
      jsonBytes({ appVersion, clientTime: clientTime.toISOString() }),
      null,
      kioskHeartbeatResponseSchema,
    );
  }

  identify(attendanceNumber: string, pin: string): Promise<KioskOutcome<KioskIdentifyResponse>> {
    return this.signed(
      KIOSK_ROUTES.identify,
      jsonBytes({ attendanceNumber, pin }),
      null,
      kioskIdentifyResponseSchema,
    );
  }

  /**
   * One capture. `body` must be the exact bytes of the first attempt on a retry (same
   * idempotency key, same content), so the server can replay a committed result.
   */
  capture(interactionToken: string, body: Uint8Array): Promise<KioskOutcome<KioskCaptureResponse>> {
    return this.signed(KIOSK_ROUTES.actions, body, interactionToken, kioskCaptureResponseSchema);
  }

  /** Best effort: closes the interaction token on the server (204). */
  endInteraction(interactionToken: string): Promise<KioskOutcome<undefined>> {
    return this.signed(KIOSK_ROUTES.endInteraction, null, interactionToken, voidSchema as never);
  }
}

/** The bytes of one capture request; built once per attempt chain and reused on retry. */
export function captureBody(request: KioskCaptureRequest): Uint8Array {
  return jsonBytes(request);
}
