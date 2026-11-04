import type { NextConfig } from 'next';

/**
 * Security headers for every response. The Content-Security-Policy (with a per-request
 * nonce) is set in `src/proxy.ts`; API responses keep the backend's own headers.
 */
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  // One-time links carry their token in the URL fragment; never leak any URL by Referer.
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  // Production only: browsers ignore HSTS over plain http (local), and it must reach the
  // browser from this app, which is the public origin (the API's own HSTS header stays on
  // the private network). One year; includeSubDomains/preload need IOK's domain decision.
  ...(process.env.NODE_ENV === 'production'
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }]
    : []),
];

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The shared contracts package is TypeScript compiled to ESM in its own dist/.
  transpilePackages: ['@iok/contracts'],
  headers: () => Promise.resolve([{ source: '/:path*', headers: securityHeaders }]),
};

export default config;
