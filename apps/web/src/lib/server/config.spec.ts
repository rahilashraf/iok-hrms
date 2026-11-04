import { afterEach, describe, expect, it, vi } from 'vitest';

// `server-only` throws outside a React Server Components build; in unit tests it is stubbed.
vi.mock('server-only', () => ({}));
const { apiInternalUrl, webTrustedProxyHops } = await import('./config');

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
