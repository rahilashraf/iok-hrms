import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { mfaChallengeResponseSchema, problemDetailsSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../src/cli/iok-cli.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';
import { NEW_PASSWORD, persistedAnywhere, publicPost } from './support/invitations.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const execFileAsync = promisify(execFile);
const CLI = join(process.cwd(), 'dist/cli/iok-cli.js');
const TOKEN_IN_LINK = /#token=([A-Za-z0-9_-]{43})/;

class Capture {
  text = '';
  constructor(readonly isTTY: boolean) {}
  write(chunk: string) {
    this.text += chunk;
    return true;
  }
}

/** Run the CLI in-process, as an operator at an interactive terminal (unless told otherwise). */
async function cli(env: NodeJS.ProcessEnv, args: readonly string[], tty = true) {
  const stdout = new Capture(tty);
  const stderr = new Capture(false);
  const code = await runCli(args, {
    env: { ...env, NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    stdout,
    stderr,
  });
  const token = TOKEN_IN_LINK.exec(stdout.text)?.[1];
  return { code, stdout: stdout.text, stderr: stderr.text, token };
}

/** Run the built CLI as a separate process (stdout is a pipe, i.e. not a terminal). */
async function spawnCli(env: NodeJS.ProcessEnv, args: readonly string[]) {
  try {
    const { stdout, stderr } = await execFileAsync('node', [CLI, ...args], {
      env: { ...env, NODE_ENV: 'test', LOG_LEVEL: 'debug' },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

const ownerArgs = (email: string, ...extra: string[]) => [
  'bootstrap-owner',
  '--email',
  email,
  '--name',
  'Synthetic Founder',
  '--operator',
  'Synthetic Operator',
  ...extra,
];

describe('first-Owner bootstrap CLI (fresh PostgreSQL database)', () => {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let outDir: string;

  beforeAll(async () => {
    db = await createScratchDatabase('bootstrap');
    app = await startApp(testConfig({ DATABASE_URL: db.url }));
    prisma = app.get(PrismaService);
    outDir = await mkdtemp(join(tmpdir(), 'iok-cli-'));
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
    await rm(outDir, { recursive: true, force: true });
  });

  it('starts from an empty, migrated database with no Owner', async () => {
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.role.count({ where: { kind: 'SYSTEM' } })).toBe(4);
  });

  it('validates arguments and refuses to print the link to a non-terminal', async () => {
    expect((await cli(db.env, [])).code).toBe(EXIT.usage);
    expect((await cli(db.env, ['unknown'])).code).toBe(EXIT.usage);
    expect((await cli(db.env, ['bootstrap-owner', '--email', 'x@example.test'])).code).toBe(
      EXIT.usage,
    );
    expect((await cli(db.env, ownerArgs('not-an-email'))).code).toBe(EXIT.usage);
    expect((await cli(db.env, [...ownerArgs('a@example.test'), '--password', 'x'])).code).toBe(
      EXIT.usage,
    );

    const piped = await spawnCli(db.env, ownerArgs('founder@example.test'));
    expect(piped.code).toBe(EXIT.usage);
    expect(piped.stderr).toMatch(/Refusing to write a one-time activation link/);
    expect(await prisma.user.count()).toBe(0);
  });

  it('refuses an --output path that already exists, creating nothing', async () => {
    const existing = join(outDir, 'existing.txt');
    await writeFile(existing, 'keep');
    const res = await spawnCli(db.env, ownerArgs('founder@example.test', '--output', existing));
    expect(res.code).toBe(EXIT.usage);
    expect(await readFile(existing, 'utf8')).toBe('keep');
    expect(await prisma.invitation.count()).toBe(0);
  });

  let firstToken: string;

  it('the built CLI writes the link to a new owner-only file; nothing secret in output or logs', async () => {
    const file = join(outDir, 'owner-link.txt');
    const res = await spawnCli(db.env, ownerArgs('Founder@Example.test', '--output', file));
    expect(res.code, res.stderr).toBe(EXIT.ok);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const content = await readFile(file, 'utf8');
    firstToken = TOKEN_IN_LINK.exec(content)?.[1] ?? '';
    expect(firstToken).toHaveLength(43);
    expect(content).toMatch(/^Owner activation link \(single use, expires /);
    expect(res.stdout).not.toContain(firstToken);
    expect(res.stderr).not.toContain(firstToken);
    expect(res.stderr).toContain('Bootstrap invitation created.');

    const invitation = await prisma.invitation.findFirstOrThrow({
      include: { user: true, roles: { include: { role: true } } },
    });
    expect(invitation).toMatchObject({
      purpose: 'BOOTSTRAP_OWNER',
      status: 'PENDING',
      invitedById: null,
    });
    expect(invitation.user).toMatchObject({
      email: 'founder@example.test',
      status: 'INVITED',
      credentialState: 'NONE',
    });
    expect(invitation.roles.map((r) => [r.role.key, r.scopeType])).toEqual([
      ['OWNER', 'ORGANIZATION'],
    ]);
    const audit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'identity.bootstrap.owner_invited' },
    });
    expect(audit).toMatchObject({
      actorType: 'CLI',
      actorLabel: 'bootstrap-owner by Synthetic Operator',
      source: 'CLI',
      subjectId: invitation.userId,
    });
    expect(await persistedAnywhere(app, firstToken)).toBe(false);
  });

  it('is idempotent: a second run while the invitation is pending changes nothing', async () => {
    const again = await cli(db.env, ownerArgs('founder@example.test'));
    expect(again.code).toBe(EXIT.invitationPending);
    expect(again.stdout).toBe('');
    expect(await prisma.invitation.count()).toBe(1);
  });

  let ownerToken: string;

  it('--reissue replaces the pending link (interactive terminal output)', async () => {
    const res = await cli(db.env, ownerArgs('founder@example.test', '--reissue'));
    expect(res.code, res.stderr).toBe(EXIT.ok);
    ownerToken = res.token ?? '';
    expect(ownerToken).toHaveLength(43);
    expect(ownerToken).not.toBe(firstToken);
    // Logs (stderr) never carry the link.
    expect(res.stderr).not.toContain(ownerToken);
    expect(await prisma.invitation.count({ where: { status: 'PENDING' } })).toBe(1);
    expect(await prisma.invitation.count({ where: { status: 'SUPERSEDED' } })).toBe(1);
    const old = await publicPost(app, '/activation/verify', { token: firstToken });
    expect(problemDetailsSchema.parse(old.body).code).toBe('INVALID_TOKEN');
  });

  it('refuses to convert an existing account', async () => {
    const res = await cli(db.env, ownerArgs('founder@example.test', '--reissue'));
    expect(res.code).toBe(EXIT.ok); // same INVITED account: allowed
    ownerToken = res.token ?? '';
    await createTestUser(app, { email: 'someone@example.test' });
    const refused = await cli(db.env, ownerArgs('someone@example.test', '--reissue'));
    expect(refused.code).toBe(EXIT.accountExists);
    // The refused run rolled back: the pending Founder invitation still works.
    await publicPost(app, '/activation/verify', { token: ownerToken }).expect(200);
  });

  it('refuses a pending account that is linked to a Person (B13-6/B13-8, re-review Low-1)', async () => {
    // A pending (INVITED) account with no pending invitation, linked to a Person on record.
    const pending = await createTestUser(app, {
      email: 'linked.pending@example.test',
      status: 'INVITED',
      withCredential: false,
    });
    const personId = '0193c000-0000-7000-8000-00000000b138';
    await prisma.$executeRaw`
      INSERT INTO persons (id, legal_given_names, legal_family_name, name_key, age_category, updated_at)
      VALUES (${personId}::uuid, 'Amina', 'Bootstrap', 'amina|bootstrap', 'KNOWN_ADULT', now())`;
    await prisma.$executeRaw`UPDATE users SET person_id = ${personId}::uuid WHERE id = ${pending.id}::uuid`;
    const before = await prisma.invitation.count();
    const refused = await cli(db.env, ownerArgs('linked.pending@example.test', '--reissue'));
    expect(refused.code).toBe(EXIT.accountExists);
    expect(refused.token).toBeUndefined();
    expect(refused.stdout).not.toMatch(/#token=/);
    // Nothing was issued for it, and the Founder's pending invitation still works.
    expect(await prisma.invitation.count()).toBe(before);
    expect(await prisma.invitation.count({ where: { userId: pending.id } })).toBe(0);
    await publicPost(app, '/activation/verify', { token: ownerToken }).expect(200);
    // Bootstrap privileges are unchanged: unlinking it makes it eligible again (not run here).
    await prisma.$executeRaw`UPDATE users SET person_id = NULL WHERE id = ${pending.id}::uuid`;
  });

  it('the Owner activates through the normal flow, then signs in normally', async () => {
    await publicPost(app, '/activation/complete', {
      token: ownerToken,
      password: NEW_PASSWORD,
    }).expect(200);
    const owner = await prisma.user.findUniqueOrThrow({
      where: { email: 'founder@example.test' },
      include: { roleGrants: { include: { role: true } } },
    });
    expect(owner).toMatchObject({ status: 'ACTIVE', credentialState: 'PASSWORD_SET' });
    expect(owner.roleGrants.map((g) => [g.role.key, g.scopeType, g.grantedById])).toEqual([
      ['OWNER', 'ORGANIZATION', null],
    ]);
    const grantAudit = await prisma.auditEvent.findFirstOrThrow({
      where: { action: 'access.grant.created', subjectId: owner.id },
    });
    expect(grantAudit).toMatchObject({ actorType: 'CLI', actorLabel: 'bootstrap-owner' });
    // First sign-in: the Owner role requires MFA, so the password yields only an
    // enrollment-only challenge, never a session (Batch 6b).
    const first = await publicPost(app, '/auth/login', {
      email: 'founder@example.test',
      password: NEW_PASSWORD,
    });
    expect(first.status).toBe(202);
    expect(mfaChallengeResponseSchema.parse(first.body).mfaChallenge.purpose).toBe('ENROLL');
    expect(first.headers['set-cookie']).toBeUndefined();
    // The helper completes that enrollment through the real endpoints, then signs in.
    const session = await signIn(app, { email: 'founder@example.test', password: NEW_PASSWORD });
    expect(session.body.mfa).toEqual({ required: true, enrolled: true, verified: true });
    expect(session.body.user.email).toBe('founder@example.test');
  });

  it('refuses once an Owner exists, with a clear message and exit code, and audits it', async () => {
    const res = await cli(db.env, ownerArgs('second@example.test'));
    expect(res.code).toBe(EXIT.alreadyInitialized);
    expect(res.stderr).toMatch(/An active Owner already exists/);
    const reissue = await cli(db.env, ownerArgs('second@example.test', '--reissue'));
    expect(reissue.code).toBe(EXIT.alreadyInitialized);
    expect(await prisma.user.count({ where: { email: 'second@example.test' } })).toBe(0);
    expect(
      await prisma.auditEvent.count({
        where: {
          action: 'identity.bootstrap.refused',
          outcome: 'DENIED',
          details: { path: ['reason'], equals: 'already_initialized' },
        },
      }),
    ).toBe(2);
  });

  it('reports configuration errors by variable name only', async () => {
    const res = await cli({ ...db.env, DATABASE_URL: 'not a url' }, ownerArgs('x@example.test'));
    expect(res.code).toBe(EXIT.usage);
    expect(res.stderr).toContain('DATABASE_URL');
    expect(res.stderr).not.toContain('not a url');
  });
});

describe('bootstrap races (fresh PostgreSQL database)', () => {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    db = await createScratchDatabase('bootrace');
    app = await startApp(testConfig({ DATABASE_URL: db.url }));
    prisma = app.get(PrismaService);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it('simultaneous bootstrap runs: exactly one invitation is created', async () => {
    const runs = await Promise.all([
      cli(db.env, ownerArgs('one@example.test')),
      cli(db.env, ownerArgs('two@example.test')),
      cli(db.env, ownerArgs('three@example.test')),
    ]);
    expect(runs.map((r) => r.code).sort()).toEqual([
      EXIT.ok,
      EXIT.invitationPending,
      EXIT.invitationPending,
    ]);
    expect(await prisma.invitation.count({ where: { status: 'PENDING' } })).toBe(1);
  });

  it('a bootstrap invitation is void once another Owner is active', async () => {
    const pending = await cli(db.env, ownerArgs('late@example.test', '--reissue'));
    expect(pending.code).toBe(EXIT.ok);
    // An Owner appears by other means (synthetic fixture) before the link is used.
    const owner = await createTestUser(app);
    await grantRole(app, owner.id, 'OWNER');

    const res = await publicPost(app, '/activation/complete', {
      token: pending.token ?? '',
      password: NEW_PASSWORD,
    });
    expect(problemDetailsSchema.parse(res.body).code).toBe('INVALID_TOKEN');
    const invitation = await prisma.invitation.findFirstOrThrow({
      where: { purpose: 'BOOTSTRAP_OWNER', user: { email: 'late@example.test' } },
      include: { user: true },
    });
    expect(invitation).toMatchObject({ status: 'REVOKED', revocationReason: 'owner_exists' });
    expect(invitation.user.status).toBe('INVITED');
    expect(await prisma.userRoleGrant.count({ where: { userId: invitation.userId } })).toBe(0);
  });
});
