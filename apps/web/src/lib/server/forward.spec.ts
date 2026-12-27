import { describe, expect, it, vi } from 'vitest';
import {
  bodyLimitFor,
  clientAddress,
  realIpAddress,
  forward,
  type ForwardOptions,
  isKioskPath,
  KIOSK_DEVICE_ROUTES,
  MAX_BODY_BYTES,
  MAX_UPLOAD_BYTES,
  targetPath,
} from './forward';

// Unit tests replace the network with a stub `fetch` passed to `forward()`. The real
// forwarding to a running API is covered end to end by e2e/proxy.e2e.ts.
const API = new URL('http://api.internal:3001');

function stubFetch(response: Response) {
  return vi.fn<typeof fetch>(() => Promise.resolve(response));
}

describe('targetPath', () => {
  it('maps plain segments under /api/v1', () => {
    expect(targetPath(['auth', 'login'])).toBe('/api/v1/auth/login');
  });

  it.each([
    [[]],
    [['..', 'admin']],
    [['.']],
    [['auth', 'a%2Fb']],
    [['auth', 'a/b']],
    [['http:', '', 'evil.example']],
    [['auth', 'x y']],
    [Array.from({ length: 17 }, () => 'a')],
  ])('rejects %j', (segments) => {
    expect(targetPath(segments)).toBeNull();
  });
});

describe('forward', () => {
  it('sends only allowlisted request headers to the fixed API origin, keeping the query', async () => {
    const fetchImpl = stubFetch(new Response('{}', { status: 200 }));
    const request = new Request('http://localhost:3000/api/v1/auth/me?x=1', {
      headers: {
        cookie: 'iok_session=s',
        'x-csrf-token': 't',
        origin: 'http://localhost:3000',
        authorization: 'Bearer leaked',
        host: 'attacker.example',
        'x-internal-secret': 'nope',
      },
    });
    await forward(request, ['auth', 'me'], API, fetchImpl);
    const [target, init] = fetchImpl.mock.calls[0]!;
    expect((target as URL).href).toBe('http://api.internal:3001/api/v1/auth/me?x=1');
    const sent = new Headers(init?.headers);
    expect(sent.get('cookie')).toBe('iok_session=s');
    expect(sent.get('x-csrf-token')).toBe('t');
    expect(sent.get('origin')).toBe('http://localhost:3000');
    expect(sent.has('authorization')).toBe(false);
    expect(sent.has('x-internal-secret')).toBe(false);
    expect(init?.redirect).toBe('manual');
  });

  it('relays the Idempotency-Key request header and the replay marker (Batch 2.1)', async () => {
    // Generated at run time: a literal UUID next to a "...-key" header name reads as a
    // credential to secret scanners. It is a request id, not a secret.
    const requestId = crypto.randomUUID();
    const fetchImpl = stubFetch(
      new Response('{}', { status: 201, headers: { 'idempotency-replayed': 'true' } }),
    );
    const request = new Request('http://localhost:3000/api/v1/organization/programs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': requestId,
      },
      body: '{"name":"Synthetic"}',
    });
    const res = await forward(request, ['organization', 'programs'], API, fetchImpl);
    const sent = new Headers(fetchImpl.mock.calls[0]![1]?.headers);
    expect(sent.get('idempotency-key')).toBe(requestId);
    expect(res.status).toBe(201);
    expect(res.headers.get('idempotency-replayed')).toBe('true');
  });

  it('passes method, body and status through and relays every Set-Cookie', async () => {
    const upstreamHeaders = new Headers({
      'content-type': 'application/json',
      'x-correlation-id': 'abc',
      server: 'internal-thing',
    });
    upstreamHeaders.append('set-cookie', 'iok_session=new; HttpOnly; Path=/');
    upstreamHeaders.append('set-cookie', 'other=1; Path=/');
    const fetchImpl = stubFetch(
      new Response('{"ok":true}', { status: 201, headers: upstreamHeaders }),
    );
    const request = new Request('http://localhost:3000/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"email":"a@example.test"}',
    });
    const res = await forward(request, ['auth', 'login'], API, fetchImpl);
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.method).toBe('POST');
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"email":"a@example.test"}');
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('{"ok":true}');
    expect(res.headers.getSetCookie()).toEqual([
      'iok_session=new; HttpOnly; Path=/',
      'other=1; Path=/',
    ]);
    expect(res.headers.get('x-correlation-id')).toBe('abc');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.has('server')).toBe(false);
  });

  it('relays problem+json errors unchanged', async () => {
    const body = JSON.stringify({
      type: 'urn:x',
      title: 'Forbidden',
      status: 403,
      code: 'CSRF_INVALID',
    });
    const fetchImpl = stubFetch(
      new Response(body, { status: 403, headers: { 'content-type': 'application/problem+json' } }),
    );
    const res = await forward(
      new Request('http://localhost:3000/api/v1/auth/logout', { method: 'POST' }),
      ['auth', 'logout'],
      API,
      fetchImpl,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    expect(await res.text()).toBe(body);
  });

  it('refuses unknown methods and invalid paths without calling the API', async () => {
    const fetchImpl = stubFetch(new Response(null));
    const options = await forward(
      new Request('http://localhost:3000/api/v1/auth/me', { method: 'OPTIONS' }),
      ['auth', 'me'],
      API,
      fetchImpl,
    );
    expect(options.status).toBe(405);
    const bad = await forward(
      new Request('http://localhost:3000/api/v1/x'),
      ['..'],
      API,
      fetchImpl,
    );
    expect(bad.status).toBe(404);
    expect(bad.headers.get('content-type')).toBe('application/problem+json');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects oversized bodies with 413', async () => {
    const fetchImpl = stubFetch(new Response(null));
    const res = await forward(
      new Request('http://localhost:3000/api/v1/auth/login', {
        method: 'POST',
        body: 'x'.repeat(MAX_BODY_BYTES + 1),
      }),
      ['auth', 'login'],
      API,
      fetchImpl,
    );
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('stops reading a streamed body without Content-Length at the limit (Batch 2.13, review L2)', async () => {
    const fetchImpl = stubFetch(new Response(null));
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    // An endless chunked stream: without a running count this would never finish.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const req = new Request('http://localhost:3000/api/v1/auth/login', {
      method: 'POST',
      body: stream,
      // @ts-expect-error -- Node's fetch needs `duplex` for a streamed request body.
      duplex: 'half',
    });
    expect(req.headers.get('content-length')).toBeNull();
    const res = await forward(req, ['auth', 'login'], API, fetchImpl);
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Nothing much past the limit was read.
    expect(pulled).toBeLessThanOrEqual(MAX_BODY_BYTES + 4 * chunk.byteLength);
    // A small streamed body is still relayed whole.
    const small = new Request('http://localhost:3000/api/v1/auth/login', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":1}'));
          controller.close();
        },
      }),
      // @ts-expect-error -- Node's fetch needs `duplex` for a streamed request body.
      duplex: 'half',
    });
    const relayed = await forward(small, ['auth', 'login'], API, fetchImpl);
    expect(relayed.status).not.toBe(413);
    const sent = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]?.[1]?.body as ArrayBuffer;
    expect(new TextDecoder().decode(sent)).toBe('{"a":1}');
  });

  it('allows larger bodies only for multipart document uploads (Batch 2.11)', async () => {
    const id = '0b3f4c8e-1d2a-4f5b-9c6d-7e8f9a0b1c2d';
    const multipart = 'multipart/form-data; boundary=x';
    expect(bodyLimitFor('POST', ['people', id, 'documents'], multipart)).toBe(MAX_UPLOAD_BYTES);
    expect(bodyLimitFor('POST', ['documents', id, 'versions'], multipart)).toBe(MAX_UPLOAD_BYTES);
    // Not multipart, not POST, or another route: the ordinary limit.
    expect(bodyLimitFor('POST', ['people', id, 'documents'], 'application/json')).toBe(
      MAX_BODY_BYTES,
    );
    expect(bodyLimitFor('PATCH', ['documents', id, 'versions'], multipart)).toBe(MAX_BODY_BYTES);
    expect(bodyLimitFor('POST', ['auth', 'login'], multipart)).toBe(MAX_BODY_BYTES);
    expect(bodyLimitFor('POST', ['people', 'x', 'documents'], multipart)).toBe(MAX_BODY_BYTES);
    // A 5 MB upload is relayed; anything above the upload limit is refused unsent.
    const fetchImpl = stubFetch(new Response('{}', { status: 201 }));
    const ok = await forward(
      new Request(`http://localhost:3000/api/v1/people/${id}/documents`, {
        method: 'POST',
        headers: { 'content-type': multipart },
        body: 'x'.repeat(5 * 1024 * 1024),
      }),
      ['people', id, 'documents'],
      API,
      fetchImpl,
    );
    expect(ok.status).toBe(201);
    const big = await forward(
      new Request(`http://localhost:3000/api/v1/people/${id}/documents`, {
        method: 'POST',
        headers: { 'content-type': multipart },
        body: 'x'.repeat(MAX_UPLOAD_BYTES + 1),
      }),
      ['people', id, 'documents'],
      API,
      fetchImpl,
    );
    expect(big.status).toBe(413);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('relays the download headers of a document (attachment, size, sandbox)', async () => {
    const fetchImpl = stubFetch(
      new Response('%PDF', {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="a.pdf"',
          'content-length': '4',
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
        },
      }),
    );
    const res = await forward(
      new Request('http://localhost:3000/api/v1/documents/x/versions/y/content'),
      ['documents', 'x', 'versions', 'y', 'content'],
      API,
      fetchImpl,
    );
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="a.pdf"');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 problem+json without revealing the internal address when the API is down', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.reject(new TypeError('connect ECONNREFUSED api.internal:3001')),
    );
    const res = await forward(
      new Request('http://localhost:3000/api/v1/auth/me'),
      ['auth', 'me'],
      API,
      fetchImpl,
    );
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain('api.internal');
    expect(JSON.parse(text)).toMatchObject({
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      correlationId: expect.any(String) as unknown,
    });
  });
});

describe('clientAddress (X-Forwarded-For trust boundary)', () => {
  it('believes only the entry appended by the nearest trusted proxy', () => {
    // Client forged "1.2.3.4"; Railway's edge appended the real peer 198.51.100.7.
    expect(clientAddress('1.2.3.4, 198.51.100.7', 1)).toBe('198.51.100.7');
    expect(clientAddress('198.51.100.7', 1)).toBe('198.51.100.7');
    expect(clientAddress('1.2.3.4, 198.51.100.7, 10.0.0.2', 2)).toBe('198.51.100.7');
    expect(clientAddress('2001:db8::1', 1)).toBe('2001:db8::1');
  });

  it('forwards nothing without a trusted proxy, or when the chain is short or malformed', () => {
    expect(clientAddress('1.2.3.4', 0)).toBeNull();
    expect(clientAddress(null, 1)).toBeNull();
    expect(clientAddress('198.51.100.7', 2)).toBeNull();
    expect(clientAddress('1.2.3.4, not-an-ip', 1)).toBeNull();
    expect(clientAddress('1.2.3.4, 198.51.100.7:443', 1)).toBeNull();
    expect(clientAddress('', 1)).toBeNull();
  });

  it('never relays a client-supplied X-Forwarded-For chain to the API', async () => {
    const send = async (hops: number) => {
      const fetchImpl = stubFetch(new Response('{}'));
      await forward(
        new Request('http://localhost:3000/api/v1/auth/login', {
          method: 'POST',
          headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' },
          body: '{}',
        }),
        ['auth', 'login'],
        API,
        fetchImpl,
        { trustedProxyHops: hops },
      );
      return new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('x-forwarded-for');
    };
    expect(await send(0)).toBeNull();
    expect(await send(1)).toBe('198.51.100.7');
  });
});

describe('realIpAddress (X-Real-IP, WEB_CLIENT_IP_HEADER=x-real-ip)', () => {
  it('accepts exactly one IPv4 or IPv6 literal', () => {
    expect(realIpAddress('198.51.100.7')).toBe('198.51.100.7');
    expect(realIpAddress(' 198.51.100.7 ')).toBe('198.51.100.7');
    expect(realIpAddress('2001:db8::1')).toBe('2001:db8::1');
  });

  it('returns one canonical spelling per address (no alias keys for one client)', () => {
    expect(realIpAddress('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(realIpAddress('2001:0db8:0000::0001')).toBe('2001:db8::1');
    for (const mapped of [
      '::ffff:198.51.100.7',
      '::FFFF:198.51.100.7',
      '0:0:0:0:0:ffff:198.51.100.7',
      '::ffff:c633:6407',
    ]) {
      expect(realIpAddress(mapped)).toBe('198.51.100.7');
    }
    expect(realIpAddress('::ffff:102:304')).toBe('1.2.3.4');
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['blank', '   '],
    ['a list (forged, real)', '203.0.113.7, 198.51.100.7'],
    ['a duplicated header as joined by Fetch', '198.51.100.7, 198.51.100.7'],
    ['a list without space', '203.0.113.7,198.51.100.7'],
    ['an address with a port', '198.51.100.7:443'],
    ['a bracketed IPv6 address', '[2001:db8::1]'],
    ['an IPv6 zone', 'fe80::1%eth0'],
    ['an IPv4 octet with a leading zero', '198.051.100.7'],
    ['a hostname', 'evil.example'],
    ['a CIDR', '198.51.100.0/24'],
    ['an out-of-range octet', '198.51.100.256'],
    ['a short IPv4', '198.51.100'],
    ['an overlong value', `${'0'.repeat(40)}::1:2:3`],
    ['the word unknown', 'unknown'],
  ])('rejects %s', (_label, value) => {
    expect(realIpAddress(value)).toBeNull();
  });
});

describe('forward with clientIpHeader (client address source)', () => {
  const send = async (headers: Record<string, string>, options: ForwardOptions) => {
    const fetchImpl = stubFetch(new Response('{}'));
    await forward(
      new Request('http://localhost:3000/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      }),
      ['auth', 'login'],
      API,
      fetchImpl,
      options,
    );
    const sent = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    return { xff: sent.get('x-forwarded-for'), realIp: sent.get('x-real-ip') };
  };
  const realIpMode: ForwardOptions = { trustedProxyHops: 1, clientIpHeader: 'x-real-ip' };

  it('x-real-ip mode forwards the X-Real-IP address and ignores X-Forwarded-For', async () => {
    expect(
      await send(
        { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.7, 192.0.2.50' },
        realIpMode,
      ),
    ).toEqual({ xff: '198.51.100.7', realIp: null });
    expect(await send({ 'x-real-ip': '2001:db8::7' }, realIpMode)).toEqual({
      xff: '2001:db8::7',
      realIp: null,
    });
  });

  it('x-real-ip mode never falls back to X-Forwarded-For when X-Real-IP is unusable', async () => {
    const forged = { 'x-forwarded-for': '203.0.113.7, 198.51.100.7' };
    expect((await send(forged, realIpMode)).xff).toBeNull();
    expect((await send({ ...forged, 'x-real-ip': '' }, realIpMode)).xff).toBeNull();
    expect((await send({ ...forged, 'x-real-ip': 'garbage' }, realIpMode)).xff).toBeNull();
    expect(
      (await send({ ...forged, 'x-real-ip': '203.0.113.7, 198.51.100.7' }, realIpMode)).xff,
    ).toBeNull();
  });

  it('x-real-ip mode warns (count only, never the value) when no address is usable', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      await send({ 'x-real-ip': '203.0.113.99, 203.0.113.98' }, realIpMode);
      await send({}, realIpMode);
      expect(warn).toHaveBeenCalledTimes(1); // at most once a minute
      vi.setSystemTime(new Date('2030-01-01T00:01:00Z'));
      await send({}, realIpMode);
      expect(warn).toHaveBeenCalledTimes(2);
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines[1]).toMatch(/without a usable X-Real-IP.*total since start: \d+\)$/);
      expect(lines.join('\n')).not.toContain('203.0.113.9');
      // A usable address, or the default mode, never warns.
      await send({ 'x-real-ip': '198.51.100.7' }, realIpMode);
      vi.setSystemTime(new Date('2030-01-01T00:02:00Z'));
      await send({}, { trustedProxyHops: 1 });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a duplicated X-Real-IP header is rejected, not resolved to either value', async () => {
    const fetchImpl = stubFetch(new Response('{}'));
    const headers = new Headers();
    headers.append('x-real-ip', '203.0.113.7');
    headers.append('x-real-ip', '198.51.100.7');
    await forward(
      new Request('http://localhost:3000/api/v1/auth/login', {
        method: 'POST',
        headers,
        body: '{}',
      }),
      ['auth', 'login'],
      API,
      fetchImpl,
      realIpMode,
    );
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('x-forwarded-for')).toBeNull();
  });

  it('the default mode is unchanged and ignores X-Real-IP entirely', async () => {
    const both = { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6, 198.51.100.7' };
    expect((await send(both, { trustedProxyHops: 1 })).xff).toBe('198.51.100.7');
    expect((await send(both, { trustedProxyHops: 1, clientIpHeader: 'x-forwarded-for' })).xff).toBe(
      '198.51.100.7',
    );
    expect((await send(both, { trustedProxyHops: 0 })).xff).toBeNull();
    expect((await send({ 'x-real-ip': '203.0.113.7' }, { trustedProxyHops: 1 })).xff).toBeNull();
  });
});

describe('kiosk device routes (Batch 4.7A forwarding boundary)', () => {
  // Synthetic, format-valid values: the API verifies them; the forwarder only relays them.
  const DEVICE = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  const NONCE = 'N'.repeat(43);
  const SIGNATURE = 'S'.repeat(86);
  const INTERACTION = 'I'.repeat(43);
  const kioskHeaders = {
    'x-kiosk-device': DEVICE,
    'x-kiosk-credential-version': '1',
    'x-kiosk-nonce': NONCE,
    'x-kiosk-signature': SIGNATURE,
    'x-kiosk-interaction': INTERACTION,
  };

  it('knows exactly the seven device routes and detects the namespace in any case', () => {
    expect([...KIOSK_DEVICE_ROUTES].sort()).toEqual([
      'kiosk/actions',
      'kiosk/end-interaction',
      'kiosk/enroll',
      'kiosk/heartbeat',
      'kiosk/identify',
      'kiosk/nonce',
      'kiosk/rotate',
    ]);
    expect(isKioskPath(['kiosk', 'actions'])).toBe(true);
    expect(isKioskPath(['KIOSK', 'actions'])).toBe(true);
    expect(isKioskPath(['attendance', 'kiosks'])).toBe(false);
  });

  it('relays the five X-Kiosk-* headers and the exact body bytes, without session credentials', async () => {
    const fetchImpl = stubFetch(new Response('{}', { status: 201 }));
    // Deliberately unusual JSON spacing and key order: the signature covers these exact bytes.
    const raw = '{ "idempotencyKey":"x",  "action" : "CLOCK_IN" }\n';
    const request = new Request('http://localhost:3000/api/v1/kiosk/actions', {
      method: 'POST',
      headers: {
        ...kioskHeaders,
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
        'sec-fetch-site': 'same-origin',
        cookie: 'iok_session=stolen',
        'x-csrf-token': 'csrf',
        'idempotency-key': crypto.randomUUID(),
        authorization: 'Bearer leaked',
        'x-kiosk-extra': 'unknown',
        'x-forwarded-for': '6.6.6.6',
      },
      body: raw,
    });
    const res = await forward(request, ['kiosk', 'actions'], API, fetchImpl);
    expect(res.status).toBe(201);
    const [target, init] = fetchImpl.mock.calls[0]!;
    expect((target as URL).href).toBe('http://api.internal:3001/api/v1/kiosk/actions');
    const sent = new Headers(init?.headers);
    for (const [name, value] of Object.entries(kioskHeaders)) expect(sent.get(name)).toBe(value);
    expect(sent.get('content-type')).toBe('application/json');
    expect(sent.get('origin')).toBe('http://localhost:3000');
    expect(sent.get('sec-fetch-site')).toBe('same-origin');
    expect(sent.has('cookie')).toBe(false);
    expect(sent.has('x-csrf-token')).toBe(false);
    expect(sent.has('idempotency-key')).toBe(false);
    expect(sent.has('authorization')).toBe(false);
    expect(sent.has('x-kiosk-extra')).toBe(false);
    expect(sent.has('x-forwarded-for')).toBe(false);
    expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(new TextEncoder().encode(raw));
  });

  it('x-real-ip mode gives kiosk routes the edge-reported address, never a forged one', async () => {
    const sendKiosk = async (extra: Record<string, string>) => {
      const fetchImpl = stubFetch(new Response('{}'));
      const { 'x-kiosk-nonce': _n, 'x-kiosk-interaction': _i, ...headers } = kioskHeaders;
      await forward(
        new Request('http://localhost:3000/api/v1/kiosk/nonce', {
          headers: { ...headers, ...extra },
        }),
        ['kiosk', 'nonce'],
        API,
        fetchImpl,
        { trustedProxyHops: 1, clientIpHeader: 'x-real-ip' },
      );
      return new Headers(fetchImpl.mock.calls[0]![1]!.headers).get('x-forwarded-for');
    };
    expect(await sendKiosk({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.7' })).toBe(
      '198.51.100.7',
    );
    // Unusable X-Real-IP: nothing forwarded, so the API sees this server's own address instead
    // of a forged one. Whether that is flagged depends on the kiosk's allowlist: one that
    // covers the web server's private range would not flag it (docs/DEPLOYMENT.md, D-4).
    expect(await sendKiosk({ 'x-forwarded-for': '203.0.113.7' })).toBeNull();
    expect(
      await sendKiosk({
        'x-real-ip': '203.0.113.7, 198.51.100.7',
        'x-forwarded-for': '203.0.113.7',
      }),
    ).toBeNull();
  });

  it('relays a signed GET without a body (nonce)', async () => {
    const fetchImpl = stubFetch(new Response('{}'));
    const { 'x-kiosk-nonce': _n, 'x-kiosk-interaction': _i, ...headers } = kioskHeaders;
    await forward(
      new Request('http://localhost:3000/api/v1/kiosk/nonce', { headers }),
      ['kiosk', 'nonce'],
      API,
      fetchImpl,
    );
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).get('x-kiosk-signature')).toBe(SIGNATURE);
  });

  it('drops X-Kiosk-* headers on every non-kiosk route (no device credential reaches web routes)', async () => {
    for (const segments of [
      ['auth', 'me'],
      ['attendance', 'kiosks'],
      ['me', 'attendance', 'pin'],
    ]) {
      const fetchImpl = stubFetch(new Response('{}'));
      await forward(
        new Request(`http://localhost:3000/api/v1/${segments.join('/')}`, {
          headers: { ...kioskHeaders, cookie: 'iok_session=s' },
        }),
        segments,
        API,
        fetchImpl,
      );
      const sent = new Headers(fetchImpl.mock.calls[0]![1]?.headers);
      for (const name of Object.keys(kioskHeaders)) expect(sent.has(name)).toBe(false);
      expect(sent.get('cookie')).toBe('iok_session=s');
    }
  });

  it.each([
    [['kiosk']],
    [['kiosk', 'unknown']],
    [['Kiosk', 'actions']],
    [['KIOSK', 'identify']],
    [['kiosk', 'actions', 'extra']],
    [['kiosk', 'Actions']],
    [['kiosk', 'identify.']],
  ])('refuses the non-canonical kiosk path %j without calling the API', async (segments) => {
    const fetchImpl = stubFetch(new Response('{}'));
    const res = await forward(
      new Request(`http://localhost:3000/api/v1/${segments.join('/')}`, {
        method: 'POST',
        headers: kioskHeaders,
        body: '{}',
      }),
      segments,
      API,
      fetchImpl,
    );
    expect(res.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['?a=1', '?'])('refuses a query string (%j) on a kiosk route', async (query) => {
    const fetchImpl = stubFetch(new Response('{}'));
    const res = await forward(
      new Request(`http://localhost:3000/api/v1/kiosk/identify${query}`, {
        method: 'POST',
        headers: kioskHeaders,
        body: '{}',
      }),
      ['kiosk', 'identify'],
      API,
      fetchImpl,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never relays Set-Cookie from a kiosk route and marks the response no-store', async () => {
    const upstreamHeaders = new Headers({ 'content-type': 'application/json' });
    upstreamHeaders.append('set-cookie', 'iok_session=minted; HttpOnly; Path=/');
    upstreamHeaders.set('cache-control', 'public, max-age=600');
    upstreamHeaders.set('idempotency-replayed', 'true');
    const fetchImpl = stubFetch(new Response('{}', { status: 200, headers: upstreamHeaders }));
    const res = await forward(
      new Request('http://localhost:3000/api/v1/kiosk/actions', {
        method: 'POST',
        headers: kioskHeaders,
        body: '{}',
      }),
      ['kiosk', 'actions'],
      API,
      fetchImpl,
    );
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('idempotency-replayed')).toBe('true');
  });

  it('still bounds kiosk bodies (1 MB), before calling the API', async () => {
    const fetchImpl = stubFetch(new Response('{}'));
    const res = await forward(
      new Request('http://localhost:3000/api/v1/kiosk/identify', {
        method: 'POST',
        headers: { ...kioskHeaders, 'content-type': 'application/json' },
        body: 'x'.repeat(MAX_BODY_BYTES + 1),
      }),
      ['kiosk', 'identify'],
      API,
      fetchImpl,
    );
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
