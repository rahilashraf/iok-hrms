import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  type AuthSessionResponse,
  authSessionResponseSchema,
  challengeEnrollmentConfirmedResponseSchema,
  mfaChallengeResponseSchema,
  mfaEnrollmentSetupSchema,
} from '@iok/contracts';
import { Secret } from 'otpauth';
import { timeStep, totpAt } from '../../src/auth/mfa/totp.js';
import { Clock } from '../../src/common/clock.js';
import request from 'supertest';
import { PasswordHasher } from '../../src/auth/password/password-hasher.js';
import type { CredentialState, UserStatus } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { httpServer } from '../helpers.js';

/**
 * Synthetic identities for integration tests only. Users are inserted directly into the
 * guarded *_test database; there is deliberately no production account-creation path in
 * this batch (invitations and bootstrap arrive in Batch 5).
 */

// Assembled at runtime so secret scanners do not flag synthetic fixtures.
export const TEST_PASSWORD = ['Synthetic', 'Lantern', 'Orchard', '4821'].join('-');
export const OTHER_PASSWORD = ['Quiet', 'Harbour', 'Compass', '7316'].join('-');
/** A wrong password for negative tests. */
export const WRONG_PASSWORD = ['Not', 'The', 'Password', '99'].join('-');

export interface TestUser {
  readonly id: string;
  readonly email: string;
  readonly password: string;
}

export async function createTestUser(
  app: INestApplication,
  options: {
    email?: string;
    password?: string;
    displayName?: string;
    status?: UserStatus;
    credentialState?: CredentialState;
    withCredential?: boolean;
    passwordHash?: string;
    /**
     * Decision B13-8 provenance of the fixture's password. Fixtures inserted directly stand for
     * accounts already established through a trusted link (true by default, so direct-SQL
     * fixtures of linked accounts stay valid under the database CHECK). Tests of untrusted
     * credentials create them through the real API (an Administrator's invitation or reset),
     * or pass false.
     */
    credentialTrusted?: boolean;
  } = {},
): Promise<TestUser> {
  const prisma = app.get(PrismaService);
  const hasher = app.get(PasswordHasher);
  const email = options.email ?? `user.${randomUUID()}@example.test`;
  const password = options.password ?? TEST_PASSWORD;
  const withCredential = options.withCredential ?? true;

  const user = await prisma.user.create({
    data: {
      email,
      displayName: options.displayName ?? 'Synthetic Test User',
      status: options.status ?? 'ACTIVE',
      credentialState: options.credentialState ?? (withCredential ? 'PASSWORD_SET' : 'NONE'),
      credentialTrusted: options.credentialTrusted ?? withCredential,
      ...(withCredential
        ? {
            passwordCredential: {
              create: {
                passwordHash: options.passwordHash ?? (await hasher.hash(password)),
                changedAt: new Date(),
              },
            },
          }
        : {}),
    },
    select: { id: true },
  });
  return { id: user.id, email, password };
}

export interface SignedIn {
  /** `name=value` pair for the Cookie request header. */
  readonly cookie: string;
  readonly csrfToken: string;
  readonly body: AuthSessionResponse;
  readonly setCookie: string;
}

/** Session cookie pair from a response's Set-Cookie header. */
export function sessionCookieFrom(res: request.Response): { pair: string; header: string } {
  const header = ([] as string[])
    .concat((res.headers['set-cookie'] as string[] | string | undefined) ?? [])
    .find((value) => /^(__Host-)?iok_session=/.test(value));
  if (!header) throw new Error('No session cookie in response');
  return { pair: header.split(';')[0] ?? '', header };
}

/**
 * A synthetic user's authenticator, as the test "phone" holds it: the TOTP secret from
 * enrollment, the last time step it used, and unused recovery codes.
 */
export interface TestAuthenticator {
  readonly secret: Uint8Array;
  lastStep: number;
  recoveryCodes: string[];
}

/** Authenticators of synthetic users enrolled through the API in this test process. */
export const authenticators = new Map<string, TestAuthenticator>();

/** The current code for a test authenticator, or null if this step was already used. */
export function nextCode(app: INestApplication, email: string): string | null {
  const device = authenticators.get(email.toLowerCase());
  if (!device) throw new Error(`No test authenticator enrolled for ${email}`);
  const now = app.get(Clock).nowMs();
  if (timeStep(now) <= device.lastStep) return null;
  device.lastStep = timeStep(now);
  return totpAt(device.secret, now);
}

/**
 * Sign in through the real HTTP flow. Accounts that require MFA get a 202 challenge: an
 * ENROLL challenge is completed by enrolling a new test authenticator (start, compute the
 * code from the returned secret, confirm); a VERIFY challenge with the stored authenticator
 * (or, if its code for this 30-second step was already used, a recovery code).
 */
export async function signIn(
  app: INestApplication,
  user: Pick<TestUser, 'email' | 'password'>,
): Promise<SignedIn> {
  const server = httpServer(app);
  const res = await request(server)
    .post('/api/v1/auth/login')
    .send({ email: user.email, password: user.password });
  if (res.status === 202) return completeMfa(app, user.email, res);
  if (res.status !== 200) throw new Error(`Sign-in failed: ${res.status} ${res.text}`);
  const body = authSessionResponseSchema.parse(res.body);
  const { pair, header } = sessionCookieFrom(res);
  return { cookie: pair, csrfToken: body.csrfToken, body, setCookie: header };
}

async function completeMfa(
  app: INestApplication,
  email: string,
  login: request.Response,
): Promise<SignedIn> {
  const server = httpServer(app);
  const { token, purpose } = mfaChallengeResponseSchema.parse(login.body).mfaChallenge;
  let res: request.Response;
  if (purpose === 'ENROLL') {
    const setupRes = await request(server)
      .post('/api/v1/auth/mfa/challenge/enrollment')
      .send({ challengeToken: token });
    if (setupRes.status !== 200) throw new Error(`Enrollment failed: ${setupRes.text}`);
    const setup = mfaEnrollmentSetupSchema.parse(setupRes.body);
    const secret = new Uint8Array(Secret.fromBase32(setup.secret).buffer);
    const now = app.get(Clock).nowMs();
    res = await request(server)
      .post('/api/v1/auth/mfa/challenge/enrollment/confirm')
      .send({ challengeToken: token, code: totpAt(secret, now) });
    if (res.status !== 200) throw new Error(`Enrollment confirm failed: ${res.text}`);
    const confirmed = challengeEnrollmentConfirmedResponseSchema.parse(res.body);
    authenticators.set(email.toLowerCase(), {
      secret,
      lastStep: timeStep(now),
      recoveryCodes: [...confirmed.recoveryCodes],
    });
  } else {
    const code = nextCode(app, email);
    const device = authenticators.get(email.toLowerCase());
    res = code
      ? await request(server)
          .post('/api/v1/auth/mfa/challenge/verify')
          .send({ challengeToken: token, code })
      : await request(server)
          .post('/api/v1/auth/mfa/challenge/recover')
          .send({ challengeToken: token, recoveryCode: device?.recoveryCodes.shift() });
    if (res.status !== 200) throw new Error(`MFA verification failed: ${res.text}`);
  }
  const body = authSessionResponseSchema.parse(
    Object.fromEntries(Object.entries(res.body as object).filter(([k]) => k !== 'recoveryCodes')),
  );
  const { pair, header } = sessionCookieFrom(res);
  return { cookie: pair, csrfToken: body.csrfToken, body, setCookie: header };
}
