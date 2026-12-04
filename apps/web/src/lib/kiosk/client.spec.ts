import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { captureBody, enroll, KioskClient } from './client';
import { generateDeviceKey } from './signing';

// The network is a stub `fetch`; signatures are real (Node WebCrypto, synthetic keys).
const DEVICE = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const NONCE = 'n'.repeat(43);
const TOKEN = 't'.repeat(43);
// The capture idempotency key, generated at run time (a fixed UUID matched gitleaks' generic-api-key rule).
const KEY = randomUUID();

const nonceResponse = () =>
  new Response(JSON.stringify({ nonce: NONCE, expiresAt: '2027-01-04T13:36:00Z' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const captured = {
  result: 'RECORDED',
  action: 'CLOCK_IN',
  eventId: DEVICE,
  recordedAt: '2027-01-04T13:31:00Z',
  state: {
    session: 'OPEN',
    sessionStartedAt: '2027-01-04T13:31:00Z',
    stale: false,
    clockOutAllowed: true,
    break: 'NONE',
    breakStartedAt: null,
  },
  message: 'Clocked in.',
};

async function clientWith(responses: (() => Response | Promise<Response>)[]) {
  const key = await generateDeviceKey();
  const queue = [...responses];
  const fetchImpl = vi.fn<typeof fetch>(() => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected request');
    return Promise.resolve(next());
  });
  const client = new KioskClient(
    { deviceId: DEVICE, credentialVersion: 1, privateKey: key.privateKey },
    { fetchImpl, timeoutMs: 200 },
  );
  return { client, fetchImpl };
}

const body = () =>
  captureBody({ idempotencyKey: KEY, action: 'CLOCK_IN', clientTime: '2027-01-04T13:31:00Z' });

describe('KioskClient outcome classification', () => {
  it('ok only for a parsed 2xx; marks replays; sends exact bytes with a fresh nonce', async () => {
    const { client, fetchImpl } = await clientWith([
      nonceResponse,
      () =>
        new Response(JSON.stringify(captured), {
          status: 200,
          headers: { 'content-type': 'application/json', 'idempotency-replayed': 'true' },
        }),
    ]);
    const bytes = body();
    const outcome = await client.capture(TOKEN, bytes);
    expect(outcome).toMatchObject({ kind: 'ok', replayed: true });
    const [nonceUrl, nonceInit] = fetchImpl.mock.calls[0]!;
    expect(nonceUrl).toBe('/api/v1/kiosk/nonce');
    expect(nonceInit?.method).toBe('GET');
    const [url, init] = fetchImpl.mock.calls[1]!;
    expect(url).toBe('/api/v1/kiosk/actions');
    expect(init?.credentials).toBe('omit');
    expect(init?.cache).toBe('no-store');
    expect(init?.body).toBe(bytes);
    const headers = init?.headers as Record<string, string>;
    expect(headers['x-kiosk-nonce']).toBe(NONCE);
    expect(headers['x-kiosk-interaction']).toBe(TOKEN);
    expect(headers['content-type']).toBe('application/json');
    // No unsigned idempotency header (4.3-Q2): the key is inside the signed body.
    expect(Object.keys(headers).some((h) => h.toLowerCase() === 'idempotency-key')).toBe(false);
    expect(createHash('sha256').update(bytes).digest('hex')).toHaveLength(64);
  });

  it('a 4xx problem is a definite refusal and carries the server state', async () => {
    const { client } = await clientWith([
      nonceResponse,
      () =>
        new Response(
          JSON.stringify({
            type: 'urn:x',
            title: 'Already clocked in',
            status: 409,
            code: 'ALREADY_CLOCKED_IN',
            attendanceState: captured.state,
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    ]);
    expect(await client.capture(TOKEN, body())).toEqual({
      kind: 'refused',
      status: 409,
      code: 'ALREADY_CLOCKED_IN',
      attendanceState: captured.state,
    });
  });

  it.each([
    ['a 5xx', () => new Response('{}', { status: 503 })],
    ['a 502 from an edge proxy', () => new Response('bad gateway', { status: 502 })],
    ['an unreadable 2xx', () => new Response('not json', { status: 200 })],
    ['a 2xx of the wrong shape', () => new Response('{"ok":true}', { status: 200 })],
    [
      'a network error',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('%s after sending is "no answer" (Not confirmed, retry safely)', async (_label, second) => {
    const { client } = await clientWith([nonceResponse, second]);
    expect(await client.capture(TOKEN, body())).toEqual({ kind: 'no-answer' });
  });

  it('a timeout after sending is "no answer"', async () => {
    const key = await generateDeviceKey();
    let call = 0;
    const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
      call += 1;
      if (call === 1) return Promise.resolve(nonceResponse());
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted')));
      });
    });
    const client = new KioskClient(
      { deviceId: DEVICE, credentialVersion: 1, privateKey: key.privateKey },
      { fetchImpl, timeoutMs: 50 },
    );
    expect(await client.capture(TOKEN, body())).toEqual({ kind: 'no-answer' });
  });

  it('when no nonce can be obtained, nothing is sent: "unreachable" (Not recorded)', async () => {
    const { client, fetchImpl } = await clientWith([() => new Response('{}', { status: 503 })]);
    expect(await client.capture(TOKEN, body())).toEqual({ kind: 'unreachable' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a refused nonce (unknown or revoked device) is a device refusal', async () => {
    const { client } = await clientWith([
      () =>
        new Response(JSON.stringify({ code: 'DEVICE_NOT_REGISTERED' }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        }),
    ]);
    expect(await client.identify('12345', '480261')).toMatchObject({
      kind: 'refused',
      code: 'DEVICE_NOT_REGISTERED',
    });
  });

  it('end-interaction is a bodiless signed POST answered with 204', async () => {
    const { client, fetchImpl } = await clientWith([
      nonceResponse,
      () => new Response(null, { status: 204 }),
    ]);
    expect(await client.endInteraction(TOKEN)).toMatchObject({ kind: 'ok' });
    const init = fetchImpl.mock.calls[1]![1]!;
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)['content-type']).toBeUndefined();
  });
});

describe('enroll', () => {
  it('sends the code and the public key unsigned, and parses the device id', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            deviceId: DEVICE,
            credentialVersion: 1,
            serverTime: '2027-01-04T13:31:00Z',
          }),
          { status: 200 },
        ),
      ),
    );
    const outcome = await enroll('ABCDEFGHJK', 'P'.repeat(120), 'web-4.7a', { fetchImpl });
    expect(outcome).toMatchObject({ kind: 'ok', data: { deviceId: DEVICE } });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('/api/v1/kiosk/enroll');
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(
      JSON.stringify({
        code: 'ABCDEFGHJK',
        publicKey: 'P'.repeat(120),
        deviceInfo: { appVersion: 'web-4.7a' },
      }),
    );
  });
});

describe('signing failures', () => {
  it('a device key that cannot sign means nothing was sent ("unreachable"), never a hang', async () => {
    const key = await generateDeviceKey();
    const fetchImpl = vi.fn<typeof fetch>();
    // A verify-only public key cannot sign: WebCrypto rejects, as a broken stored key would.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ]);
    const client = new KioskClient(
      { deviceId: DEVICE, credentialVersion: 1, privateKey: pair.publicKey },
      { fetchImpl },
    );
    expect(await client.capture(TOKEN, body())).toEqual({ kind: 'unreachable' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(key.privateKey.extractable).toBe(false);
  });
});
