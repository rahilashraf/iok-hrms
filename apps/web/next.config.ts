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
];

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The shared contracts package is TypeScript compiled to ESM in its own dist/.
  transpilePackages: ['@iok/contracts'],
  headers: () => Promise.resolve([{ source: '/:path*', headers: securityHeaders }]),
};

export default config;
