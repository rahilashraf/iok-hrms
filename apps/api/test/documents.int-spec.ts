import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  documentCategorySchema,
  documentListResponseSchema,
  eligibilityResponseSchema,
  qualificationListResponseSchema,
  documentVersionListResponseSchema,
  expiringDocumentsResponseSchema,
  myDocumentListResponseSchema,
  workforceDocumentSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions, grantRole } from './support/access.js';
import { documentClient, syntheticJpeg, syntheticPdf, syntheticPng } from './support/documents.js';
import {
  buildScopedWorld,
  customRole,
  type ScopedWorld,
  scopedActor,
} from './support/scoped-world.js';
import { addDays, torontoToday, workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.10: documents (API-CONTRACTS §8), including acceptance scenario A13
 * (restricted documents) across the synthetic world's roles. Synthetic data and files only;
 * the document store is the in-memory test adapter.
 */
describe('Batch 2.10 documents (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let store: MemoryDocumentStore;
  let w: ReturnType<typeof workClient>;
  let d: ReturnType<typeof documentClient>;
  let world: ScopedWorld;
  const today = torontoToday();
  const a: Record<string, Actor> = {};
  const cat: Record<'restricted' | 'restrictedSelf' | 'programVisible' | 'hidden', string> = {
    restricted: '',
    restrictedSelf: '',
    programVisible: '',
    hidden: '',
  };
  const doc: Record<string, { id: string; versionId: string }> = {};

  const ids = async (actor: Actor, personId: string) => {
    const res = await w.call(actor, 'get', `/people/${personId}/documents?pageSize=100`);
    if (res.status !== 200) return res.status;
    const body = documentListResponseSchema.parse(res.body);
    expect(body.total).toBe(body.items.length);
    return body.items.map((i) => i.id).sort();
  };
  const named = (...names: string[]) => names.map((n) => doc[n]?.id ?? n).sort();

  async function upload(
    actor: Actor,
    personId: string,
    categoryId: string,
    extra: Record<string, unknown> = {},
    file: Buffer = syntheticPdf(),
  ) {
    const res = await d.upload(actor, personId, { categoryId, title: 'Synthetic', ...extra }, file);
    expect({ status: res.status, body: res.text.slice(0, 300) }).toMatchObject({ status: 201 });
    const body = workforceDocumentSchema.parse(res.body);
    return { id: body.id, versionId: body.currentVersion.id, body };
  }

  async function category(body: Record<string, unknown>): Promise<string> {
    const res = w.ok(
      await w.call(a.owner as Actor, 'post', '/organization/document-categories', {
        name: `Category ${w.letters()}`,
        ...body,
      }),
      201,
    );
    return documentCategorySchema.parse(res.body).id;
  }

  beforeAll(async () => {
    store = new MemoryDocumentStore();
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        DOCUMENT_UPLOAD_RATE_LIMIT: '1000',
      }),
      { documentStore: store },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    d = documentClient(app);
    world = await buildScopedWorld(app, today);
    Object.assign(a, world.actors);
    // The recommended custom roles (documented, not seeded: P24), with document permissions.
    a.hrOfficer = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.manage',
        'workforce.read_protected',
        'documents.read',
        'documents.manage',
        'documents.verify',
      ],
      'Synthetic HR Officer (documents)',
    );
    a.safeguardingOfficer = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.read_minors',
        'workforce.read_protected',
        'documents.read',
        'documents.read_restricted',
        'documents.verify',
      ],
      'Synthetic Safeguarding Officer (documents)',
    );
    const docManager = await customRole(
      app,
      'Program Manager (documents)',
      [
        'workforce.read',
        'assignments.manage',
        'documents.read',
        'documents.manage',
        'documents.verify',
      ],
      ['PROGRAM'],
    );
    a.schoolDocs = await scopedActor(
      app,
      'School Docs Manager',
      docManager,
      'PROGRAM',
      world.programs.school,
    );
    a.weekendDocs = await scopedActor(
      app,
      'Weekend Docs Manager',
      docManager,
      'PROGRAM',
      world.programs.weekend,
    );
    const supervisorDocs = await customRole(
      app,
      'Supervisor (documents)',
      ['workforce.read', 'documents.read'],
      ['ASSIGNED_PEOPLE'],
    );
    // S's linked account (the world's supervisor actor) also gets the document role.
    await grantRole(
      app,
      world.actors.supervisorS.user.id,
      { id: supervisorDocs },
      'ASSIGNED_PEOPLE',
      {
        scopeId: world.people.S,
      },
    );
    a.supervisorDocs = world.actors.supervisorS;
    // T's own account (EMPLOYEE, SELF), linked to T.
    a.employeeT = await actorWith(app, ['EMPLOYEE'], 'Synthetic Employee T');
    await prisma.user.update({
      where: { id: a.employeeT.user.id },
      data: { personId: world.people.T },
    });

    cat.restricted = await category({ restricted: true });
    cat.restrictedSelf = await category({ restricted: true, selfServiceVisibility: 'VISIBLE' });
    cat.programVisible = await category({
      programVisible: true,
      selfServiceVisibility: 'VISIBLE',
      requiresExpiry: true,
    });
    cat.hidden = await category({});

    const T = world.people.T;
    const owner = a.owner as Actor;
    doc.restricted = await upload(owner, T, cat.restricted);
    doc.restrictedSelf = await upload(owner, T, cat.restrictedSelf);
    doc.pv = await upload(owner, T, cat.programVisible, { expiresOn: addDays(today, 20) });
    doc.hidden = await upload(owner, T, cat.hidden);
    doc.school = await upload(owner, T, cat.hidden, { assignmentId: world.assignments.tSchool });
    doc.weekend = await upload(owner, T, cat.hidden, { assignmentId: world.assignments.tWeekend });
    doc.masjid = await upload(owner, T, cat.hidden, { assignmentId: world.assignments.tMasjid });
    doc.minor = await upload(owner, world.people.M, cat.programVisible, {
      expiresOn: addDays(today, 10),
    });
  }, 180_000);

  afterAll(async () => {
    await app.close();
  });

  describe('A13: restricted documents and scoped visibility', () => {
    it('Owner sees every document of T, restricted included', async () => {
      expect(await ids(a.owner as Actor, world.people.T)).toEqual(
        named('restricted', 'restrictedSelf', 'pv', 'hidden', 'school', 'weekend', 'masjid'),
      );
    });

    it('Admin (P12c) sees non-restricted documents only', async () => {
      expect(await ids(a.admin as Actor, world.people.T)).toEqual(
        named('pv', 'hidden', 'school', 'weekend', 'masjid'),
      );
    });

    it('HR Officer sees non-restricted documents only', async () => {
      expect(await ids(a.hrOfficer as Actor, world.people.T)).toEqual(
        named('pv', 'hidden', 'school', 'weekend', 'masjid'),
      );
    });

    it('Safeguarding Officer (documents.read_restricted) sees restricted documents', async () => {
      expect(await ids(a.safeguardingOfficer as Actor, world.people.T)).toEqual(
        named('restricted', 'restrictedSelf', 'pv', 'hidden', 'school', 'weekend', 'masjid'),
      );
    });

    it('the employee sees only their own documents in self-visible categories, via /me', async () => {
      const res = w.ok(await w.call(a.employeeT as Actor, 'get', '/me/documents'), 200);
      const items = myDocumentListResponseSchema
        .parse(res.body)
        .items.map((i) => i.id)
        .sort();
      expect(items).toEqual(named('restrictedSelf', 'pv'));
      // SELF grants never reach /people/:id/documents (Batch 2.5 decision).
      w.problem(
        await w.call(a.employeeT as Actor, 'get', `/people/${world.people.T}/documents`),
        403,
        'FORBIDDEN',
      );
      // Own download of a self-visible document works and is audited; a hidden one is 404.
      const own = await d.downloadOwn(a.employeeT as Actor, doc.pv!.id, doc.pv!.versionId);
      expect(own.status).toBe(200);
      const hidden = await d.downloadOwn(
        a.employeeT as Actor,
        doc.restricted!.id,
        doc.restricted!.versionId,
      );
      expect(hidden.status).toBe(404);
    });

    it('the School manager sees program-visible person documents and School-linked ones only', async () => {
      expect(await ids(a.schoolDocs as Actor, world.people.T)).toEqual(named('pv', 'school'));
    });

    it('the Weekend manager sees program-visible person documents and Weekend-linked ones only', async () => {
      expect(await ids(a.weekendDocs as Actor, world.people.T)).toEqual(named('pv', 'weekend'));
    });

    it('an ASSIGNED_PEOPLE supervisor sees what the supervision covers, never restricted', async () => {
      expect(await ids(a.supervisorDocs as Actor, world.people.T)).toEqual(named('pv', 'weekend'));
    });

    it('roles without documents.read (Payroll, oversight-only coordinator) are refused', async () => {
      expect(await ids(a.payroll as Actor, world.people.T)).toBe(403);
      expect(await ids(a.coordinatorC as Actor, world.people.T)).toBe(403);
    });

    it('program managers without read_minors cannot see a minor (404, no existence leak)', async () => {
      expect(await ids(a.weekendDocs as Actor, world.people.M)).toBe(404);
      expect(await ids(a.admin as Actor, world.people.M)).toBe(404);
      expect(await ids(a.hrOfficer as Actor, world.people.M)).toBe(404);
      expect(await ids(a.safeguardingOfficer as Actor, world.people.M)).toEqual(named('minor'));
      expect(await ids(a.admin as Actor, randomUUID())).toBe(404);
    });

    it('downloads follow document authorization; a version id cannot bypass it', async () => {
      const weekend = a.weekendDocs as Actor;
      expect((await d.download(weekend, doc.weekend!.id, doc.weekend!.versionId)).status).toBe(200);
      expect((await d.download(weekend, doc.school!.id, doc.school!.versionId)).status).toBe(404);
      // A visible document id with another document's version id: 404.
      expect((await d.download(weekend, doc.weekend!.id, doc.school!.versionId)).status).toBe(404);
      expect(
        (await d.download(weekend, doc.restricted!.id, doc.restricted!.versionId)).status,
      ).toBe(404);
      const versions = await w.call(weekend, 'get', `/documents/${doc.school!.id}/versions`);
      expect(versions.status).toBe(404);
    });

    it('a program manager cannot upload into a restricted category or outside their program', async () => {
      const school = a.schoolDocs as Actor;
      const restricted = await d.upload(
        school,
        world.people.T,
        { categoryId: cat.restricted, title: 'x' },
        syntheticPdf(),
      );
      expect(restricted.status).toBe(403);
      const weekendLinked = await d.upload(
        school,
        world.people.T,
        { categoryId: cat.hidden, title: 'x', assignmentId: world.assignments.tWeekend },
        syntheticPdf(),
      );
      expect(weekendLinked.status).toBe(403);
      // A person-level document in a category hidden from programs would be invisible to them.
      const hidden = await d.upload(
        school,
        world.people.T,
        { categoryId: cat.hidden, title: 'x' },
        syntheticPdf(),
      );
      expect(hidden.status).toBe(403);
      // School-linked: allowed.
      const ok = await d.upload(
        school,
        world.people.T,
        { categoryId: cat.hidden, title: 'School form', assignmentId: world.assignments.tSchool },
        syntheticPng(),
        { filename: 'scan.png', contentType: 'image/png' },
      );
      expect(ok.status).toBe(201);
      const created = workforceDocumentSchema.parse(ok.body);
      doc.schoolByManager = { id: created.id, versionId: created.currentVersion.id };
    });

    it('revoked and expired grants stop working at once', async () => {
      const role = await customRole(
        app,
        'Temp docs',
        ['workforce.read', 'documents.read'],
        ['PROGRAM'],
      );
      const temp = await scopedActor(
        app,
        'Temp docs reader',
        role,
        'PROGRAM',
        world.programs.weekend,
      );
      expect(await ids(temp, world.people.T)).toEqual(named('pv', 'weekend'));
      await prisma.userRoleGrant.updateMany({
        where: { userId: temp.user.id, revokedAt: null },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      expect(await ids(temp, world.people.T)).toBe(403);
      const expired = await scopedActor(
        app,
        'Expiring docs reader',
        role,
        'PROGRAM',
        world.programs.weekend,
      );
      await prisma.userRoleGrant.updateMany({
        where: { userId: expired.user.id },
        data: { validUntil: new Date(Date.now() - 1000) },
      });
      expect(await ids(expired, world.people.T)).toBe(403);
    });

    it('supervision or oversight alone gives no document access', async () => {
      const coordinator = a.coordinatorC as Actor;
      expect(await ids(coordinator, world.people.T)).toBe(403);
    });

    it('transfer protection: documents filed under the previous program stay with it', async () => {
      // A fresh assignment for V, a document linked to it under Weekend, then a transfer.
      const owner = a.owner as Actor;
      const linked = await upload(owner, world.people.V, cat.hidden, {
        assignmentId: world.assignments.vWeekend,
      });
      // Decision 14: a person-level document in a programVisible category, filed before the
      // transfer, has no transfer cut-off.
      const personLevel = await upload(owner, world.people.V, cat.programVisible, {
        expiresOn: addDays(today, 300),
      });
      const before = await ids(a.weekendDocs as Actor, world.people.V);
      expect(before).toContain(linked.id);
      expect(before).toContain(personLevel.id);
      // The School manager does not cover V before the transfer.
      expect(await ids(a.schoolDocs as Actor, world.people.V)).toBe(404);
      const row = await prisma.assignment.findUniqueOrThrow({
        where: { id: world.assignments.vWeekend },
      });
      w.ok(
        await w.call(a.safeguarding as Actor, 'patch', `/assignments/${row.id}`, {
          version: row.version,
          programId: world.programs.school,
          reason: 'Synthetic transfer',
        }),
        200,
      );
      // The School manager now covers the assignment but not the earlier document.
      const school = await ids(a.schoolDocs as Actor, world.people.V);
      expect(school).not.toContain(linked.id);
      // ...but follows the approved category setting for the person-level document.
      expect(school).toContain(personLevel.id);
      // Its content is reachable too, while the transferred-away document's is not.
      expect(
        (await d.download(a.schoolDocs as Actor, personLevel.id, personLevel.versionId)).status,
      ).toBe(200);
      expect((await d.download(a.schoolDocs as Actor, linked.id, linked.versionId)).status).toBe(
        404,
      );
      // The Weekend manager no longer covers the assignment either.
      const weekend = await ids(a.weekendDocs as Actor, world.people.V);
      expect(Array.isArray(weekend) ? weekend : []).not.toContain(linked.id);
      // Organization readers keep it.
      expect(await ids(a.admin as Actor, world.people.V)).toContain(linked.id);
      // A document filed after the transfer is visible to the new program.
      const after = await upload(owner, world.people.V, cat.hidden, {
        assignmentId: world.assignments.vWeekend,
      });
      expect(await ids(a.schoolDocs as Actor, world.people.V)).toContain(after.id);
    });
  });

  describe('Decision 13: qualification visibility is not evidence visibility', () => {
    let typeId: string;
    let qualificationId: string;

    const qualificationsOf = async (actor: Actor) => {
      const res = await w.call(actor, 'get', `/people/${world.people.T}/qualifications`);
      w.ok(res, 200);
      return { body: qualificationListResponseSchema.parse(res.body), text: res.text };
    };

    beforeAll(async () => {
      const owner = a.owner as Actor;
      typeId = (
        w.ok(
          await w.call(owner, 'post', '/organization/qualification-types', {
            name: `Evidence check ${w.letters()}`,
          }),
          201,
        ).body as { id: string }
      ).id;
      // A requirement for Weekend work only (eligibility narrowing).
      w.ok(
        await w.call(owner, 'post', '/organization/eligibility-requirements', {
          enforcement: 'ADVISORY',
          qualificationTypeId: typeId,
          programId: world.programs.weekend,
          startDate: addDays(today, -30),
        }),
        201,
      );
      qualificationId = (
        w.ok(
          await w.call(owner, 'post', `/people/${world.people.T}/qualifications`, {
            qualificationTypeId: typeId,
            expiresOn: addDays(today, 400),
          }),
          201,
        ).body as { id: string }
      ).id;
      // Verified by someone who may see everything, citing restricted, Weekend-linked and
      // person-level (program-visible) evidence.
      w.ok(
        await w.call(
          a.safeguardingOfficer as Actor,
          'post',
          `/qualifications/${qualificationId}/verifications`,
          {
            qualificationVersion: 1,
            decision: 'VERIFIED',
            method: 'ORIGINAL_SIGHTED',
            evidenceVersionIds: [
              doc.restricted!.versionId,
              doc.weekend!.versionId,
              doc.pv!.versionId,
            ],
          },
        ),
        201,
      );
    });

    it('each reader sees the qualification but only the evidence they may see', async () => {
      const expectations: [string, string[]][] = [
        ['safeguardingOfficer', ['restricted', 'weekend', 'pv']],
        ['owner', ['restricted', 'weekend', 'pv']],
        ['admin', ['weekend', 'pv']],
        ['hrOfficer', ['weekend', 'pv']],
        ['weekendDocs', ['weekend', 'pv']],
        ['supervisorDocs', ['weekend', 'pv']],
        ['schoolDocs', ['pv']],
      ];
      for (const [actor, visible] of expectations) {
        const { body, text } = await qualificationsOf(a[actor] as Actor);
        const q = body.items.find((i) => i.id === qualificationId);
        expect({ actor, found: q !== undefined }).toEqual({ actor, found: true });
        expect({
          actor,
          evidence: [...(q?.currentVerification?.evidenceVersionIds ?? [])].sort(),
        }).toEqual({
          actor,
          evidence: visible.map((n) => doc[n]!.versionId).sort(),
        });
        // Hidden evidence ids appear nowhere in the response.
        for (const name of ['restricted', 'weekend', 'pv'].filter((n) => !visible.includes(n))) {
          expect({ actor, leaked: text.includes(doc[name]!.versionId) }).toEqual({
            actor,
            leaked: false,
          });
        }
      }
    });

    it('hidden evidence stays unreachable through document routes', async () => {
      const school = a.schoolDocs as Actor;
      for (const name of ['restricted', 'weekend']) {
        const target = doc[name]!;
        expect((await d.download(school, target.id, target.versionId)).status).toBe(404);
        expect((await w.call(school, 'get', `/documents/${target.id}/versions`)).status).toBe(404);
      }
      const weekend = a.weekendDocs as Actor;
      expect(
        (await d.download(weekend, doc.restricted!.id, doc.restricted!.versionId)).status,
      ).toBe(404);
    });

    it('a program verifier cannot cite restricted or other-program evidence', async () => {
      const owner = a.owner as Actor;
      const fresh = w.ok(
        await w.call(owner, 'post', `/people/${world.people.T}/qualifications`, {
          qualificationTypeId: typeId,
          expiresOn: addDays(today, 500),
        }),
        201,
      ).body as { id: string };
      const path = `/qualifications/${fresh.id}/verifications`;
      for (const name of ['restricted', 'weekend']) {
        w.problem(
          await w.call(a.schoolDocs as Actor, 'post', path, {
            qualificationVersion: 1,
            decision: 'VERIFIED',
            method: 'COPY_REVIEWED',
            evidenceVersionIds: [doc[name]!.versionId],
          }),
          400,
          'VALIDATION_FAILED',
        );
      }
      expect(
        await prisma.qualificationVerification.count({ where: { qualificationId: fresh.id } }),
      ).toBe(0);
      const ok = w.ok(
        await w.call(a.schoolDocs as Actor, 'post', path, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'COPY_REVIEWED',
          evidenceVersionIds: [doc.pv!.versionId],
        }),
        201,
      ).body as { evidenceVersionIds: string[] };
      expect(ok.evidenceVersionIds).toEqual([doc.pv!.versionId]);
    });

    it('eligibility stays narrowed to the assignments the reader covers', async () => {
      const eligibility = async (actor: Actor) =>
        eligibilityResponseSchema
          .parse(
            w.ok(await w.call(actor, 'get', `/people/${world.people.T}/eligibility`), 200).body,
          )
          .items.filter((i) => i.qualificationType.id === typeId);
      expect(await eligibility(a.weekendDocs as Actor)).toEqual([
        expect.objectContaining({ assignmentIds: [world.assignments.tWeekend], state: 'MET' }),
      ]);
      // The School manager sees the qualification, but no Weekend requirement through it.
      expect(await eligibility(a.schoolDocs as Actor)).toEqual([]);
    });
  });

  describe('security review fixes', () => {
    it('H1: organization.manage alone cannot change who sees restricted documents', async () => {
      const admin = a.admin as Actor;
      const restricted = await prisma.documentCategory.findUniqueOrThrow({
        where: { id: cat.restricted },
      });
      for (const change of [{ restricted: false }, { selfServiceVisibility: 'VISIBLE' }]) {
        w.problem(
          await w.call(admin, 'patch', `/organization/document-categories/${cat.restricted}`, {
            version: restricted.version,
            reason: 'Synthetic attempt',
            ...change,
          }),
          403,
          'FORBIDDEN',
        );
      }
      // Restricting a category also needs it, and so does creating a self-visible restricted one.
      const plain = await category({});
      w.problem(
        await w.call(admin, 'patch', `/organization/document-categories/${plain}`, {
          version: 1,
          reason: 'Synthetic attempt',
          restricted: true,
        }),
        403,
        'FORBIDDEN',
      );
      w.problem(
        await w.call(admin, 'post', '/organization/document-categories', {
          name: `Restricted self ${w.letters()}`,
          restricted: true,
          selfServiceVisibility: 'VISIBLE',
        }),
        403,
        'FORBIDDEN',
      );
      // Non-access changes stay ordinary configuration.
      w.ok(
        await w.call(admin, 'patch', `/organization/document-categories/${plain}`, {
          version: 1,
          reason: 'Synthetic rename',
          description: 'Synthetic description',
        }),
        200,
      );
      // The Owner (organization-wide read_restricted) may.
      w.ok(
        await w.call(a.owner as Actor, 'patch', `/organization/document-categories/${plain}`, {
          version: 2,
          reason: 'Synthetic restriction',
          restricted: true,
        }),
        200,
      );
    });

    it('M2: an idempotent replay is refused once the caller no longer sees the document', async () => {
      const role = await customRole(
        app,
        'Two-program docs',
        ['workforce.read', 'documents.read', 'documents.manage'],
        ['PROGRAM'],
      );
      const actor = await scopedActor(
        app,
        'Two-program manager',
        role,
        'PROGRAM',
        world.programs.school,
      );
      const weekendGrant = await grantRole(app, actor.user.id, { id: role }, 'PROGRAM', {
        scopeId: world.programs.weekend,
      });
      void weekendGrant;
      const key = randomUUID();
      const file = syntheticPdf();
      const meta = {
        categoryId: cat.hidden,
        title: 'Replay',
        assignmentId: world.assignments.tSchool,
      };
      expect((await d.upload(actor, world.people.T, meta, file, { key })).status).toBe(201);
      expect((await d.upload(actor, world.people.T, meta, file, { key })).status).toBe(201);
      await prisma.userRoleGrant.updateMany({
        where: { userId: actor.user.id, scopeId: world.programs.school },
        data: { revokedAt: new Date(), revocationReason: 'REVOKED' },
      });
      // The Weekend grant still passes the route guard; the stored School response is not replayed.
      const replay = await d.upload(actor, world.people.T, meta, file, { key });
      expect(replay.status).toBe(404);
    });
  });

  describe('versions, verification, archive', () => {
    it('adds versions, refuses the identical file, and keeps every version', async () => {
      const owner = a.owner as Actor;
      const first = await upload(owner, world.people.I, cat.hidden, {}, syntheticPdf());
      const file = syntheticJpeg();
      const v2 = await d.addVersion(owner, first.id, { version: 1 }, file, {
        filename: '../../etc/passwd photo.jpg',
        contentType: 'image/jpeg',
      });
      expect(v2.status).toBe(201);
      const body = workforceDocumentSchema.parse(v2.body);
      expect(body.versionCount).toBe(2);
      expect(body.currentVersion.mediaType).toBe('image/jpeg');
      expect(body.currentVersion.filename).toBe('passwd photo.jpg');
      expect(body.currentVersion.sha256).toBe(createHash('sha256').update(file).digest('hex'));
      expect(body.currentVersion.scanStatus).toBe('NOT_SCANNED');
      // The same bytes as the current version: 409.
      const same = await d.addVersion(owner, first.id, { version: body.version }, file, {
        filename: 'again.jpg',
        contentType: 'image/jpeg',
      });
      expect(same.status).toBe(409);
      // A stale document version: 409.
      const stale = await d.addVersion(owner, first.id, { version: 1 }, syntheticPdf());
      expect(stale.status).toBe(409);
      const list = documentVersionListResponseSchema.parse(
        w.ok(await w.call(owner, 'get', `/documents/${first.id}/versions?limit=1`), 200).body,
      );
      expect(list.items.map((v) => v.versionNumber)).toEqual([2]);
      expect(list.nextCursor).not.toBeNull();
      const page2 = documentVersionListResponseSchema.parse(
        w.ok(
          await w.call(
            owner,
            'get',
            `/documents/${first.id}/versions?limit=1&cursor=${list.nextCursor}`,
          ),
          200,
        ).body,
      );
      expect(page2.items.map((v) => v.versionNumber)).toEqual([1]);
      expect(page2.nextCursor).toBeNull();
      // Downloads: attachment, nosniff, no-store, exact bytes.
      const res = await d.download(owner, first.id, body.currentVersion.id);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="passwd photo.jpg"/,
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(Buffer.compare(res.body as Buffer, file)).toBe(0);
    });

    it('verifies, refuses self-verification, and revokes only after verification', async () => {
      const owner = a.owner as Actor;
      const hr = a.hrOfficer as Actor;
      const target = await upload(hr, world.people.I, cat.hidden);
      const path = `/documents/${target.id}/versions/${target.versionId}/verifications`;
      // The uploader cannot verify their own upload: 403, audited.
      w.problem(
        await w.call(hr, 'post', path, { decision: 'VERIFIED', method: 'ORIGINAL_SIGHTED' }),
        403,
        'FORBIDDEN',
      );
      const refusal = await prisma.auditEvent.findFirst({
        where: { action: 'access.escalation_blocked', actorUserId: hr.user.id },
        orderBy: { occurredAt: 'desc' },
      });
      expect(refusal?.details).toMatchObject({ reason: 'self_verification' });
      // REVOKED before VERIFIED: 409. A note is required unless VERIFIED: 400.
      w.problem(
        await w.call(owner, 'post', path, { decision: 'REVOKED', method: 'OTHER', note: 'x' }),
        409,
        'CONFLICT',
      );
      w.problem(
        await w.call(owner, 'post', path, { decision: 'REJECTED', method: 'OTHER' }),
        400,
        'VALIDATION_FAILED',
      );
      const ok = w.ok(
        await w.call(owner, 'post', path, { decision: 'VERIFIED', method: 'ORIGINAL_SIGHTED' }),
        201,
      );
      expect(ok.body).toMatchObject({ decision: 'VERIFIED', decidedById: owner.user.id });
      w.problem(
        await w.call(owner, 'post', path, { decision: 'VERIFIED', method: 'OTHER' }),
        409,
        'CONFLICT',
      );
      w.ok(
        await w.call(owner, 'post', path, {
          decision: 'REVOKED',
          method: 'OTHER',
          note: 'Synthetic revocation',
        }),
        201,
      );
      // Admin has no documents.verify (P12c).
      w.problem(
        await w.call(a.admin as Actor, 'post', path, { decision: 'VERIFIED', method: 'OTHER' }),
        403,
        'FORBIDDEN',
      );
      // The Person themselves cannot verify (through the account link).
      const own = await upload(owner, world.people.T, cat.hidden);
      const tVerifier = await actorWithPermissions(
        app,
        ['documents.read', 'documents.verify', 'workforce.read'],
        'T as verifier',
      );
      await prisma.user.update({ where: { id: a.employeeT!.user.id }, data: { personId: null } });
      await prisma.user.update({
        where: { id: tVerifier.user.id },
        data: { personId: world.people.T },
      });
      w.problem(
        await w.call(
          tVerifier,
          'post',
          `/documents/${own.id}/versions/${own.versionId}/verifications`,
          {
            decision: 'VERIFIED',
            method: 'OTHER',
          },
        ),
        403,
        'FORBIDDEN',
      );
      await prisma.user.update({ where: { id: tVerifier.user.id }, data: { personId: null } });
      await prisma.user.update({
        where: { id: a.employeeT!.user.id },
        data: { personId: world.people.T },
      });
    });

    it('archives with version and reason; archived documents gain no versions or decisions', async () => {
      const owner = a.owner as Actor;
      const target = await upload(owner, world.people.I, cat.hidden);
      w.problem(
        await w.call(owner, 'post', `/documents/${target.id}/archive`, { version: 9, reason: 'x' }),
        409,
        'CONFLICT',
      );
      const archived = workforceDocumentSchema.parse(
        w.ok(
          await w.call(owner, 'post', `/documents/${target.id}/archive`, {
            version: 1,
            reason: 'Superseded (synthetic)',
          }),
          200,
        ).body,
      );
      expect(archived.status).toBe('ARCHIVED');
      expect(
        (await d.addVersion(owner, target.id, { version: archived.version }, syntheticPdf()))
          .status,
      ).toBe(409);
      w.problem(
        await w.call(
          a.hrOfficer as Actor,
          'post',
          `/documents/${target.id}/versions/${target.versionId}/verifications`,
          {
            decision: 'VERIFIED',
            method: 'OTHER',
          },
        ),
        409,
        'CONFLICT',
      );
      const active = await w.call(
        owner,
        'get',
        `/people/${world.people.I}/documents?status=ACTIVE&pageSize=100`,
      );
      expect(documentListResponseSchema.parse(active.body).items.map((i) => i.id)).not.toContain(
        target.id,
      );
    });

    it('requires an expiry when the category does, and validates metadata', async () => {
      const owner = a.owner as Actor;
      const res = await d.upload(
        owner,
        world.people.I,
        { categoryId: cat.programVisible, title: 'x' },
        syntheticPdf(),
      );
      expect(res.status).toBe(400);
      expect((await d.upload(owner, world.people.I, '{not json', syntheticPdf())).status).toBe(400);
      expect(
        (
          await d.upload(
            owner,
            world.people.I,
            { categoryId: cat.hidden, title: 'x', extra: 1 },
            syntheticPdf(),
          )
        ).status,
      ).toBe(400);
      expect(
        (await d.upload(owner, world.people.I, { categoryId: cat.hidden, title: 'x' }, null))
          .status,
      ).toBe(400);
      expect(
        (
          await d.upload(
            owner,
            world.people.I,
            { categoryId: cat.hidden, title: 'x', assignmentId: world.assignments.tSchool },
            syntheticPdf(),
          )
        ).status,
      ).toBe(400);
    });
  });

  describe('expiring documents', () => {
    it('lists expiring documents the caller may see; counts match; no leaks', async () => {
      const get = async (actor: Actor) =>
        expiringDocumentsResponseSchema.parse(
          w.ok(await w.call(actor, 'get', '/documents/expiring?withinDays=30&pageSize=100'), 200)
            .body,
        );
      const owner = await get(a.owner as Actor);
      const ownerIds = owner.items.map((i) => i.id);
      expect(ownerIds).toEqual(expect.arrayContaining([doc.pv!.id, doc.minor!.id]));
      expect(owner.total).toBe(owner.items.length);
      const weekend = await get(a.weekendDocs as Actor);
      expect(weekend.items.map((i) => i.id)).toContain(doc.pv!.id);
      // The minor is hidden from a manager without read_minors, in items AND total.
      expect(weekend.items.map((i) => i.id)).not.toContain(doc.minor!.id);
      expect(weekend.total).toBe(weekend.items.length);
      const pv = owner.items.find((i) => i.id === doc.pv!.id);
      expect(pv).toMatchObject({
        kind: 'document',
        daysRemaining: 20,
        expiresOn: addDays(today, 20),
      });
      w.problem(
        await w.call(a.owner as Actor, 'get', '/documents/expiring?withinDays=181'),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(await w.call(a.payroll as Actor, 'get', '/documents/expiring'), 403, 'FORBIDDEN');
    });
  });

  describe('audit', () => {
    it('records uploads without file names or titles, and every download', async () => {
      const uploaded = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.document.uploaded', subjectId: doc.pv!.id },
      });
      const text = JSON.stringify(uploaded);
      expect(text).not.toContain('synthetic.pdf');
      expect(text).not.toContain('Synthetic"');
      expect(uploaded.details).toMatchObject({
        personId: world.people.T,
        mediaType: 'application/pdf',
      });
      expect(typeof (uploaded.details as { sizeBytes?: unknown }).sizeBytes).toBe('number');
      const downloads = await prisma.auditEvent.count({
        where: { action: 'workforce.document.downloaded' },
      });
      expect(downloads).toBeGreaterThan(0);
    });

    it('stores nothing outside the memory store and exposes no keys', async () => {
      const res = w.ok(
        await w.call(a.owner as Actor, 'get', `/people/${world.people.T}/documents`),
        200,
      );
      expect(res.text).not.toMatch(/doc-[0-9a-f]{8}-|mem-|objectKey|providerRef/);
      expect(store.size).toBeGreaterThan(0);
    });
  });
});
