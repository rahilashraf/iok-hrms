import { afterEach, describe, expect, it, vi } from 'vitest';

// `server-only` throws outside a React Server Components build; in unit tests it is stubbed.
vi.mock('server-only', () => ({}));
const { POST } = await import('./route');
const { register } = await import('../../../../instrumentation');

// The wiring from the environment to the forwarder: the real route handler, with the network
// replaced by a stub `fetch`. Guards against the route dropping WEB_CLIENT_IP_HEADER.
async function forwardedFor(headers: Record<string, string>): Promise<string | null> {
  const fetchStub = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}')));
  vi.stubGlobal('fetch', fetchStub);
  await POST(
    new Request('http://localhost:3000/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    }),
    { params: Promise.resolve({ path: ['auth', 'login'] }) },
  );
  expect(fetchStub).toHaveBeenCalledTimes(1);
  return new Headers(fetchStub.mock.calls[0]![1]!.headers).get('x-forwarded-for');
}

const both = { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.7, 192.0.2.50' };

describe('/api/v1/[...path] route: client address settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('WEB_CLIENT_IP_HEADER=x-real-ip forwards X-Real-IP and ignores X-Forwarded-For', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.internal:3001');
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', '1');
    vi.stubEnv('WEB_CLIENT_IP_HEADER', 'x-real-ip');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await forwardedFor(both)).toBe('198.51.100.7');
    expect(await forwardedFor({ 'x-forwarded-for': '203.0.113.7' })).toBeNull();
  });

  it('without WEB_CLIENT_IP_HEADER the default X-Forwarded-For selection is unchanged', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.internal:3001');
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', '1');
    vi.stubEnv('WEB_CLIENT_IP_HEADER', undefined);
    expect(await forwardedFor(both)).toBe('192.0.2.50');
  });
});

describe('instrumentation register(): refuses to start on invalid client address settings', () => {
  afterEach(() => vi.unstubAllEnvs());

  const production = (header: string, hops: string) => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_INTERNAL_URL', 'http://api.internal:3001');
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', hops);
    vi.stubEnv('WEB_CLIENT_IP_HEADER', header);
  };

  it('starts with x-real-ip behind one trusted hop', async () => {
    production('x-real-ip', '1');
    await expect(register()).resolves.toBeUndefined();
  });

  it('refuses an unknown header name without echoing it', async () => {
    production('cf-connecting-ip', '1');
    await expect(register()).rejects.toThrow(/WEB_CLIENT_IP_HEADER must be/);
    await expect(register()).rejects.not.toThrow(/cf-connecting-ip/);
  });

  it('refuses x-real-ip with no trusted hop', async () => {
    production('x-real-ip', '0');
    await expect(register()).rejects.toThrow(/requires WEB_TRUSTED_PROXY_HOPS of 1 or more/);
  });
});
