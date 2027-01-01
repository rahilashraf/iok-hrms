import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  AUDIT_ACTIONS,
  legalEmployerListResponseSchema,
  legalEmployerSchema,
  organizationReferenceResponseSchema,
  organizationSchema,
  positionListResponseSchema,
  positionSchema,
  problemDetailsSchema,
  programDetailSchema,
  programListResponseSchema,
  programSchema,
  programWorkLocationListResponseSchema,
  programWorkLocationSchema,
  workLocationDetailSchema,
  workLocationListResponseSchema,
  workLocationSchema,
} from '@iok/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { httpServer, startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, grantRole } from './support/access.js';
import { createTestUser, signIn } from './support/identity.js';

const SEEDED_NAME = 'Institute of Knowledge Foundation';

/**
 * Phase 2, Batch 2.1: organization and program structure. All data is synthetic.
 * Owners and Admins manage ordinary structure; only Owners change the protected legal names;
 * the time zone, singleton and employer status have no route; the database refuses direct
 * changes to protected columns, deletions and invalid links.
 */
describe('organization and program structure (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Actor;
  let admin: Actor;
  let employee: Actor;
  let payroll: Actor;

  beforeAll(async () => {
    app = await startApp(
      testConfig({ LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000', LOGIN_RATE_LIMIT_PER_IP: '10000' }),
    );
    prisma = app.get(PrismaService);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner');
    admin = await actorWith(app, ['ADMIN'], 'Synthetic Admin');
    employee = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee');
    payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Synthetic Payroll');
  });

  afterAll(async () => {
    await app.close();
  });

  type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
  const agent = (method: Method) => {
    const client = request(httpServer(app));
    return client[method].bind(client);
  };
  const call = (actor: Actor, method: Method, path: string, body?: object) => {
    const req = agent(method)(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken);
    return body === undefined ? req : req.send(body);
  };

  function problem(res: request.Response, status: number, code: string) {
    expect({ status: res.status, body: res.text.slice(0, 300) }).toMatchObject({ status });
    const body = problemDetailsSchema.parse(JSON.parse(res.text));
    expect(body.code).toBe(code);
    return body;
  }

  const unique = (base: string) => `${base} ${randomUUID().slice(0, 8)}`;
  const uniqueCode = () => `C-${randomUUID().slice(0, 8)}`;

  async function auditFor(action: string, subjectId?: string) {
    return prisma.auditEvent.findMany({
      where: { action, ...(subjectId ? { subjectId } : {}) },
      orderBy: { occurredAt: 'desc' },
    });
  }

  async function createProgram(actor: Actor = admin, body: Record<string, unknown> = {}) {
    const res = await call(actor, 'post', '/organization/programs', {
      name: unique('Synthetic Program'),
      ...body,
    });
    expect(res.status).toBe(201);
    return programSchema.parse(res.body);
  }

  async function createLocation(actor: Actor = admin, body: Record<string, unknown> = {}) {
    const res = await call(actor, 'post', '/organization/work-locations', {
      name: unique('Synthetic Site'),
      ...body,
    });
    expect(res.status).toBe(201);
    return workLocationSchema.parse(res.body);
  }

  async function organization() {
    return organizationSchema.parse((await call(admin, 'get', '/organization').expect(200)).body);
  }

  async function employer() {
    const res = await call(admin, 'get', '/organization/legal-employers').expect(200);
    const list = legalEmployerListResponseSchema.parse(res.body).legalEmployers;
    expect(list).toHaveLength(1);
    return list[0]!;
  }

  // -------------------------------------------------------------------------
  describe('organization singleton and seed', () => {
    it('has exactly one organization and one legal employer, both Institute of Knowledge Foundation', async () => {
      expect(await prisma.organization.count()).toBe(1);
      expect(await prisma.legalEmployer.count()).toBe(1);
      const org = await organization();
      expect(org).toMatchObject({
        legalName: SEEDED_NAME,
        shortName: 'IOK',
        timezone: 'America/Toronto',
      });
      expect((await employer()).legalName).toBe(SEEDED_NAME);
    });

    it('is readable by Owner and Admin, and refused to Employee and Payroll Staff', async () => {
      await call(owner, 'get', '/organization').expect(200);
      problem(await call(employee, 'get', '/organization'), 403, 'FORBIDDEN');
      problem(await call(payroll, 'get', '/organization'), 403, 'FORBIDDEN');
      problem(await call(employee, 'get', '/organization/legal-employers'), 403, 'FORBIDDEN');
      problem(
        await call(payroll, 'patch', '/organization', { version: 1, displayName: 'X Org' }),
        403,
        'FORBIDDEN',
      );
    });

    it('lets Admin change the ordinary display and short names, versioned and audited', async () => {
      const before = await organization();
      const res = await call(admin, 'patch', '/organization', {
        version: before.version,
        displayName: 'Institute of Knowledge Foundation (Synthetic)',
        shortName: 'IOK-S',
      }).expect(200);
      const after = organizationSchema.parse(res.body);
      expect(after).toMatchObject({ version: before.version + 1, legalName: before.legalName });
      const [event] = await auditFor('organization.updated', after.id);
      expect(event).toMatchObject({
        actorUserId: admin.user.id,
        details: { changedFields: ['displayName', 'shortName'] },
      });
      // Stale version.
      problem(
        await call(admin, 'patch', '/organization', {
          version: before.version,
          displayName: 'Other Name',
        }),
        409,
        'CONFLICT',
      );
      // Restore for the rest of the suite.
      await call(admin, 'patch', '/organization', {
        version: after.version,
        displayName: SEEDED_NAME,
        shortName: 'IOK',
      }).expect(200);
    });

    it('rejects protected fields on the ordinary route (strict schema), for Owner and Admin alike', async () => {
      const { version } = await organization();
      for (const actor of [admin, owner]) {
        for (const field of [
          { legalName: 'Renamed Foundation' },
          { timezone: 'Europe/London' },
          { singleton: false },
          { id: randomUUID() },
        ]) {
          problem(
            await call(actor, 'patch', '/organization', { version, ...field }),
            400,
            'VALIDATION_FAILED',
          );
        }
      }
      expect((await organization()).legalName).toBe(SEEDED_NAME);
    });

    it('has no route to create, delete or change the time zone of the organization', async () => {
      problem(await call(owner, 'post', '/organization', {}), 404, 'ROUTE_NOT_FOUND');
      problem(await call(owner, 'delete', '/organization'), 404, 'ROUTE_NOT_FOUND');
      problem(await call(owner, 'put', '/organization/timezone', {}), 404, 'ROUTE_NOT_FOUND');
    });
  });

  // -------------------------------------------------------------------------
  describe('protected legal identity (Owner only)', () => {
    const change = (actor: Actor, path: string, body: object) => call(actor, 'put', path, body);

    it('refuses Admin, Employee and Payroll Staff on both identity routes, audited', async () => {
      const org = await organization();
      const emp = await employer();
      const body = (version: number) => ({
        version,
        legalName: 'Renamed Foundation',
        confirmLegalName: 'Renamed Foundation',
        reason: 'Synthetic legal rename attempt',
      });
      for (const actor of [admin, employee, payroll]) {
        problem(await change(actor, '/organization/identity', body(org.version)), 403, 'FORBIDDEN');
        problem(
          await change(
            actor,
            `/organization/legal-employers/${emp.id}/identity`,
            body(emp.version),
          ),
          403,
          'FORBIDDEN',
        );
      }
      const denied = await prisma.auditEvent.findMany({
        where: { action: 'access.denied', actorUserId: admin.user.id },
      });
      expect(denied.length).toBeGreaterThan(0);
      expect((await organization()).legalName).toBe(SEEDED_NAME);
      expect((await employer()).legalName).toBe(SEEDED_NAME);
    });

    it('validates the typed confirmation, the reason and the version', async () => {
      const org = await organization();
      const base = {
        version: org.version,
        legalName: 'Synthetic Renamed Foundation',
        confirmLegalName: 'Synthetic Renamed Foundation',
        reason: 'Registered legal name change (synthetic)',
      };
      problem(
        await change(owner, '/organization/identity', {
          ...base,
          confirmLegalName: 'Synthetic Renamed Foundatio',
        }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await change(owner, '/organization/identity', { ...base, reason: undefined }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await change(owner, '/organization/identity', { ...base, reason: 'short' }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await change(owner, '/organization/identity', { ...base, extra: true }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await change(owner, '/organization/identity', { ...base, version: org.version + 5 }),
        409,
        'CONFLICT',
      );
      problem(
        await change(owner, '/organization/identity', {
          ...base,
          legalName: SEEDED_NAME,
          confirmLegalName: SEEDED_NAME,
        }),
        409,
        'CONFLICT',
      );
    });

    it('lets an Owner change the organization legal name with a reason, audited old → new', async () => {
      const org = await organization();
      const renamed = 'Synthetic Renamed Foundation';
      const res = await change(owner, '/organization/identity', {
        version: org.version,
        legalName: renamed,
        confirmLegalName: renamed,
        reason: 'Registered legal name change (synthetic)',
      }).expect(200);
      expect(organizationSchema.parse(res.body)).toMatchObject({
        legalName: renamed,
        version: org.version + 1,
      });
      const [event] = await auditFor('organization.identity_changed', org.id);
      expect(event).toMatchObject({
        actorUserId: owner.user.id,
        outcome: 'SUCCESS',
        reason: 'Registered legal name change (synthetic)',
        details: { field: 'legalName', previous: SEEDED_NAME, next: renamed },
      });
      // Restore through the same workflow.
      await change(owner, '/organization/identity', {
        version: org.version + 1,
        legalName: SEEDED_NAME,
        confirmLegalName: SEEDED_NAME,
        reason: 'Restore the registered legal name (synthetic)',
      }).expect(200);
      expect((await organization()).legalName).toBe(SEEDED_NAME);
    });

    it('lets an Owner change the legal employer legal name; Admin edits only the operating name', async () => {
      const emp = await employer();
      // Admin: operating name only, with a reason.
      problem(
        await call(admin, 'patch', `/organization/legal-employers/${emp.id}`, {
          version: emp.version,
          operatingName: 'IOK',
        }),
        400,
        'VALIDATION_FAILED',
      );
      for (const field of [{ legalName: 'Other Employer' }, { status: 'INACTIVE' }]) {
        problem(
          await call(admin, 'patch', `/organization/legal-employers/${emp.id}`, {
            version: emp.version,
            operatingName: 'IOK',
            reason: 'Synthetic',
            ...field,
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      const updated = legalEmployerSchema.parse(
        (
          await call(admin, 'patch', `/organization/legal-employers/${emp.id}`, {
            version: emp.version,
            operatingName: unique('IOK operating name'),
            reason: 'Display the operating name',
          }).expect(200)
        ).body,
      );
      expect(updated).toMatchObject({
        legalName: SEEDED_NAME,
        status: 'ACTIVE',
        version: emp.version + 1,
      });
      expect((await auditFor('organization.legal_employer.updated', emp.id))[0]).toMatchObject({
        reason: 'Display the operating name',
        details: { changedFields: ['operatingName'] },
      });

      const renamed = 'Synthetic Employer Legal Name';
      const res = await call(owner, 'put', `/organization/legal-employers/${emp.id}/identity`, {
        version: updated.version,
        legalName: renamed,
        confirmLegalName: renamed,
        reason: 'Registered employer name change (synthetic)',
      }).expect(200);
      expect(legalEmployerSchema.parse(res.body).legalName).toBe(renamed);
      expect(
        (await auditFor('organization.legal_employer.identity_changed', emp.id))[0],
      ).toMatchObject({
        details: { field: 'legalName', previous: SEEDED_NAME, next: renamed },
      });
      await call(owner, 'put', `/organization/legal-employers/${emp.id}/identity`, {
        version: updated.version + 1,
        legalName: SEEDED_NAME,
        confirmLegalName: SEEDED_NAME,
        reason: 'Restore the registered employer name (synthetic)',
      }).expect(200);
      problem(
        await call(owner, 'put', `/organization/legal-employers/${randomUUID()}/identity`, {
          version: 1,
          legalName: renamed,
          confirmLegalName: renamed,
          reason: 'Unknown employer (synthetic)',
        }),
        404,
        'NOT_FOUND',
      );
      problem(
        await call(owner, 'post', '/organization/legal-employers', {}),
        404,
        'ROUTE_NOT_FOUND',
      );
      problem(
        await call(owner, 'post', `/organization/legal-employers/${emp.id}/deactivate`, {}),
        404,
        'ROUTE_NOT_FOUND',
      );
    });

    it('cannot be given to ADMIN or a custom role (non-delegable)', async () => {
      // Through the API: custom roles may not contain non-delegable permissions.
      problem(
        await call(owner, 'post', '/access/roles', {
          name: unique('Identity Role'),
          permissionKeys: ['organization.manage_identity'],
          grantableScopes: ['ORGANIZATION'],
        }),
        403,
        'FORBIDDEN',
      );
      // Directly in the database: refused for ADMIN and for any custom role.
      const adminRole = await prisma.role.findUniqueOrThrow({ where: { key: 'ADMIN' } });
      await expect(
        prisma.$executeRaw`
          INSERT INTO role_permissions (role_id, permission_key)
          VALUES (${adminRole.id}::uuid, 'organization.manage_identity')`,
      ).rejects.toThrow();
      const custom = await prisma.role.create({
        data: { name: unique('Custom'), kind: 'CUSTOM', grantableScopes: ['ORGANIZATION'] },
      });
      await expect(
        prisma.rolePermission.create({
          data: { roleId: custom.id, permissionKey: 'organization.manage_identity' },
        }),
      ).rejects.toThrow(/not delegable/);
      const holders = await prisma.rolePermission.findMany({
        where: { permissionKey: 'organization.manage_identity' },
        include: { role: { select: { key: true } } },
      });
      expect(holders.map((h) => h.role.key)).toEqual(['OWNER']);
    });
  });

  // -------------------------------------------------------------------------
  describe('database backstop for protected identity', () => {
    it('refuses direct updates of protected columns, inserts, deletes and truncation', async () => {
      const attempts: Array<() => Promise<unknown>> = [
        () => prisma.$executeRaw`UPDATE organizations SET legal_name = 'Direct Rename'`,
        () => prisma.$executeRaw`UPDATE organizations SET timezone = 'Europe/London'`,
        () => prisma.$executeRaw`UPDATE organizations SET singleton = false`,
        () =>
          prisma.$executeRaw`INSERT INTO organizations (id, legal_name, display_name)
                             VALUES (gen_random_uuid(), 'Second Org', 'Second Org')`,
        () => prisma.$executeRaw`DELETE FROM organizations`,
        () => prisma.$executeRawUnsafe('TRUNCATE organizations'),
        () => prisma.$executeRaw`UPDATE legal_employers SET legal_name = 'Direct Employer'`,
        () => prisma.$executeRaw`UPDATE legal_employers SET status = 'INACTIVE'`,
        () =>
          prisma.$executeRaw`INSERT INTO legal_employers (id, legal_name)
                             VALUES (gen_random_uuid(), 'Second Employer')`,
        () => prisma.$executeRaw`DELETE FROM legal_employers`,
        () => prisma.$executeRawUnsafe('TRUNCATE legal_employers'),
      ];
      for (const attempt of attempts) await expect(attempt()).rejects.toThrow();
      expect(await prisma.organization.count()).toBe(1);
      expect(await prisma.legalEmployer.count()).toBe(1);
      expect((await prisma.organization.findFirstOrThrow()).legalName).toBe(SEEDED_NAME);
    });

    it('does not let the identity setting unlock migration-only columns', async () => {
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('iok.allow_legal_identity_change', 'on', true)`;
          await tx.$executeRaw`UPDATE organizations SET timezone = 'Europe/London'`;
        }),
      ).rejects.toThrow(/reviewed migration/);
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('iok.allow_legal_identity_change', 'on', true)`;
          await tx.$executeRaw`UPDATE legal_employers SET status = 'INACTIVE'`;
        }),
      ).rejects.toThrow(/reviewed migration/);
      // A second organization is impossible even for a migration (singleton unique index).
      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('iok.allow_organization_settings_change', 'on', true)`;
          await tx.$executeRaw`INSERT INTO organizations (id, legal_name, display_name)
                               VALUES (gen_random_uuid(), 'Second Org', 'Second Org')`;
        }),
      ).rejects.toThrow();
      expect((await organization()).timezone).toBe('America/Toronto');
    });
  });

  // -------------------------------------------------------------------------
  describe('programs', () => {
    it('creates, reads, lists, searches and updates programs (Admin), audited', async () => {
      const code = uniqueCode();
      const program = await createProgram(admin, {
        code,
        description: 'Synthetic weekend classes',
        operationalStartDate: '2026-09-01',
      });
      expect(program).toMatchObject({
        code,
        status: 'ACTIVE',
        version: 1,
        operationalEndDate: null,
      });
      expect((await auditFor('organization.program.created', program.id))[0]).toMatchObject({
        actorUserId: admin.user.id,
        subjectType: 'program',
      });

      const detail = programDetailSchema.parse(
        (await call(owner, 'get', `/organization/programs/${program.id}`).expect(200)).body,
      );
      expect(detail.usage).toEqual({
        openWorkLocationLinks: 0,
        unrevokedProgramGrants: 0,
        currentOrUpcomingAssignments: 0,
      });

      const list = programListResponseSchema.parse(
        (await call(admin, 'get', `/organization/programs?q=${code.toLowerCase()}`).expect(200))
          .body,
      );
      expect(list.items.map((p) => p.id)).toEqual([program.id]);
      expect(list.total).toBe(1);

      const updated = programSchema.parse(
        (
          await call(admin, 'patch', `/organization/programs/${program.id}`, {
            version: 1,
            description: null,
            operationalEndDate: '2027-06-30',
          }).expect(200)
        ).body,
      );
      expect(updated).toMatchObject({
        version: 2,
        description: null,
        operationalEndDate: '2027-06-30',
      });
      expect((await auditFor('organization.program.updated', program.id))[0]).toMatchObject({
        details: { changedFields: ['description', 'operationalEndDate'] },
      });
      // A no-op update changes nothing.
      const same = programSchema.parse(
        (
          await call(admin, 'patch', `/organization/programs/${program.id}`, {
            version: 2,
            operationalEndDate: '2027-06-30',
          }).expect(200)
        ).body,
      );
      expect(same.version).toBe(2);
    });

    it('refuses duplicate names and codes case-insensitively', async () => {
      const code = uniqueCode();
      const program = await createProgram(admin, { code });
      problem(
        await call(admin, 'post', '/organization/programs', { name: program.name.toUpperCase() }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', '/organization/programs', {
          name: unique('Other'),
          code: code.toLowerCase(),
        }),
        409,
        'CONFLICT',
      );
      const other = await createProgram(admin);
      problem(
        await call(admin, 'patch', `/organization/programs/${other.id}`, {
          version: 1,
          name: program.name.toLowerCase(),
        }),
        409,
        'CONFLICT',
      );
      // Renaming to a different case of its own name is allowed.
      await call(admin, 'patch', `/organization/programs/${program.id}`, {
        version: 1,
        name: program.name.toUpperCase(),
      }).expect(200);
    });

    it('validates fields, dates and unknown fields', async () => {
      for (const body of [
        { name: 'X' },
        { name: unique('P'), code: 'bad code!' },
        { name: unique('P'), operationalStartDate: '2026-02-30' },
        { name: unique('P'), operationalStartDate: '2026-09-01', operationalEndDate: '2026-08-31' },
        { name: unique('P'), status: 'INACTIVE' },
        { name: unique('P'), departmentId: randomUUID() },
      ]) {
        problem(
          await call(admin, 'post', '/organization/programs', body),
          400,
          'VALIDATION_FAILED',
        );
      }
      // The end date is checked against the stored start date on update.
      const program = await createProgram(admin, { operationalStartDate: '2026-09-01' });
      const res = problem(
        await call(admin, 'patch', `/organization/programs/${program.id}`, {
          version: 1,
          operationalEndDate: '2026-01-01',
        }),
        400,
        'VALIDATION_FAILED',
      );
      expect(res.errors?.[0]?.path).toBe('operationalEndDate');
      problem(
        await call(admin, 'patch', `/organization/programs/${program.id}`, { version: 1 }),
        400,
        'VALIDATION_FAILED',
      );
      problem(await call(admin, 'get', `/organization/programs/${randomUUID()}`), 404, 'NOT_FOUND');
      problem(
        await call(admin, 'get', '/organization/programs/not-a-uuid'),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'get', '/organization/programs?pageSize=101'),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'get', '/organization/programs?sort=code'),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('deactivates and reactivates with a reason, refusing invalid transitions and stale versions', async () => {
      const program = await createProgram(admin);
      const path = `/organization/programs/${program.id}`;
      problem(
        await call(admin, 'post', `${path}/deactivate`, { version: 1 }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'post', `${path}/reactivate`, { version: 1, reason: 'Synthetic' }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', `${path}/deactivate`, { version: 9, reason: 'Synthetic' }),
        409,
        'CONFLICT',
      );
      const inactive = programSchema.parse(
        (
          await call(admin, 'post', `${path}/deactivate`, {
            version: 1,
            reason: 'Program paused',
          }).expect(200)
        ).body,
      );
      expect(inactive).toMatchObject({ status: 'INACTIVE', version: 2 });
      expect((await auditFor('organization.program.deactivated', program.id))[0]).toMatchObject({
        reason: 'Program paused',
      });
      problem(
        await call(admin, 'post', `${path}/deactivate`, { version: 2, reason: 'Again' }),
        409,
        'CONFLICT',
      );
      // Filtering by status; inactive programs stay readable (history).
      const inactiveList = programListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/programs?status=INACTIVE&q=${encodeURIComponent(program.name)}`,
          ).expect(200)
        ).body,
      );
      expect(inactiveList.items.map((p) => p.id)).toContain(program.id);
      const active = programSchema.parse(
        (
          await call(admin, 'post', `${path}/reactivate`, {
            version: 2,
            reason: 'Program resumed',
          }).expect(200)
        ).body,
      );
      expect(active).toMatchObject({ status: 'ACTIVE', version: 3 });
      expect(await auditFor('organization.program.reactivated', program.id)).toHaveLength(1);
    });

    it('refuses deactivation while open links or unrevoked PROGRAM grants reference the program', async () => {
      const program = await createProgram(admin);
      const location = await createLocation(admin);
      const link = programWorkLocationSchema.parse(
        (
          await call(admin, 'post', `/organization/programs/${program.id}/work-locations`, {
            workLocationId: location.id,
            startDate: '2026-09-01',
          }).expect(201)
        ).body,
      );
      const body = problem(
        await call(admin, 'post', `/organization/programs/${program.id}/deactivate`, {
          version: 1,
          reason: 'Close',
        }),
        409,
        'CONFLICT',
      );
      expect(body.detail).toMatch(/1 open work-location link/);
      // The database refuses it too.
      await expect(
        prisma.$executeRaw`UPDATE programs SET status = 'INACTIVE' WHERE id = ${program.id}::uuid`,
      ).rejects.toThrow(/open work-location links/);

      await call(admin, 'post', `/organization/program-work-locations/${link.id}/end`, {
        version: 1,
        endDate: '2026-09-30',
        reason: 'Moved',
      }).expect(200);

      // A PROGRAM-scoped grant (grantable through the API only from Batch 2.8; inserted here
      // as a fixture) also blocks deactivation, in the API and in the database.
      const holder = await createTestUser(app);
      const role = await prisma.role.create({
        data: { name: unique('Program Role'), kind: 'CUSTOM', grantableScopes: ['PROGRAM'] },
      });
      const grantId = await grantRole(app, holder.id, { id: role.id }, 'PROGRAM', {
        scopeId: program.id,
      });
      const detail = programDetailSchema.parse(
        (await call(admin, 'get', `/organization/programs/${program.id}`).expect(200)).body,
      );
      expect(detail.usage).toEqual({
        openWorkLocationLinks: 0,
        unrevokedProgramGrants: 1,
        currentOrUpcomingAssignments: 0,
      });
      expect(
        problem(
          await call(admin, 'post', `/organization/programs/${program.id}/deactivate`, {
            version: 1,
            reason: 'Close',
          }),
          409,
          'CONFLICT',
        ).detail,
      ).toMatch(/1 program-scoped role grant/);
      await expect(
        prisma.$executeRaw`UPDATE programs SET status = 'INACTIVE' WHERE id = ${program.id}::uuid`,
      ).rejects.toThrow(/program-scoped grants/);
      await prisma.userRoleGrant.update({
        where: { id: grantId },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      await call(admin, 'post', `/organization/programs/${program.id}/deactivate`, {
        version: 1,
        reason: 'Close',
      }).expect(200);
    });

    it('is never deleted', async () => {
      const program = await createProgram(admin);
      await expect(
        prisma.$executeRaw`DELETE FROM programs WHERE id = ${program.id}::uuid`,
      ).rejects.toThrow(/never deleted/);
      problem(
        await call(owner, 'delete', `/organization/programs/${program.id}`),
        404,
        'ROUTE_NOT_FOUND',
      );
    });

    it('refuses writes to Employee, Payroll Staff and a read-only custom role', async () => {
      const program = await createProgram(admin);
      const readOnlyRole = await prisma.role.create({
        data: {
          name: unique('Organization Reader'),
          kind: 'CUSTOM',
          grantableScopes: ['ORGANIZATION'],
        },
      });
      await prisma.rolePermission.create({
        data: { roleId: readOnlyRole.id, permissionKey: 'organization.read' },
      });
      const readerUser = await createTestUser(app);
      await grantRole(app, readerUser.id, { id: readOnlyRole.id });
      const reader: Actor = { user: readerUser, session: await signIn(app, readerUser) };

      await call(reader, 'get', `/organization/programs/${program.id}`).expect(200);
      await call(reader, 'get', '/organization/positions').expect(200);
      for (const actor of [employee, payroll, reader]) {
        problem(
          await call(actor, 'post', '/organization/programs', { name: unique('P') }),
          403,
          'FORBIDDEN',
        );
        problem(
          await call(actor, 'patch', `/organization/programs/${program.id}`, {
            version: 1,
            name: unique('P'),
          }),
          403,
          'FORBIDDEN',
        );
        problem(
          await call(actor, 'post', `/organization/programs/${program.id}/deactivate`, {
            version: 1,
            reason: 'x',
          }),
          403,
          'FORBIDDEN',
        );
      }
      for (const actor of [employee, payroll]) {
        problem(await call(actor, 'get', '/organization/programs'), 403, 'FORBIDDEN');
        problem(await call(actor, 'get', `/organization/programs/${program.id}`), 403, 'FORBIDDEN');
      }
      expect((await prisma.program.findUniqueOrThrow({ where: { id: program.id } })).version).toBe(
        1,
      );
    });

    it('pages and sorts stably', async () => {
      const prefix = `Paging ${randomUUID().slice(0, 6)}`;
      for (const n of ['C', 'A', 'B']) await createProgram(admin, { name: `${prefix} ${n}` });
      const page1 = programListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/programs?q=${encodeURIComponent(prefix)}&pageSize=2`,
          ).expect(200)
        ).body,
      );
      const page2 = programListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/programs?q=${encodeURIComponent(prefix)}&pageSize=2&page=2`,
          ).expect(200)
        ).body,
      );
      expect([...page1.items, ...page2.items].map((p) => p.name.slice(-1))).toEqual([
        'A',
        'B',
        'C',
      ]);
      expect(page1.total).toBe(3);
      const desc = programListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/programs?q=${encodeURIComponent(prefix)}&order=desc`,
          ).expect(200)
        ).body,
      );
      expect(desc.items.map((p) => p.name.slice(-1))).toEqual(['C', 'B', 'A']);
      // Wildcards in the search match literally.
      const literal = programListResponseSchema.parse(
        (
          await call(admin, 'get', `/organization/programs?q=${encodeURIComponent('%')}`).expect(
            200,
          )
        ).body,
      );
      expect(literal.items.every((p) => p.name.includes('%') || (p.code ?? '').includes('%'))).toBe(
        true,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('positions', () => {
    it('supports create, search by category, update, deactivate and reactivate (Admin)', async () => {
      const category = `Category ${randomUUID().slice(0, 6)}`;
      const created = positionSchema.parse(
        (
          await call(admin, 'post', '/organization/positions', {
            title: unique('Synthetic Teacher'),
            code: uniqueCode(),
            category,
          }).expect(201)
        ).body,
      );
      expect(created).toMatchObject({ category, status: 'ACTIVE', version: 1 });
      const list = positionListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/positions?q=${encodeURIComponent(category)}`,
          ).expect(200)
        ).body,
      );
      expect(list.items.map((p) => p.id)).toEqual([created.id]);
      problem(
        await call(admin, 'post', '/organization/positions', {
          title: created.title.toLowerCase(),
        }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', '/organization/positions', {
          title: unique('T'),
          code: created.code,
        }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', '/organization/positions', { name: unique('T') }),
        400,
        'VALIDATION_FAILED',
      );
      const updated = positionSchema.parse(
        (
          await call(admin, 'patch', `/organization/positions/${created.id}`, {
            version: 1,
            category: null,
            description: 'Synthetic description',
          }).expect(200)
        ).body,
      );
      expect(updated).toMatchObject({ version: 2, category: null });
      problem(
        await call(admin, 'patch', `/organization/positions/${created.id}`, {
          version: 1,
          title: unique('T'),
        }),
        409,
        'CONFLICT',
      );
      await call(admin, 'post', `/organization/positions/${created.id}/deactivate`, {
        version: 2,
        reason: 'Retired',
      }).expect(200);
      await call(admin, 'post', `/organization/positions/${created.id}/reactivate`, {
        version: 3,
        reason: 'Needed',
      }).expect(200);
      expect(
        (
          await prisma.auditEvent.findMany({
            where: { subjectId: created.id },
            orderBy: { occurredAt: 'asc' },
          })
        ).map((e) => e.action),
      ).toEqual([
        'organization.position.created',
        'organization.position.updated',
        'organization.position.deactivated',
        'organization.position.reactivated',
      ]);
      problem(
        await call(employee, 'post', '/organization/positions', { title: unique('T') }),
        403,
        'FORBIDDEN',
      );
      await expect(
        prisma.$executeRaw`DELETE FROM positions WHERE id = ${created.id}::uuid`,
      ).rejects.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  describe('work locations', () => {
    it('supports create, address changes (field names only in audit), search and lifecycle', async () => {
      const location = await createLocation(admin, {
        city: 'Synthetic City',
        postalCode: 'A1A 1A1',
      });
      const detail = workLocationDetailSchema.parse(
        (await call(admin, 'get', `/organization/work-locations/${location.id}`).expect(200)).body,
      );
      expect(detail.usage).toEqual({ openProgramLinks: 0, currentOrUpcomingAssignments: 0 });
      const updated = workLocationSchema.parse(
        (
          await call(admin, 'patch', `/organization/work-locations/${location.id}`, {
            version: 1,
            addressLine1: '1 Synthetic Street',
            postalCode: null,
          }).expect(200)
        ).body,
      );
      expect(updated).toMatchObject({
        version: 2,
        postalCode: null,
        addressLine1: '1 Synthetic Street',
      });
      const [event] = await auditFor('organization.work_location.updated', location.id);
      expect(event?.details).toEqual({ changedFields: ['addressLine1', 'postalCode'] });
      expect(JSON.stringify(event?.details)).not.toContain('Synthetic Street');
      const list = workLocationListResponseSchema.parse(
        (
          await call(
            admin,
            'get',
            `/organization/work-locations?q=${encodeURIComponent(location.name)}`,
          ).expect(200)
        ).body,
      );
      expect(list.items.map((l) => l.id)).toEqual([location.id]);
      problem(
        await call(admin, 'post', '/organization/work-locations', {
          name: location.name.toUpperCase(),
        }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', '/organization/work-locations', {
          name: unique('L'),
          timezone: 'Europe/Paris',
        }),
        400,
        'VALIDATION_FAILED',
      );
      await call(admin, 'post', `/organization/work-locations/${location.id}/deactivate`, {
        version: 2,
        reason: 'Closed',
      }).expect(200);
      await call(admin, 'post', `/organization/work-locations/${location.id}/reactivate`, {
        version: 3,
        reason: 'Reopened',
      }).expect(200);
    });
  });

  // -------------------------------------------------------------------------
  describe('program–work-location links', () => {
    it('links several locations, prevents overlapping duplicates, ends links and keeps history', async () => {
      const program = await createProgram(admin);
      const main = await createLocation(admin);
      const annex = await createLocation(admin);
      const linkPath = `/organization/programs/${program.id}/work-locations`;
      const first = programWorkLocationSchema.parse(
        (
          await call(admin, 'post', linkPath, {
            workLocationId: main.id,
            startDate: '2026-01-01',
          }).expect(201)
        ).body,
      );
      // Far enough ahead to stay UPCOMING; a fixed near date turned CURRENT on that day.
      const second = programWorkLocationSchema.parse(
        (
          await call(admin, 'post', linkPath, {
            workLocationId: annex.id,
            startDate: '2099-01-01',
          }).expect(201)
        ).body,
      );
      expect(first).toMatchObject({
        phase: 'CURRENT',
        endDate: null,
        workLocation: { id: main.id },
      });
      expect(second.phase).toBe('UPCOMING');
      expect((await auditFor('organization.program_location.linked', first.id))[0]).toMatchObject({
        details: { programId: program.id, workLocationId: main.id, startDate: '2026-01-01' },
      });

      // The same location again while the first link is open (or overlapping): refused.
      problem(
        await call(admin, 'post', linkPath, { workLocationId: main.id, startDate: '2026-06-01' }),
        409,
        'CONFLICT',
      );

      const endPath = `/organization/program-work-locations/${first.id}/end`;
      problem(
        await call(admin, 'post', endPath, { version: 1, endDate: '2025-12-31', reason: 'x' }),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'post', endPath, { version: 7, endDate: '2026-03-31', reason: 'x' }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', endPath, { version: 1, endDate: '2026-03-31' }),
        400,
        'VALIDATION_FAILED',
      );
      const ended = programWorkLocationSchema.parse(
        (
          await call(admin, 'post', endPath, {
            version: 1,
            endDate: '2026-03-31',
            reason: 'Lease ended',
          }).expect(200)
        ).body,
      );
      expect(ended).toMatchObject({ endDate: '2026-03-31', phase: 'ENDED', version: 2 });
      problem(
        await call(admin, 'post', endPath, { version: 2, endDate: '2026-04-30', reason: 'x' }),
        409,
        'CONFLICT',
      );
      expect((await auditFor('organization.program_location.ended', first.id))[0]).toMatchObject({
        reason: 'Lease ended',
      });

      // Overlapping the ended period: refused; after it: allowed.
      problem(
        await call(admin, 'post', linkPath, { workLocationId: main.id, startDate: '2026-03-15' }),
        409,
        'CONFLICT',
      );
      await call(admin, 'post', linkPath, {
        workLocationId: main.id,
        startDate: '2026-04-01',
      }).expect(201);

      const list = programWorkLocationListResponseSchema.parse(
        (await call(owner, 'get', `${linkPath}?pageSize=2`).expect(200)).body,
      );
      expect(list.total).toBe(3);
      expect(list.items).toHaveLength(2);
      const all = programWorkLocationListResponseSchema.parse(
        (await call(owner, 'get', linkPath).expect(200)).body,
      );
      expect(all.items.map((l) => l.startDate)).toEqual(['2099-01-01', '2026-04-01', '2026-01-01']);

      // History is immutable apart from ending once.
      await expect(
        prisma.$executeRaw`DELETE FROM program_work_locations WHERE id = ${first.id}::uuid`,
      ).rejects.toThrow();
      await expect(
        prisma.$executeRaw`UPDATE program_work_locations SET end_date = NULL WHERE id = ${first.id}::uuid`,
      ).rejects.toThrow(/only be ended/);
      await expect(
        prisma.$executeRaw`UPDATE program_work_locations SET program_id = ${randomUUID()}::uuid WHERE id = ${first.id}::uuid`,
      ).rejects.toThrow();
    });

    it('links only active records, and blocks location deactivation while links are open', async () => {
      const program = await createProgram(admin);
      const location = await createLocation(admin);
      const inactive = await createLocation(admin);
      await call(admin, 'post', `/organization/work-locations/${inactive.id}/deactivate`, {
        version: 1,
        reason: 'Closed',
      }).expect(200);
      const linkPath = `/organization/programs/${program.id}/work-locations`;
      problem(
        await call(admin, 'post', linkPath, {
          workLocationId: inactive.id,
          startDate: '2026-01-01',
        }),
        409,
        'CONFLICT',
      );
      problem(
        await call(admin, 'post', linkPath, {
          workLocationId: randomUUID(),
          startDate: '2026-01-01',
        }),
        404,
        'NOT_FOUND',
      );
      problem(
        await call(admin, 'post', `/organization/programs/${randomUUID()}/work-locations`, {
          workLocationId: location.id,
          startDate: '2026-01-01',
        }),
        404,
        'NOT_FOUND',
      );
      await call(admin, 'post', linkPath, {
        workLocationId: location.id,
        startDate: '2026-01-01',
      }).expect(201);
      expect(
        problem(
          await call(admin, 'post', `/organization/work-locations/${location.id}/deactivate`, {
            version: 1,
            reason: 'Close',
          }),
          409,
          'CONFLICT',
        ).detail,
      ).toMatch(/1 open program link/);
      await expect(
        prisma.$executeRaw`UPDATE work_locations SET status = 'INACTIVE' WHERE id = ${location.id}::uuid`,
      ).rejects.toThrow(/open program links/);
      // The database refuses links to inactive records whatever the path.
      await expect(
        prisma.$executeRaw`INSERT INTO program_work_locations (id, program_id, work_location_id, start_date, updated_at)
                           VALUES (gen_random_uuid(), ${program.id}::uuid, ${inactive.id}::uuid, '2026-01-01', now())`,
      ).rejects.toThrow(/active program and work location/);
    });

    it('refuses link changes to Employee, Payroll Staff and unauthenticated callers', async () => {
      const program = await createProgram(admin);
      const location = await createLocation(admin);
      for (const actor of [employee, payroll]) {
        problem(
          await call(actor, 'post', `/organization/programs/${program.id}/work-locations`, {
            workLocationId: location.id,
            startDate: '2026-01-01',
          }),
          403,
          'FORBIDDEN',
        );
        problem(
          await call(actor, 'get', `/organization/programs/${program.id}/work-locations`),
          403,
          'FORBIDDEN',
        );
      }
      await request(httpServer(app))
        .get(`/api/v1/organization/programs/${program.id}/work-locations`)
        .expect(401);
    });
  });

  // -------------------------------------------------------------------------
  describe('reference lists', () => {
    it('returns minimal lists for pickers, filtered by kind and status', async () => {
      const program = await createProgram(admin, {
        code: uniqueCode(),
        description: 'Not in reference',
      });
      const location = await createLocation(admin, { city: 'Not in reference' });
      const res = await call(admin, 'get', '/organization/reference').expect(200);
      const body = organizationReferenceResponseSchema.parse(res.body);
      expect(body.programs?.some((p) => p.id === program.id && p.code === program.code)).toBe(true);
      expect(body.workLocations?.some((l) => l.id === location.id && l.code === null)).toBe(true);
      expect(body.legalEmployers).toEqual([
        expect.objectContaining({ name: SEEDED_NAME, status: 'ACTIVE' }),
      ]);
      expect(res.text).not.toContain('Not in reference');

      const onlyPrograms = organizationReferenceResponseSchema.parse(
        (await call(admin, 'get', '/organization/reference?kinds=programs').expect(200)).body,
      );
      expect(Object.keys(onlyPrograms)).toEqual(['programs']);
      await call(admin, 'post', `/organization/programs/${program.id}/deactivate`, {
        version: 1,
        reason: 'Paused',
      }).expect(200);
      const active = organizationReferenceResponseSchema.parse(
        (await call(admin, 'get', '/organization/reference?kinds=programs').expect(200)).body,
      );
      expect(active.programs?.some((p) => p.id === program.id)).toBe(false);
      const inactive = organizationReferenceResponseSchema.parse(
        (
          await call(admin, 'get', '/organization/reference?kinds=programs&status=INACTIVE').expect(
            200,
          )
        ).body,
      );
      expect(inactive.programs?.some((p) => p.id === program.id)).toBe(true);
      problem(
        await call(admin, 'get', '/organization/reference?kinds=departments'),
        400,
        'VALIDATION_FAILED',
      );
      problem(
        await call(admin, 'get', '/organization/reference?kinds=programs,programs'),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('is refused to roles without an activated permission for it (Employee, Payroll Staff)', async () => {
      // Employees and Payroll Staff hold the RESERVED workforce.read, which opens nothing yet.
      problem(await call(employee, 'get', '/organization/reference'), 403, 'FORBIDDEN');
      problem(await call(payroll, 'get', '/organization/reference'), 403, 'FORBIDDEN');
      await call(owner, 'get', '/organization/reference').expect(200);
    });
  });

  // -------------------------------------------------------------------------
  describe('audit catalogue', () => {
    it('records only catalogued organization actions', async () => {
      const rows = await prisma.$queryRaw<{ action: string }[]>`
        SELECT DISTINCT action FROM audit_events WHERE action LIKE 'organization.%'`;
      expect(rows.length).toBeGreaterThanOrEqual(15);
      expect(
        rows.map((r) => r.action).filter((a) => !(AUDIT_ACTIONS as readonly string[]).includes(a)),
      ).toEqual([]);
    });
  });
});
