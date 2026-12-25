import { createHash } from 'node:crypto';

/**
 * End-to-end environment: a disposable PostgreSQL database (name ends in `_test`, guarded),
 * the built API on 3101 and the production Next.js server on 3100. Only synthetic data.
 */
const base = new URL(
  process.env.E2E_DATABASE_URL ??
    process.env.DATABASE_URL ??
    'postgresql://iok:iok_local_dev@localhost:5432/iok_hrms_test',
);
base.pathname = '/iok_hrms_e2e_test';

export const E2E_DATABASE_URL = base.toString();
export const API_PORT = 3101;
export const WEB_PORT = 3100;
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;

/** Synthetic key derived from a public label: not a secret, never used outside tests. */
export const E2E_MFA_KEY = createHash('sha256')
  .update('iok-hrms e2e synthetic key')
  .digest('base64');

/**
 * Batch 4.7A: the published synthetic kiosk PIN pepper (the API's test suites use the same public
 * label; the API refuses it in production). Not a secret.
 */
export const E2E_KIOSK_PIN_PEPPER = createHash('sha256')
  .update('iok-hrms synthetic kiosk pepper - not a secret')
  .digest('base64');

/** Environment for the API under test. */
export const API_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  PORT: String(API_PORT),
  HOST: '127.0.0.1',
  LOG_LEVEL: 'warn',
  DATABASE_URL: E2E_DATABASE_URL,
  MFA_ENCRYPTION_KEY: E2E_MFA_KEY,
  KIOSK_PIN_PEPPER: E2E_KIOSK_PIN_PEPPER,
  ALLOWED_ORIGINS: WEB_ORIGIN,
  APP_PUBLIC_URL: WEB_ORIGIN,
  LOGIN_RATE_LIMIT_PER_IP: '10000',
  LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
  ACCOUNT_TOKEN_RATE_LIMIT_PER_IP: '10000',
  RATE_LIMIT_MAX: '100000',
  // P38C-L2: the browser suites preview many times as one user (the concurrency cap stays 1).
  PREVIEW_RATE_LIMIT_MAX: '1000',
  // As in production: the API trusts exactly one hop, the web app's forwarder, which sends at
  // most one validated address (none here: no edge proxy in front of the test web server).
  TRUST_PROXY_HOPS: '1',
  // Batch 2.11: synthetic documents only, in the API's in-memory test store (never production).
  DOCUMENT_STORAGE: 'memory',
  DOCUMENT_UPLOAD_RATE_LIMIT: '1000',
};
