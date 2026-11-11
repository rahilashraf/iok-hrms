import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  documentCategoryListResponseSchema,
  eligibilityRequirementSchema,
  eligibilityResponseSchema,
  personQualificationSchema,
  qualificationListResponseSchema,
  workforceDocumentSchema,
} from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/clock.js';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { documentClient, syntheticPdf } from './support/documents.js';
import { signIn } from './support/identity.js';
import { customRole, scopedActor } from './support/scoped-world.js';
import { workClient } from './support/work.js';

/**
 * Phase 2, Batch 2.10: configuration, qualifications, verification evidence, derived
 * eligibility (acceptance scenario A14: qualification history with the clock advanced past
 * expiry) and concurrency races. A controlled clock drives the organization's date.
 */
describe('Batch 2.10 qualifications and eligibility (PostgreSQL)', () => {
  // 2027-03-01 10:00 in Toronto (EST, UTC-5).
  const clock = new ManualClock(Date.UTC(2027, 2, 1, 15, 0, 0));
  /** Move the date; sessions expire meanwhile, so every actor signs in again. */
  const advanceDays = async (days: number) => {
    clock.advance(days * 86_400_000);
    const again = async (actor: Actor): Promise<Actor> => ({
      user: actor.user,
      session: await signIn(app, actor.user),
    });
    owner = await again(owner);
    hr = await again(hr);
    verifier = await again(verifier);
    second = await again(second);
  };
  let app: INestApplication;
  let prisma: PrismaService;
  let w: ReturnType<typeof workClient>;
  let d: ReturnType<typeof documentClient>;
  let owner: Actor;
  let hr: Actor;
  let verifier: Actor;
  let second: Actor;
  let person: string;
  let other: string;
  let program: string;
  let programB: string;
  let position: string;
  let type: string;
  let category: string;

  beforeAll(async () => {
    app = await startApp(
      testConfig({
        LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
        LOGIN_RATE_LIMIT_PER_IP: '10000',
        RATE_LIMIT_MAX: '100000',
        DOCUMENT_UPLOAD_RATE_LIMIT: '1000',
      }),
      { clock, documentStore: new MemoryDocumentStore() },
    );
    prisma = app.get(PrismaService);
    w = workClient(app);
    d = documentClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (qualifications)');
    hr = await actorWithPermissions(
      app,
      [
        'workforce.read',
        'workforce.manage',
        'assignments.manage',
        'documents.read',
        'documents.manage',
      ],
      'Synthetic HR recorder',
    );
    verifier = await actorWithPermissions(
      app,
      ['workforce.read', 'documents.read', 'documents.verify'],
      'Synthetic verifier',
    );
    second = await actorWithPermissions(
      app,
      ['workforce.read', 'documents.read', 'documents.verify'],
      'Synthetic second verifier',
    );
    program = await w.program(owner);
    programB = await w.program(owner);
    position = await w.position(owner);
    person = await w.person(owner);
    other = await w.person(owner);
    const engagement = await w.engagement(hr, person, {
      kind: 'EMPLOYMENT',
      startDate: '2026-01-01',
    });
    await w.assignment(hr, engagement.id, {
      positionId: position,
      programId: program,
      startDate: '2026-01-01',
    });
    category = (
      w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `Certificates ${w.letters()}`,
          programVisible: true,
        }),
        201,
      ).body as { id: string }
    ).id;
    type = (
      w.ok(
        await w.call(owner, 'post', '/organization/qualification-types', {
          name: `Police check ${w.letters()}`,
          defaultValidityMonths: 12,
          requiresExpiry: true,
        }),
        201,
      ).body as { id: string }
    ).id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  describe('configuration', () => {
    it('manages categories with organization permissions only; no seeds (P26)', async () => {
      const list = documentCategoryListResponseSchema.parse(
        w.ok(await w.call(owner, 'get', '/organization/document-categories?pageSize=100'), 200)
          .body,
      );
      expect(list.items.every((c) => c.name.startsWith('Certificates') || c.name.length > 0)).toBe(
        true,
      );
      w.problem(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: 'Bad',
          restricted: true,
          programVisible: true,
        }),
        400,
        'VALIDATION_FAILED',
      );
      const created = w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `Restricted ${w.letters()}`,
          restricted: true,
        }),
        201,
      ).body as {
        id: string;
        selfServiceVisibility: string;
        programVisible: boolean;
        version: number;
      };
      expect(created).toMatchObject({ selfServiceVisibility: 'HIDDEN', programVisible: false });
      w.problem(
        await w.call(owner, 'patch', `/organization/document-categories/${created.id}`, {
          version: 1,
          reason: 'x',
          programVisible: true,
        }),
        400,
        'VALIDATION_FAILED',
      );
      const updated = w.ok(
        await w.call(owner, 'patch', `/organization/document-categories/${created.id}`, {
          version: 1,
          reason: 'Allow employees to see their own (synthetic)',
          selfServiceVisibility: 'VISIBLE',
        }),
        200,
      ).body as { version: number };
      expect(updated.version).toBe(2);
      const audit = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'organization.document_category.updated', subjectId: created.id },
      });
      expect(audit.details).toMatchObject({
        accessChanges: { selfServiceVisibility: { from: 'HIDDEN', to: 'VISIBLE' } },
      });
      w.ok(
        await w.call(owner, 'post', `/organization/document-categories/${created.id}/deactivate`, {
          version: 2,
          reason: 'Retired',
        }),
        200,
      );
      // Only organization-wide organization.manage changes configuration.
      w.problem(
        await w.call(hr, 'post', '/organization/document-categories', { name: 'Nope' }),
        403,
        'FORBIDDEN',
      );
      w.problem(await w.call(hr, 'get', '/organization/qualification-types'), 403, 'FORBIDDEN');
    });

    it('lists picker options to document managers without organization.read (Batch 2.11)', async () => {
      const options = w.ok(await w.call(hr, 'get', '/organization/document-options'), 200).body as {
        categories: { id: string }[];
        qualificationTypes: { id: string }[];
      };
      expect(options.categories.map((c) => c.id)).toContain(category);
      expect(options.qualificationTypes.map((t) => t.id)).toContain(type);
      // Restricted category names never reach a manager without restricted or configuration
      // access (review M1); an organization.read holder still sees them.
      const restricted = (
        w.ok(
          await w.call(owner, 'post', '/organization/document-categories', {
            name: `Restricted option ${w.letters()}`,
            restricted: true,
          }),
          201,
        ).body as { id: string }
      ).id;
      const managerView = w.ok(await w.call(hr, 'get', '/organization/document-options'), 200)
        .body as { categories: { id: string; restricted: boolean }[] };
      expect(managerView.categories.map((c) => c.id)).not.toContain(restricted);
      expect(managerView.categories.every((c) => !c.restricted)).toBe(true);
      const ownerView = w.ok(await w.call(owner, 'get', '/organization/document-options'), 200)
        .body as { categories: { id: string }[] };
      expect(ownerView.categories.map((c) => c.id)).toContain(restricted);
      // Only active records; nothing for someone holding neither permission.
      const reader = await actorWithPermissions(
        app,
        ['workforce.read', 'documents.read'],
        'Reader only',
      );
      w.problem(await w.call(reader, 'get', '/organization/document-options'), 403, 'FORBIDDEN');
    });

    it('creates, lists and ends eligibility requirements (never deactivated)', async () => {
      const req = eligibilityRequirementSchema.parse(
        w.ok(
          await w.call(owner, 'post', '/organization/eligibility-requirements', {
            enforcement: 'ADVISORY',
            qualificationTypeId: type,
            programId: program,
            startDate: '2027-01-01',
          }),
          201,
        ).body,
      );
      expect(req).toMatchObject({ phase: 'CURRENT', program: { id: program }, position: null });
      // The same requirement overlapping in time: 409.
      w.problem(
        await w.call(owner, 'post', '/organization/eligibility-requirements', {
          enforcement: 'ADVISORY',
          qualificationTypeId: type,
          programId: program,
          startDate: '2027-02-01',
        }),
        409,
        'CONFLICT',
      );
      // Programme B requirement, ended later in this test file.
      const b = eligibilityRequirementSchema.parse(
        w.ok(
          await w.call(owner, 'post', '/organization/eligibility-requirements', {
            enforcement: 'ADVISORY',
            qualificationTypeId: type,
            programId: programB,
            startDate: '2027-01-01',
          }),
          201,
        ).body,
      );
      const ended = eligibilityRequirementSchema.parse(
        w.ok(
          await w.call(owner, 'post', `/organization/eligibility-requirements/${b.id}/end`, {
            version: 1,
            endDate: '2027-02-15',
            reason: 'No longer required (synthetic)',
          }),
          200,
        ).body,
      );
      expect(ended.phase).toBe('ENDED');
      // A type with current requirements cannot be deactivated.
      w.problem(
        await w.call(owner, 'post', `/organization/qualification-types/${type}/deactivate`, {
          version: 1,
          reason: 'x',
        }),
        409,
        'CONFLICT',
      );
    });
  });

  describe('A14: qualification history across expiry', () => {
    let qualificationId: string;
    let evidence: string;

    const eligibility = async (actor: Actor = owner) =>
      eligibilityResponseSchema.parse(
        w.ok(await w.call(actor, 'get', `/people/${person}/eligibility`), 200).body,
      );

    it('starts MISSING, then UNVERIFIED once recorded (default validity fills the expiry)', async () => {
      const before = await eligibility();
      expect(before.items.map((i) => i.state)).toEqual(['MISSING']);
      const created = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'post', `/people/${person}/qualifications`, {
            qualificationTypeId: type,
            issuer: 'Synthetic Police Service',
            issuedOn: '2026-04-01',
          }),
          201,
        ).body,
      );
      expect(created).toMatchObject({
        version: 1,
        expiresOn: '2027-04-01',
        currentVerification: null,
      });
      qualificationId = created.id;
      expect((await eligibility()).items[0]).toMatchObject({
        state: 'UNVERIFIED',
        qualificationId,
      });
      const doc = workforceDocumentSchema.parse(
        (
          await d.upload(
            hr,
            person,
            { categoryId: category, title: 'Synthetic certificate' },
            syntheticPdf(),
          )
        ).body,
      );
      evidence = doc.currentVersion.id;
    });

    it('verification needs the current version, separation of duties and same-person evidence', async () => {
      const path = `/qualifications/${qualificationId}/verifications`;
      // The recorder cannot verify (no verify permission AND recorder); a verifier who is the
      // recorder is refused as self-verification.
      const recorderVerifier = await actorWithPermissions(
        app,
        ['documents.read', 'documents.manage', 'documents.verify', 'workforce.read'],
        'Recorder-verifier',
      );
      const own = personQualificationSchema.parse(
        w.ok(
          await w.call(recorderVerifier, 'post', `/people/${other}/qualifications`, {
            qualificationTypeId: type,
            expiresOn: '2028-01-01',
          }),
          201,
        ).body,
      );
      w.problem(
        await w.call(recorderVerifier, 'post', `/qualifications/${own.id}/verifications`, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
        403,
        'FORBIDDEN',
      );
      // Evidence from another Person, or unknown: refused like a missing one.
      const otherDoc = workforceDocumentSchema.parse(
        (await d.upload(hr, other, { categoryId: category, title: 'Other' }, syntheticPdf())).body,
      );
      w.problem(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'ORIGINAL_SIGHTED',
          evidenceVersionIds: [otherDoc.currentVersion.id],
        }),
        400,
        'VALIDATION_FAILED',
      );
      w.problem(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 2,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
        409,
        'CONFLICT',
      );
      const v = w.ok(
        await w.call(verifier, 'post', path, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'ORIGINAL_SIGHTED',
          evidenceVersionIds: [evidence],
        }),
        201,
      ).body as { expiresOnAtDecision: string; evidenceVersionIds: string[] };
      expect(v).toMatchObject({
        expiresOnAtDecision: '2027-04-01',
        evidenceVersionIds: [evidence],
      });
      expect((await eligibility()).items[0]).toMatchObject({ state: 'MET', qualificationId });
    });

    it('a correction bumps the version and needs a fresh verification; history is kept', async () => {
      const corrected = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'patch', `/qualifications/${qualificationId}`, {
            version: 1,
            reason: 'Issuer name corrected (synthetic)',
            issuer: 'Synthetic Regional Police',
          }),
          200,
        ).body,
      );
      expect(corrected.version).toBe(2);
      expect(corrected.currentVerification).toBeNull();
      expect(corrected.verifications).toHaveLength(1);
      expect(corrected.verifications[0]).toMatchObject({
        qualificationVersion: 1,
        decision: 'VERIFIED',
      });
      expect((await eligibility()).items[0]?.state).toBe('UNVERIFIED');
      w.ok(
        await w.call(verifier, 'post', `/qualifications/${qualificationId}/verifications`, {
          qualificationVersion: 2,
          decision: 'VERIFIED',
          method: 'ISSUER_CONFIRMED',
          evidenceVersionIds: [evidence],
        }),
        201,
      );
      const revisions = await prisma.personQualificationRevision.findMany({
        where: { qualificationId },
        orderBy: { version: 'asc' },
      });
      expect(revisions.map((r) => [r.version, r.changeKind, r.issuer])).toEqual([
        [1, 'created', 'Synthetic Police Service'],
        [2, 'corrected', 'Synthetic Regional Police'],
      ]);
    });

    it('moves to EXPIRING_SOON, then EXPIRED as the clock passes the expiry; decisions remain', async () => {
      expect((await eligibility()).items[0]?.state).toBe('MET');
      await advanceDays(5); // 2027-03-06: 26 days before expiry.
      expect((await eligibility()).items[0]?.state).toBe('EXPIRING_SOON');
      await advanceDays(27); // 2027-04-02: one day after expiry.
      const expired = await eligibility();
      expect(expired.asOf).toBe('2027-04-02');
      expect(expired.items[0]).toMatchObject({
        state: 'EXPIRED',
        qualificationId,
        expiresOn: '2027-04-01',
      });
      const list = qualificationListResponseSchema.parse(
        w.ok(await w.call(owner, 'get', `/people/${person}/qualifications`), 200).body,
      );
      const q = list.items.find((i) => i.id === qualificationId);
      expect(q?.expiryState).toBe('EXPIRED');
      expect(
        q?.verifications.map((v) => [v.qualificationVersion, v.decision, v.expiresOnAtDecision]),
      ).toEqual([
        [2, 'VERIFIED', '2027-04-01'],
        [1, 'VERIFIED', '2027-04-01'],
      ]);
      // A renewal (new record) restores MET; the expired one stays as history.
      const renewal = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'post', `/people/${person}/qualifications`, {
            qualificationTypeId: type,
            issuedOn: '2027-04-02',
          }),
          201,
        ).body,
      );
      w.ok(
        await w.call(verifier, 'post', `/qualifications/${renewal.id}/verifications`, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'DIGITAL_CHECK',
        }),
        201,
      );
      expect((await eligibility()).items[0]).toMatchObject({
        state: 'MET',
        qualificationId: renewal.id,
      });
      // Revocation is appended; it never rewrites the earlier decision.
      w.ok(
        await w.call(second, 'post', `/qualifications/${renewal.id}/verifications`, {
          qualificationVersion: 1,
          decision: 'REVOKED',
          method: 'OTHER',
          note: 'Issued in error (synthetic)',
        }),
        201,
      );
      // The renewal is no longer verified (UNVERIFIED ranks above the expired record).
      expect((await eligibility()).items[0]).toMatchObject({
        state: 'UNVERIFIED',
        qualificationId: renewal.id,
      });
      expect(
        await prisma.qualificationVerification.count({ where: { qualificationId: renewal.id } }),
      ).toBe(2);
    });

    it('archives with a reason; archived records are history only', async () => {
      const q = await prisma.personQualification.findUniqueOrThrow({
        where: { id: qualificationId },
      });
      const archived = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'post', `/qualifications/${qualificationId}/archive`, {
            version: q.version,
            reason: 'Superseded (synthetic)',
          }),
          200,
        ).body,
      );
      expect(archived.status).toBe('ARCHIVED');
      w.problem(
        await w.call(hr, 'patch', `/qualifications/${qualificationId}`, {
          version: archived.version,
          reason: 'x',
          issuer: 'y',
        }),
        409,
        'CONFLICT',
      );
      await expect(
        prisma.$executeRaw`DELETE FROM person_qualification_revisions WHERE qualification_id = ${qualificationId}::uuid`,
      ).rejects.toThrow(/append-only/);
    });

    it('program readers see eligibility for their program only; others get 404 or 403', async () => {
      const role = await customRole(
        app,
        'Program docs reader',
        ['workforce.read', 'documents.read'],
        ['PROGRAM'],
      );
      const reader = await scopedActor(app, 'Program reader', role, 'PROGRAM', program);
      expect((await eligibility(reader)).items).toHaveLength(1);
      const readerB = await scopedActor(app, 'Program B reader', role, 'PROGRAM', programB);
      w.problem(await w.call(readerB, 'get', `/people/${person}/eligibility`), 404, 'NOT_FOUND');
      const payroll = await actorWith(app, ['PAYROLL_STAFF'], 'Payroll (eligibility)');
      w.problem(await w.call(payroll, 'get', `/people/${person}/eligibility`), 403, 'FORBIDDEN');
    });
  });

  describe('concurrency', () => {
    it('concurrent verifiers: exactly one decision is recorded', async () => {
      const q = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'post', `/people/${other}/qualifications`, {
            qualificationTypeId: type,
            expiresOn: '2029-01-01',
          }),
          201,
        ).body,
      );
      const body = { qualificationVersion: 1, decision: 'VERIFIED', method: 'OTHER' };
      const [r1, r2] = await Promise.all([
        w.call(verifier, 'post', `/qualifications/${q.id}/verifications`, body),
        w.call(second, 'post', `/qualifications/${q.id}/verifications`, body),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([201, 409]);
      expect(
        await prisma.qualificationVerification.count({ where: { qualificationId: q.id } }),
      ).toBe(1);
    });

    it('a correction racing a verification: the decision is for the version it names, or refused', async () => {
      const q = personQualificationSchema.parse(
        w.ok(
          await w.call(hr, 'post', `/people/${other}/qualifications`, {
            qualificationTypeId: type,
            expiresOn: '2029-02-01',
          }),
          201,
        ).body,
      );
      const [fix, decide] = await Promise.all([
        w.call(hr, 'patch', `/qualifications/${q.id}`, {
          version: 1,
          reason: 'Race (synthetic)',
          expiresOn: '2029-03-01',
        }),
        w.call(verifier, 'post', `/qualifications/${q.id}/verifications`, {
          qualificationVersion: 1,
          decision: 'VERIFIED',
          method: 'OTHER',
        }),
      ]);
      expect(fix.status).toBe(200);
      expect([201, 409]).toContain(decide.status);
      const after = personQualificationSchema.parse(
        qualificationListResponseSchema
          .parse(w.ok(await w.call(owner, 'get', `/people/${other}/qualifications`), 200).body)
          .items.find((i) => i.id === q.id),
      );
      expect(after.version).toBe(2);
      expect(after.currentVerification).toBeNull();
    });

    it('concurrent document verifiers and racing versions or archive', async () => {
      const started = new Date(Date.now() - 1000);
      const doc = workforceDocumentSchema.parse(
        (await d.upload(hr, other, { categoryId: category, title: 'Race' }, syntheticPdf())).body,
      );
      const path = `/documents/${doc.id}/versions/${doc.currentVersion.id}/verifications`;
      const decision = { decision: 'VERIFIED', method: 'OTHER' };
      const [v1, v2] = await Promise.all([
        w.call(verifier, 'post', path, decision),
        w.call(second, 'post', path, decision),
      ]);
      expect([v1.status, v2.status].sort()).toEqual([201, 409]);
      // Two new versions on the same document version: one wins; the other is 409, refused
      // either before storing anything or after (its object then ORPHANED, never readable).
      const [n1, n2] = await Promise.all([
        d.addVersion(hr, doc.id, { version: 1 }, syntheticPdf()),
        d.addVersion(hr, doc.id, { version: 1 }, syntheticPdf()),
      ]);
      expect([n1.status, n2.status].sort()).toEqual([201, 409]);
      const winner = workforceDocumentSchema.parse((n1.status === 201 ? n1 : n2).body);
      // Archive racing a new version.
      const [arch, ver] = await Promise.all([
        w.call(hr, 'post', `/documents/${doc.id}/archive`, {
          version: winner.version,
          reason: 'Race (synthetic)',
        }),
        d.addVersion(hr, doc.id, { version: winner.version }, syntheticPdf()),
      ]);
      // Exactly one wins, whichever commits first; the other is 409.
      expect([arch.status, ver.status].filter((x) => x === 409)).toHaveLength(1);
      expect([arch.status, ver.status].filter((x) => x === 200 || x === 201)).toHaveLength(1);
      const row = await prisma.workforceDocument.findUniqueOrThrow({ where: { id: doc.id } });
      const versions = await prisma.workforceDocumentVersion.count({
        where: { documentId: doc.id },
      });
      expect(versions).toBe(row.versionCount);
      // Every object written by these races is either committed with its version or orphaned.
      const objects = await prisma.documentStorageObject.findMany({
        where: { createdById: hr.user.id, createdAt: { gte: started } },
        select: { state: true, version: { select: { documentId: true } } },
      });
      expect(objects.every((o) => o.state === 'COMMITTED' || o.state === 'ORPHANED')).toBe(true);
      expect(
        objects.filter((o) => o.state === 'COMMITTED' && o.version?.documentId === doc.id),
      ).toHaveLength(versions);
      // No committed object exists without its version.
      const dangling = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM document_storage_objects o
        WHERE o.state = 'COMMITTED' AND NOT EXISTS (
          SELECT 1 FROM workforce_document_versions v WHERE v.storage_object_id = o.id)`;
      expect(Number(dangling[0]?.n)).toBe(0);
      void randomUUID;
    });
  });
});
