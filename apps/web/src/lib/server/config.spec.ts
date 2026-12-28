import { afterEach, describe, expect, it, vi } from 'vitest';

// `server-only` throws outside a React Server Components build; in unit tests it is stubbed.
vi.mock('server-only', () => ({}));
const { apiInternalUrl, serverConfigProblems, webClientIpHeader, webTrustedProxyHops } =
  await import('./config');

describe('apiInternalUrl', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to the local API', () => {
    vi.stubEnv('API_INTERNAL_URL', undefined);
    expect(apiInternalUrl().href).toBe('http://127.0.0.1:3001/');
  });

  it('accepts an origin such as a private network address', () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://api.railway.internal:8080');
    expect(apiInternalUrl().origin).toBe('http://api.railway.internal:8080');
  });

  it.each(['ftp://api:21', 'http://api/base', 'http://user:pw@api', 'http://api?x=1', 'not a url'])(
    'rejects %s',
    (value) => {
      vi.stubEnv('API_INTERNAL_URL', value);
      expect(() => apiInternalUrl()).toThrow();
    },
  );
});

describe('webTrustedProxyHops', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to 0 and accepts 0-5', () => {
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', undefined);
    expect(webTrustedProxyHops()).toBe(0);
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', '1');
    expect(webTrustedProxyHops()).toBe(1);
  });

  it.each(['-1', '6', 'true', '1.5', ''])('rejects %j', (value) => {
    vi.stubEnv('WEB_TRUSTED_PROXY_HOPS', value);
    expect(() => webTrustedProxyHops()).toThrow();
  });
});

describe('serverConfigProblems (startup validation)', () => {
  const ok = { API_INTERNAL_URL: 'http://api.railway.internal:8080', WEB_TRUSTED_PROXY_HOPS: '1' };

  it('accepts explicit production settings', () => {
    expect(serverConfigProblems({ NODE_ENV: 'production', ...ok })).toEqual([]);
  });

  it('requires both settings explicitly in production, but not in development', () => {
    expect(serverConfigProblems({ NODE_ENV: 'production' })).toEqual([
      'API_INTERNAL_URL is required (the private API origin)',
      expect.stringContaining('WEB_TRUSTED_PROXY_HOPS is required'),
    ]);
    expect(serverConfigProblems({ NODE_ENV: 'development' })).toEqual([]);
  });

  it('rejects malformed values without echoing them', () => {
    const secretish = 'http://user:hunter2@api.internal:8080';
    const problems = serverConfigProblems({
      NODE_ENV: 'production',
      API_INTERNAL_URL: secretish,
      WEB_TRUSTED_PROXY_HOPS: 'all',
    });
    expect(problems).toHaveLength(2);
    expect(problems.join(' ')).not.toContain('hunter2');
    expect(
      serverConfigProblems({ NODE_ENV: 'development', API_INTERNAL_URL: 'not a url' }),
    ).toEqual(['API_INTERNAL_URL must be a valid URL']);
  });
});

describe('webClientIpHeader (WEB_CLIENT_IP_HEADER)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to x-forwarded-for, preserving the existing behaviour', () => {
    vi.stubEnv('WEB_CLIENT_IP_HEADER', undefined);
    expect(webClientIpHeader()).toBe('x-forwarded-for');
    vi.stubEnv('WEB_CLIENT_IP_HEADER', '');
    expect(webClientIpHeader()).toBe('x-forwarded-for');
  });

  it('accepts exactly x-forwarded-for or x-real-ip', () => {
    vi.stubEnv('WEB_CLIENT_IP_HEADER', 'x-real-ip');
    expect(webClientIpHeader()).toBe('x-real-ip');
    vi.stubEnv('WEB_CLIENT_IP_HEADER', 'x-forwarded-for');
    expect(webClientIpHeader()).toBe('x-forwarded-for');
  });

  it.each(['X-Real-IP', 'x-real-ip ', 'forwarded', 'cf-connecting-ip', 'true'])(
    'rejects %j',
    (value) => {
      vi.stubEnv('WEB_CLIENT_IP_HEADER', value);
      expect(() => webClientIpHeader()).toThrow();
    },
  );
});

describe('serverConfigProblems: WEB_CLIENT_IP_HEADER', () => {
  const base = {
    NODE_ENV: 'production',
    API_INTERNAL_URL: 'http://api.railway.internal:3001',
  } as const;

  it('is optional, and x-real-ip is accepted behind a trusted proxy', () => {
    expect(serverConfigProblems({ ...base, WEB_TRUSTED_PROXY_HOPS: '1' })).toEqual([]);
    expect(
      serverConfigProblems({
        ...base,
        WEB_TRUSTED_PROXY_HOPS: '1',
        WEB_CLIENT_IP_HEADER: 'x-real-ip',
      }),
    ).toEqual([]);
    expect(
      serverConfigProblems({
        ...base,
        WEB_TRUSTED_PROXY_HOPS: '0',
        WEB_CLIENT_IP_HEADER: 'x-forwarded-for',
      }),
    ).toEqual([]);
  });

  it('rejects an unknown value without echoing it', () => {
    const problems = serverConfigProblems({
      ...base,
      WEB_TRUSTED_PROXY_HOPS: '1',
      WEB_CLIENT_IP_HEADER: 'secret-looking-value',
    });
    expect(problems).toEqual(['WEB_CLIENT_IP_HEADER must be x-forwarded-for or x-real-ip']);
    expect(problems.join(' ')).not.toContain('secret-looking-value');
  });

  it('rejects x-real-ip without a trusted proxy in front', () => {
    for (const hops of ['0', undefined]) {
      expect(
        serverConfigProblems({
          NODE_ENV: 'development',
          ...(hops === undefined ? {} : { WEB_TRUSTED_PROXY_HOPS: hops }),
          WEB_CLIENT_IP_HEADER: 'x-real-ip',
        }),
      ).toContain('WEB_CLIENT_IP_HEADER=x-real-ip requires WEB_TRUSTED_PROXY_HOPS of 1 or more');
    }
  });
});
