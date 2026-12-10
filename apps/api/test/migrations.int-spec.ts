import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';

/** Verifies the committed migrations were applied by `prisma migrate deploy`. */
describe('database migrations', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('records the baseline migration as applied', async () => {
    const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`;

    expect(rows.map((r) => r.migration_name)).toEqual(
      expect.arrayContaining([
        '20261103000000_enable_citext',
        '20261103120000_audit_events',
        '20261103180000_identity_sessions',
      ]),
    );
  });

  it('creates the audit table with its indexes, constraints and append-only triggers', async () => {
    const indexes = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE tablename = 'audit_events' ORDER BY indexname`;
    expect(indexes.map((i) => i.indexname)).toEqual([
      'audit_events_action_idx',
      // Batch 4.2: the DEVICE actor foreign key's index.
      'audit_events_actor_device_idx',
      'audit_events_actor_user_idx',
      'audit_events_correlation_idx',
      'audit_events_occurred_at_idx',
      'audit_events_pkey',
      'audit_events_subject_idx',
    ]);

    const checks = await prisma.$queryRaw<{ conname: string }[]>`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'audit_events'::regclass AND contype = 'c' ORDER BY conname`;
    expect(checks.map((c) => c.conname)).toEqual([
      'audit_events_action_format_check',
      'audit_events_actor_check',
      'audit_events_details_check',
      'audit_events_subject_check',
    ]);
    // Phase 4, Batch 4.2: the staged DEVICE refusal (Batch 4.1) is replaced by a foreign key to
    // the registered kiosk device.
    const foreignKeys = await prisma.$queryRaw<{ conname: string }[]>`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'audit_events'::regclass AND contype = 'f' ORDER BY conname`;
    expect(foreignKeys.map((c) => c.conname)).toEqual(['audit_events_actor_device_id_fkey']);

    const triggers = await prisma.$queryRaw<{ tgname: string; tgenabled: string }[]>`
      SELECT tgname, tgenabled::text AS tgenabled FROM pg_trigger
      WHERE tgrelid = 'audit_events'::regclass AND NOT tgisinternal ORDER BY tgname`;
    expect(triggers).toEqual([
      { tgname: 'audit_events_no_truncate', tgenabled: 'O' },
      { tgname: 'audit_events_no_update_delete', tgenabled: 'O' },
      // Batch 4.6-min B: stamps the writing transaction (created_xid) for the commit-time checks.
      { tgname: 'audit_events_xid_stamp', tgenabled: 'O' },
    ]);
  });

  describe('identity tables', () => {
    async function insertUser(email: string) {
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO users (id, email, display_name) VALUES (${id}::uuid, ${email}, 'Constraint Test')`;
      return id;
    }

    it('creates the expected constraints and indexes', async () => {
      const checks = await prisma.$queryRaw<{ conname: string }[]>`
        SELECT conname FROM pg_constraint
        WHERE conrelid IN ('users'::regclass, 'password_credentials'::regclass, 'sessions'::regclass)
          AND contype IN ('c', 'f', 'u')
        ORDER BY conname`;
      expect(checks.map((c) => c.conname)).toEqual(
        expect.arrayContaining([
          'password_credentials_hash_check',
          'password_credentials_user_id_fkey',
          'sessions_expiry_check',
          'sessions_revocation_check',
          'sessions_token_hash_check',
          'sessions_user_id_fkey',
          'users_display_name_check',
          'users_email_check',
          'users_failed_login_count_check',
          'users_version_check',
        ]),
      );
      const indexes = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE tablename IN ('users', 'sessions') ORDER BY indexname`;
      expect(indexes.map((i) => i.indexname)).toEqual(
        expect.arrayContaining([
          'users_email_key',
          'sessions_token_hash_key',
          'sessions_user_active_idx',
          'sessions_absolute_expires_idx',
        ]),
      );
    });

    it('enforces case-insensitive unique emails', async () => {
      const local = `case.${randomUUID()}`;
      await insertUser(`${local}@example.test`);
      await expect(insertUser(`${local.toUpperCase()}@EXAMPLE.TEST`)).rejects.toThrow(
        /users_email_key|unique/i,
      );
    });

    it('rejects malformed users', async () => {
      await expect(insertUser('no-at-sign')).rejects.toThrow(/users_email_check/);
      const id = randomUUID();
      await expect(
        prisma.$executeRaw`INSERT INTO users (id, email, display_name, failed_login_count)
          VALUES (${id}::uuid, ${`neg.${id}@example.test`}, 'x', -1)`,
      ).rejects.toThrow(/users_failed_login_count_check/);
    });

    it('stores only Argon2id hashes', async () => {
      const userId = await insertUser(`hash.${randomUUID()}@example.test`);
      await expect(
        prisma.$executeRaw`INSERT INTO password_credentials (user_id, password_hash, changed_at)
          VALUES (${userId}::uuid, 'plaintext-password', now())`,
      ).rejects.toThrow(/password_credentials_hash_check/);
    });

    it('rejects malformed sessions', async () => {
      const userId = await insertUser(`session.${randomUUID()}@example.test`);
      const insertSession = (hashBytes: number, idleHours: number, revoked: boolean) =>
        prisma.$executeRaw`INSERT INTO sessions
          (id, user_id, token_hash, created_at, last_seen_at, idle_expires_at, absolute_expires_at,
           revoked_at, revoked_reason)
          VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${new Uint8Array(hashBytes)},
            now(), now(), now() + make_interval(hours => ${idleHours}::int),
            now() + interval '12 hours',
            ${revoked ? new Date() : null}::timestamptz, NULL)`;
      await expect(insertSession(16, 1, false)).rejects.toThrow(/sessions_token_hash_check/);
      await expect(insertSession(32, 13, false)).rejects.toThrow(/sessions_expiry_check/);
      await expect(insertSession(32, 1, true)).rejects.toThrow(/sessions_revocation_check/);
    });
  });

  describe('invitation and password-reset tables', () => {
    async function insertUser(email: string) {
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO users (id, email, display_name, status) VALUES
          (${id}::uuid, ${email}, 'Constraint Test', 'INVITED')`;
      return id;
    }
    const insertInvitation = (
      userId: string,
      options: {
        hashBytes?: number;
        status?: string;
        purpose?: string;
        inviter?: string | null;
      } = {},
    ) =>
      prisma.$executeRaw`INSERT INTO invitations
        (id, user_id, purpose, token_hash, status, created_at, expires_at, invited_by_id)
        VALUES (${randomUUID()}::uuid, ${userId}::uuid,
          ${options.purpose ?? 'BOOTSTRAP_OWNER'}::invitation_purpose,
          ${new Uint8Array(randomBytes(options.hashBytes ?? 32))},
          ${options.status ?? 'PENDING'}::invitation_status, now(), now() + interval '1 hour',
          ${options.inviter ?? null}::uuid)`;

    it('enforces hash length, status consistency, inviter presence and one pending invitation', async () => {
      const userId = await insertUser(`inv.${randomUUID()}@example.test`);
      await expect(insertInvitation(userId, { hashBytes: 43 })).rejects.toThrow(
        /invitations_token_hash_check/,
      );
      await expect(insertInvitation(userId, { status: 'ACCEPTED' })).rejects.toThrow(
        /invitations_status_check/,
      );
      await expect(insertInvitation(userId, { purpose: 'INVITE' })).rejects.toThrow(
        /invitations_inviter_check/,
      );
      await insertInvitation(userId);
      await expect(insertInvitation(userId)).rejects.toThrow(
        /invitations_one_pending_per_user_idx/,
      );
    });

    it('never deletes invitation or reset history, and activates users.manage', async () => {
      const userId = await insertUser(`inv.${randomUUID()}@example.test`);
      await insertInvitation(userId);
      await expect(
        prisma.$executeRaw`DELETE FROM invitations WHERE user_id = ${userId}::uuid`,
      ).rejects.toThrow(/never deleted/);
      const triggers = await prisma.$queryRaw<{ tgname: string }[]>`
        SELECT tgname FROM pg_trigger WHERE tgname LIKE '%no_delete' AND NOT tgisinternal
          AND tgrelid IN ('invitations'::regclass, 'invitation_roles'::regclass,
                          'password_reset_tokens'::regclass)
        ORDER BY tgname`;
      expect(triggers.map((t) => t.tgname)).toEqual([
        'invitation_roles_no_delete',
        'invitations_no_delete',
        'password_reset_tokens_no_delete',
      ]);
      const permission = await prisma.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM permissions WHERE key = 'users.manage'`;
      expect(permission[0]?.status).toBe('ACTIVE');
    });
  });

  it('requires a revocation reason exactly for revoked grants, and activates users.read', async () => {
    const userId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO users (id, email, display_name) VALUES
        (${userId}::uuid, ${`grant.${userId}@example.test`}, 'Constraint Test')`;
    const role = await prisma.$queryRaw<
      { id: string }[]
    >`SELECT id FROM roles WHERE key = 'EMPLOYEE'`;
    const insertGrant = (revoked: boolean, reason: string | null) =>
      prisma.$executeRaw`INSERT INTO user_role_grants
        (id, user_id, role_id, scope_type, valid_from, granted_at, revoked_at, revocation_reason)
        VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${role[0]?.id}::uuid, 'SELF',
          now(), now(), ${revoked ? new Date() : null}::timestamptz,
          ${reason}::grant_revocation_reason)`;
    await expect(insertGrant(true, null)).rejects.toThrow(
      /user_role_grants_revocation_reason_check/,
    );
    await expect(insertGrant(false, 'REVOKED')).rejects.toThrow(
      /user_role_grants_revocation_reason_check/,
    );
    await expect(insertGrant(true, 'ACCOUNT_DEACTIVATED')).resolves.toBe(1);
    const permission = await prisma.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM permissions WHERE key = 'users.read'`;
    expect(permission[0]?.status).toBe('ACTIVE');
  });

  it('enables the citext extension', async () => {
    const rows = await prisma.$queryRaw<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname = 'citext'`;

    expect(rows).toHaveLength(1);
  });

  it('compares citext values case-insensitively', async () => {
    const rows = await prisma.$queryRaw<{ same: boolean }[]>`
      SELECT 'Owner@Example.org'::citext = 'owner@example.org'::citext AS same`;

    expect(rows[0]?.same).toBe(true);
  });
});
