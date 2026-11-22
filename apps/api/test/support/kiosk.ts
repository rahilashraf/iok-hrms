import { createHash, randomUUID, webcrypto } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  API_BASE_PATH,
  KIOSK_HEADERS,
  KIOSK_ROUTES,
  kioskRotationProofInput,
  kioskSigningInput,
} from '@iok/contracts';
import request from 'supertest';
import { httpServer } from '../helpers.js';

const subtle = webcrypto.subtle;

/** A WebCrypto ECDSA P-256 key pair with a NON-extractable private key (P4-D6 option A). */
export interface KioskKey {
  readonly pair: webcrypto.CryptoKeyPair;
  /** SPKI DER, base64, exactly as a browser exports it. */
  readonly spki: string;
  readonly spkiDer: Buffer;
}

export async function newKioskKey(): Promise<KioskKey> {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const spkiDer = Buffer.from(await subtle.exportKey('spki', pair.publicKey));
  return { pair, spki: spkiDer.toString('base64'), spkiDer };
}

/** Sign UTF-8 text as WebCrypto does (raw r‖s, 64 bytes), base64url. */
export async function webSign(key: KioskKey, text: string): Promise<string> {
  const sig = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key.pair.privateKey,
    new TextEncoder().encode(text),
  );
  return Buffer.from(sig).toString('base64url');
}

export interface KioskCallOptions {
  /** Override the nonce (null: none). Default: a fresh one from the server. */
  readonly nonce?: string | null;
  /** Sent as `X-Kiosk-Interaction`. */
  readonly interaction?: string;
  /** The token whose digest is signed (default: `interaction`; null: sign none). */
  readonly signedInteraction?: string | null;
  /** Sign as this device/version/key instead (tampering tests). */
  readonly signAs?: { deviceId?: string; version?: number; key?: KioskKey };
  /** Mutate what is signed vs. what is sent. */
  readonly signedPath?: string;
  readonly signedMethod?: string;
  readonly signedBody?: string;
  readonly sentPath?: string;
  readonly headers?: Record<string, string>;
}

/** Line 6 of the signed text: the SHA-256 of the interaction token, or empty without one. */
export function interactionDigest(token: string | null | undefined): string {
  return token ? createHash('sha256').update(token, 'ascii').digest('hex') : '';
}

/** A synthetic enrolled tablet, as the kiosk app would behave (Batch 4.7 builds the real one). */
export class TestKiosk {
  /** Optional hook run before each identification (tests with a manual clock). */
  tick?: () => void;

  constructor(
    private readonly app: INestApplication,
    public deviceId: string,
    public key: KioskKey,
    public credentialVersion = 1,
  ) {}

  async signedRequest(
    method: 'get' | 'post',
    route: string,
    body: object | undefined,
    nonce: string,
    opts: KioskCallOptions = {},
  ): Promise<request.Response> {
    return (await this.prepareSigned(method, route, body, nonce, opts)).fire();
  }

  /**
   * Sign now, send later: the signature is computed up front and `fire()` only builds and sends
   * the HTTP request, so a test can release several prepared requests at the same instant
   * (performance bursts). The wrapper object keeps the request from being awaited early.
   */
  async prepareSigned(
    method: 'get' | 'post',
    route: string,
    body: object | undefined,
    nonce: string,
    opts: KioskCallOptions = {},
  ): Promise<{ fire: () => Promise<request.Response> }> {
    const text = body === undefined ? '' : JSON.stringify(body);
    const signedBody = opts.signedBody ?? text;
    const signature = await webSign(
      opts.signAs?.key ?? this.key,
      kioskSigningInput({
        method: (opts.signedMethod ?? method).toUpperCase(),
        path: opts.signedPath ?? `${API_BASE_PATH}${route}`,
        bodySha256Hex: createHash('sha256').update(signedBody).digest('hex'),
        nonce,
        interactionSha256Hex: interactionDigest(
          opts.signedInteraction === undefined ? opts.interaction : opts.signedInteraction,
        ),
        deviceId: opts.signAs?.deviceId ?? this.deviceId,
        credentialVersion: opts.signAs?.version ?? this.credentialVersion,
      }),
    );
    const fire = async (): Promise<request.Response> => {
      const agent = request(httpServer(this.app));
      let req = agent[method](opts.sentPath ?? `${API_BASE_PATH}${route}`)
        .set(KIOSK_HEADERS.device, this.deviceId)
        .set(KIOSK_HEADERS.credentialVersion, String(this.credentialVersion))
        .set(KIOSK_HEADERS.signature, signature);
      if (nonce !== '') req = req.set(KIOSK_HEADERS.nonce, nonce);
      if (opts.interaction) req = req.set(KIOSK_HEADERS.interaction, opts.interaction);
      for (const [k, v] of Object.entries(opts.headers ?? {})) req = req.set(k, v);
      if (body !== undefined) req = req.set('content-type', 'application/json').send(text);
      return req;
    };
    return { fire };
  }

  /** `GET /kiosk/nonce`: the signed bootstrap (no nonce). */
  async nonceResponse(opts: KioskCallOptions = {}): Promise<request.Response> {
    return this.signedRequest('get', KIOSK_ROUTES.nonce, undefined, '', opts);
  }

  async nonce(): Promise<string> {
    const res = await this.nonceResponse();
    if (res.status !== 200) throw new Error(`nonce: ${res.status} ${res.text}`);
    return (res.body as { nonce: string }).nonce;
  }

  /** A signed request with a fresh nonce (or the one given). */
  async call(
    method: 'get' | 'post',
    route: string,
    body?: object,
    opts: KioskCallOptions = {},
  ): Promise<request.Response> {
    const nonce = opts.nonce === undefined ? await this.nonce() : (opts.nonce ?? '');
    return this.signedRequest(method, route, body, nonce, opts);
  }

  identify(attendanceNumber: string, pin: string, opts: KioskCallOptions = {}) {
    // Real attempts are milliseconds apart; a frozen test clock is moved on by 1 ms per attempt.
    this.tick?.();
    return this.call('post', KIOSK_ROUTES.identify, { attendanceNumber, pin }, opts);
  }

  /**
   * `POST /kiosk/actions` (Batch 4.3A): the idempotency key travels in the signed body and the
   * interaction token is signed by its digest (V2 line 6).
   */
  capture(
    token: string,
    action: string,
    extra: Record<string, unknown> = {},
    opts: KioskCallOptions = {},
  ): Promise<request.Response> {
    return this.call(
      'post',
      KIOSK_ROUTES.actions,
      { idempotencyKey: randomUUID(), action, ...extra },
      { interaction: token, ...opts },
    );
  }

  /** `POST /kiosk/end-interaction`, signing the token it sends (unless told otherwise). */
  endInteraction(token: string, opts: KioskCallOptions = {}) {
    return this.call('post', KIOSK_ROUTES.endInteraction, undefined, {
      interaction: token,
      ...opts,
    });
  }

  heartbeat(appVersion = '0.0.1-test', clientTime = new Date().toISOString()) {
    return this.call('post', KIOSK_ROUTES.heartbeat, { appVersion, clientTime });
  }

  /** 4.2-Q1 rotation: signed with the current key, proving possession of the new one. */
  async rotate(code: string, next?: KioskKey, proofKey?: KioskKey): Promise<request.Response> {
    const key = next ?? (await newKioskKey());
    const proof = await webSign(
      proofKey ?? key,
      kioskRotationProofInput({
        deviceId: this.deviceId,
        newCredentialVersion: this.credentialVersion + 1,
        newPublicKeySha256Hex: createHash('sha256').update(key.spkiDer).digest('hex'),
      }),
    );
    const res = await this.call('post', KIOSK_ROUTES.rotate, { code, publicKey: key.spki, proof });
    if (res.status === 200) {
      this.key = key;
      this.credentialVersion += 1;
    }
    return res;
  }
}

/** `POST /kiosk/enroll` from a tablet holding `key`. */
export function enrollRequest(
  app: INestApplication,
  code: string,
  key: KioskKey,
  headers: Record<string, string> = {},
): request.Test {
  let req = request(httpServer(app)).post(`${API_BASE_PATH}${KIOSK_ROUTES.enroll}`);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req.send({ code, publicKey: key.spki });
}
