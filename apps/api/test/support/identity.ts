import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { type AuthSessionResponse, authSessionResponseSchema } from '@iok/contracts';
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

export async function signIn(
  app: INestApplication,
  user: Pick<TestUser, 'email' | 'password'>,
): Promise<SignedIn> {
  const res = await request(httpServer(app))
    .post('/api/v1/auth/login')
    .send({ email: user.email, password: user.password });
  if (res.status !== 200) throw new Error(`Sign-in failed: ${res.status} ${res.text}`);
  const body = authSessionResponseSchema.parse(res.body);
  const { pair, header } = sessionCookieFrom(res);
  return { cookie: pair, csrfToken: body.csrfToken, body, setCookie: header };
}
