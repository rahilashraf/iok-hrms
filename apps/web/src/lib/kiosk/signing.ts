import { API_BASE_PATH, KIOSK_HEADERS, kioskSigningInput } from '@iok/contracts';

/**
 * Device request signing for the kiosk app (Phase 4, Batch 4.7A; P4-D6 option A; KIOSK-SECURITY
 * §2.2). The private key is a WebCrypto ECDSA P-256 key created NON-extractable on the tablet: the
 * app can sign with it but no script can read it. The signed text is the contracts' canonical
 * IOK-KIOSK-V2 representation (`kioskSigningInput`); the body is hashed as the exact bytes sent.
 */

export interface DeviceCredential {
  readonly deviceId: string;
  readonly credentialVersion: number;
  readonly privateKey: CryptoKey;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64(bytes: ArrayBuffer): string {
  let binary = '';
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

/** A new device key pair; the private half can never be exported (P4-D6). */
export async function generateDeviceKey(): Promise<{ privateKey: CryptoKey; spki: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const spki = base64(await crypto.subtle.exportKey('spki', pair.publicKey));
  return { privateKey: pair.privateKey, spki };
}

/** The full API path the device signs and calls (`/api/v1/kiosk/...`). */
export function kioskPath(route: string): string {
  if (!/^\/kiosk\/[a-z-]+$/.test(route)) throw new Error('not a kiosk device route');
  return `${API_BASE_PATH}${route}`;
}

export interface SignedRequestInput {
  readonly method: 'GET' | 'POST';
  readonly route: string;
  /** The exact body bytes, or null for no body. */
  readonly body: Uint8Array | null;
  /** The single-use server nonce, or '' for `GET /kiosk/nonce` only. */
  readonly nonce: string;
  readonly interactionToken: string | null;
}

/** The headers of one signed device request (IOK-KIOSK-V2). */
export async function signedHeaders(
  credential: DeviceCredential,
  input: SignedRequestInput,
): Promise<Record<string, string>> {
  const text = kioskSigningInput({
    method: input.method,
    path: kioskPath(input.route),
    bodySha256Hex: await sha256Hex(input.body ?? new Uint8Array(0)),
    nonce: input.nonce,
    interactionSha256Hex:
      input.interactionToken === null
        ? ''
        : await sha256Hex(encoder.encode(input.interactionToken)),
    deviceId: credential.deviceId,
    credentialVersion: credential.credentialVersion,
  });
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    credential.privateKey,
    encoder.encode(text),
  );
  const headers: Record<string, string> = {
    [KIOSK_HEADERS.device]: credential.deviceId,
    [KIOSK_HEADERS.credentialVersion]: String(credential.credentialVersion),
    [KIOSK_HEADERS.signature]: base64url(signature),
  };
  if (input.nonce !== '') headers[KIOSK_HEADERS.nonce] = input.nonce;
  if (input.interactionToken !== null) headers[KIOSK_HEADERS.interaction] = input.interactionToken;
  return headers;
}

/** Canonical JSON body bytes: serialized once, hashed and sent as the same bytes. */
export function jsonBytes(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}
