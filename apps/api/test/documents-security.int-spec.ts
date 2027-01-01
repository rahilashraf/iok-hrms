import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { workforceDocumentSchema } from '@iok/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from '../src/config/app-config.js';
import { DocumentReconciliationService } from '../src/documents/document-reconciliation.service.js';
import type {
  DocumentStore,
  PutRequest,
  StoredObject,
} from '../src/documents/storage/document-store.js';
import { StorageError } from '../src/documents/storage/document-store.js';
import { MemoryDocumentStore } from '../src/documents/storage/memory-store.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, TEST_ENV, testConfig } from './helpers.js';
import { type Actor, actorWith, actorWithPermissions } from './support/access.js';
import { documentClient, syntheticPdf, syntheticPng } from './support/documents.js';
import { workClient } from './support/work.js';

/** A memory store with a hook that runs after a successful put (simulating races). */
class HookedStore extends MemoryDocumentStore {
  afterPut: (() => Promise<void>) | null = null;
  override async put(request: PutRequest): Promise<StoredObject> {
    const stored = await super.put(request);
    const hook = this.afterPut;
    this.afterPut = null;
    if (hook) await hook();
    return stored;
  }
}

const quiet = {
  LOGIN_RATE_LIMIT_PER_ACCOUNT: '1000',
  LOGIN_RATE_LIMIT_PER_IP: '10000',
  RATE_LIMIT_MAX: '100000',
};

/**
 * Phase 2, Batch 2.10 security regressions: upload validation, idempotency, storage failures
 * and Drive/PostgreSQL consistency, orphan reconciliation, production gating and database
 * guards. Synthetic data and files only.
 */
describe('Batch 2.10 document security (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let store: HookedStore;
  let w: ReturnType<typeof workClient>;
  let d: ReturnType<typeof documentClient>;
  let owner: Actor;
  let hr: Actor;
  let outsider: Actor;
  let person: string;
  let other: string;
  let category: string;

  const objects = () => prisma.documentStorageObject.findMany({ orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    store = new HookedStore();
    app = await startApp(testConfig({ ...quiet, DOCUMENT_UPLOAD_RATE_LIMIT: '1000' }), {
      documentStore: store,
    });
    prisma = app.get(PrismaService);
    w = workClient(app);
    d = documentClient(app);
    owner = await actorWith(app, ['OWNER'], 'Synthetic Owner (security)');
    hr = await actorWithPermissions(
      app,
      ['workforce.read', 'documents.read', 'documents.manage', 'documents.verify'],
      'Synthetic HR (security)',
    );
    outsider = await actorWithPermissions(app, ['documents.manage'], 'Synthetic manage-only');
    person = await w.person(owner);
    other = await w.person(owner);
    category = (
      w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `Security ${w.letters()}`,
        }),
        201,
      ).body as { id: string }
    ).id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const meta = () => ({ categoryId: category, title: 'Synthetic' });

  describe('upload validation (P29)', () => {
    it('refuses forged types: HTML declared as PDF, PNG declared as PDF', async () => {
      const html = Buffer.from('<html><script>alert(1)</script></html>');
      const r1 = await d.upload(owner, person, meta(), html, { contentType: 'application/pdf' });
      expect(r1.status).toBe(415);
      const r2 = await d.upload(owner, person, meta(), syntheticPng(), {
        contentType: 'application/pdf',
        filename: 'x.pdf',
      });
      expect(r2.status).toBe(415);
    });

    it('refuses truncated and empty files', async () => {
      const pdf = syntheticPdf();
      const truncated = pdf.subarray(0, pdf.length - 12);
      expect((await d.upload(owner, person, meta(), truncated)).status).toBe(400);
      const png = syntheticPng();
      expect(
        (await d.upload(owner, person, meta(), png.subarray(0, 30), { contentType: 'image/png' }))
          .status,
      ).toBe(400);
      expect((await d.upload(owner, person, meta(), Buffer.alloc(0))).status).toBe(400);
    });

    it('refuses unsupported formats and non-multipart bodies', async () => {
      const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
      expect(
        (await d.upload(owner, person, meta(), gif, { contentType: 'image/gif' })).status,
      ).toBe(415);
      const json = await w.call(owner, 'post', `/people/${person}/documents`, { metadata: meta() });
      expect(json.status).toBe(415);
    });

    it('refuses files over 10 MB with 413, before storing anything', async () => {
      const before = store.size;
      const big = Buffer.concat([syntheticPdf(1024), Buffer.alloc(10 * 1024 * 1024)]);
      const res = await d.upload(owner, person, meta(), big);
      expect(res.status).toBe(413);
      expect(store.size).toBe(before);
    });

    it('stores nothing for a caller who cannot see the Person (404) or save the record (403)', async () => {
      const before = store.calls.length;
      expect((await d.upload(outsider, person, meta(), syntheticPdf())).status).toBe(404);
      const minor = await w.person(owner, 'KNOWN_MINOR');
      expect((await d.upload(hr, minor, meta(), syntheticPdf())).status).toBe(404);
      expect((await d.upload(hr, randomUUID(), meta(), syntheticPdf())).status).toBe(404);
      expect(store.calls.length).toBe(before);
    });
  });

  describe('idempotency and duplicates', () => {
    it('replays a repeated upload without storing the bytes again', async () => {
      const key = randomUUID();
      const file = syntheticPdf();
      const first = await d.upload(owner, person, meta(), file, { key });
      expect(first.status).toBe(201);
      const puts = store.calls.filter((c) => c.op === 'put').length;
      const again = await d.upload(owner, person, meta(), file, { key });
      expect(again.status).toBe(201);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(workforceDocumentSchema.parse(again.body).id).toBe(
        workforceDocumentSchema.parse(first.body).id,
      );
      expect(store.calls.filter((c) => c.op === 'put').length).toBe(puts);
      // The same key with different bytes: 409, nothing stored.
      const different = await d.upload(owner, person, meta(), syntheticPdf(), { key });
      expect(different.status).toBe(409);
      expect(store.calls.filter((c) => c.op === 'put').length).toBe(puts);
    });

    it('concurrent uploads with one key create one document; the loser object is orphaned', async () => {
      const key = randomUUID();
      const file = syntheticPdf();
      const [r1, r2] = await Promise.all([
        d.upload(owner, person, meta(), file, { key }),
        d.upload(owner, person, meta(), file, { key }),
      ]);
      expect([r1.status, r2.status]).toEqual([201, 201]);
      expect(workforceDocumentSchema.parse(r1.body).id).toBe(
        workforceDocumentSchema.parse(r2.body).id,
      );
      const docs = await prisma.workforceDocumentVersion.count({
        where: { sha256: workforceDocumentSchema.parse(r1.body).currentVersion.sha256 },
      });
      expect(docs).toBe(1);
      const rows = (await objects()).filter(
        (o) => o.sha256 === workforceDocumentSchema.parse(r1.body).currentVersion.sha256,
      );
      // Either the second request replayed before uploading (one object), or it uploaded and
      // its object was marked ORPHANED (never COMMITTED twice).
      expect(rows.filter((o) => o.state === 'COMMITTED')).toHaveLength(1);
      expect(rows.every((o) => o.state === 'COMMITTED' || o.state === 'ORPHANED')).toBe(true);
    });
  });

  describe('storage failures and consistency', () => {
    it('a store outage gives 503; the object is tracked as ORPHANED; no document', async () => {
      const before = await prisma.workforceDocument.count();
      store.failNext('put', new StorageError('UNAVAILABLE', 'synthetic outage', true));
      const res = await d.upload(owner, person, meta(), syntheticPdf());
      expect(res.status).toBe(503);
      expect(res.text).not.toContain('synthetic outage');
      expect(await prisma.workforceDocument.count()).toBe(before);
      const last = (await objects()).at(-1);
      expect(last).toMatchObject({ state: 'ORPHANED', failure: 'store_put_failed:UNAVAILABLE' });
    });

    it('revoked credentials (AUTH) give 503 and never leak details', async () => {
      store.failNext('put', new StorageError('AUTH', 'invalid_grant token=secret'));
      const res = await d.upload(owner, person, meta(), syntheticPdf());
      expect(res.status).toBe(503);
      expect(res.text).not.toMatch(/invalid_grant|secret/);
    });

    it('database failure after the store succeeded: the object is ORPHANED and never readable', async () => {
      const cat2 = w.ok(
        await w.call(owner, 'post', '/organization/document-categories', {
          name: `Race ${w.letters()}`,
        }),
        201,
      ).body as { id: string; version: number };
      // The category is deactivated after the bytes are stored, before the commit.
      store.afterPut = async () => {
        await prisma.documentCategory.update({
          where: { id: cat2.id },
          data: { status: 'INACTIVE', version: { increment: 1 } },
        });
      };
      const res = await d.upload(
        owner,
        person,
        { categoryId: cat2.id, title: 'x' },
        syntheticPdf(),
      );
      expect(res.status).toBe(400);
      const last = (await objects()).at(-1);
      expect(last).toMatchObject({ state: 'ORPHANED', failure: 'database_commit_failed' });
      expect(last?.providerRef).not.toBeNull();
      // An orphan can never back a version (database guard).
      await expect(
        prisma.$executeRaw`UPDATE document_storage_objects SET state = 'COMMITTED' WHERE id = ${last!.id}::uuid`,
      ).rejects.toThrow(/cannot change from ORPHANED to COMMITTED/);
    });

    it('files altered or deleted outside HRMS are detected on download (503, audited)', async () => {
      const up = workforceDocumentSchema.parse(
        (await d.upload(owner, person, meta(), syntheticPdf())).body,
      );
      const object = await prisma.documentStorageObject.findFirstOrThrow({
        where: { version: { id: up.currentVersion.id } },
      });
      store.tamper(object.objectKey, syntheticPdf());
      const altered = await d.download(owner, up.id, up.currentVersion.id);
      expect(altered.status).toBe(503);
      const event = await prisma.auditEvent.findFirstOrThrow({
        where: { action: 'workforce.document.content_unavailable', subjectId: up.id },
      });
      expect(event.details).toMatchObject({ failure: 'digest_mismatch' });
      store.remove(object.objectKey);
      const gone = await d.download(owner, up.id, up.currentVersion.id);
      expect(gone.status).toBe(503);
      // A provider outage on read is 503 too, and no "downloaded" event is recorded.
      const up2 = workforceDocumentSchema.parse(
        (await d.upload(owner, person, meta(), syntheticPdf())).body,
      );
      store.failNext('get', new StorageError('UNAVAILABLE', 'x', true));
      expect((await d.download(owner, up2.id, up2.currentVersion.id)).status).toBe(503);
      expect(
        await prisma.auditEvent.count({
          where: { action: 'workforce.document.downloaded', subjectId: up2.id },
        }),
      ).toBe(0);
    });

    it('reconciliation marks interrupted uploads, recovers references, reports unknown and altered objects', async () => {
      const service = app.get(DocumentReconciliationService);
      // An interrupted request: PENDING for hours, its object stored but its reference never saved.
      const key = `doc-${randomUUID()}`;
      const file = syntheticPdf();
      await store.put({
        objectKey: key,
        bytes: file,
        sha256: 'a'.repeat(64),
        mediaType: 'application/pdf',
      });
      const pending = await prisma.documentStorageObject.create({
        data: {
          provider: 'memory',
          objectKey: key,
          sha256: 'a'.repeat(64),
          sizeBytes: file.length,
          mediaType: 'application/pdf',
          createdById: owner.user.id,
          createdAt: new Date(Date.now() - 3 * 3_600_000),
        },
      });
      // An object no row knows (a database restored to an earlier point).
      const unknownKey = `doc-${randomUUID()}`;
      store.plant(unknownKey, syntheticPdf());
      // This test's own committed objects, one altered and one deleted outside HRMS, so the
      // integrity report does not depend on objects left by other tests or other files.
      const committedObjectOf = async () => {
        const up = workforceDocumentSchema.parse(
          (await d.upload(owner, person, meta(), syntheticPdf())).body,
        );
        return prisma.documentStorageObject.findFirstOrThrow({
          where: { version: { id: up.currentVersion.id } },
        });
      };
      const alteredObject = await committedObjectOf();
      store.tamper(alteredObject.objectKey, Buffer.concat([syntheticPdf(), Buffer.from('x')]));
      const deletedObject = await committedObjectOf();
      store.remove(deletedObject.objectKey);
      const report = await service.reconcile({ verify: true });
      expect(report.stalePendingOrphaned).toContain(pending.id);
      expect(report.referencesRecovered).toContain(pending.id);
      expect(report.unknownStoreObjects.map((u) => u.objectKey)).toContain(unknownKey);
      expect(report.orphansAwaitingReview.map((o) => o.id)).toContain(pending.id);
      // The altered and the deleted object are each reported, with their own failure.
      expect(report.integrityProblems).toContainEqual({
        storageObjectId: alteredObject.id,
        failure: 'altered',
      });
      expect(report.integrityProblems).toContainEqual({
        storageObjectId: deletedObject.id,
        failure: 'not_found',
      });
      const row = await prisma.documentStorageObject.findUniqueOrThrow({
        where: { id: pending.id },
      });
      expect(row).toMatchObject({ state: 'ORPHANED', providerRef: `mem-${key.slice(4)}` });
      // Nothing was deleted from the store.
      expect(await store.find(unknownKey)).not.toBeNull();
      // An administrator records the cleanup; RESOLVED is final.
      await service.resolveOrphan(
        pending.id,
        owner.user.id,
        'Removed by the Shared Drive administrator (synthetic)',
      );
      await expect(service.resolveOrphan(pending.id, owner.user.id, 'again')).rejects.toThrow();
      expect(
        await prisma.auditEvent.count({
          where: { action: 'workforce.document.storage_reconciled' },
        }),
      ).toBeGreaterThan(0);
    });
  });

  describe('database guards', () => {
    it('keeps versions immutable, decisions append-only and evidence same-person', async () => {
      const up = workforceDocumentSchema.parse(
        (await d.upload(owner, person, meta(), syntheticPdf())).body,
      );
      const versionId = up.currentVersion.id;
      await expect(
        prisma.$executeRaw`UPDATE workforce_document_versions SET filename = 'x.pdf' WHERE id = ${versionId}::uuid`,
      ).rejects.toThrow(/immutable/);
      await expect(
        prisma.$executeRaw`DELETE FROM workforce_document_versions WHERE id = ${versionId}::uuid`,
      ).rejects.toThrow(/never deleted/);
      // Only the scan status may change.
      await prisma.$executeRaw`UPDATE workforce_document_versions SET scan_status = 'PENDING' WHERE id = ${versionId}::uuid`;
      // The uploader cannot decide, even directly.
      await expect(
        prisma.documentVerification.create({
          data: {
            versionId,
            documentId: up.id,
            decision: 'VERIFIED',
            method: 'OTHER',
            decidedById: owner.user.id,
          },
        }),
      ).rejects.toThrow(/uploader cannot verify/);
      await expect(
        prisma.documentVerification.create({
          data: {
            versionId,
            documentId: up.id,
            decision: 'REVOKED',
            method: 'OTHER',
            note: 'x',
            decidedById: hr.user.id,
          },
        }),
      ).rejects.toThrow(/only a verified version can be revoked/);
      const v = await prisma.documentVerification.create({
        data: {
          versionId,
          documentId: up.id,
          decision: 'VERIFIED',
          method: 'OTHER',
          decidedById: hr.user.id,
        },
      });
      await expect(
        prisma.$executeRaw`DELETE FROM document_verifications WHERE id = ${v.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      await expect(
        prisma.$executeRaw`UPDATE document_verifications SET decision = 'REJECTED' WHERE id = ${v.id}::uuid`,
      ).rejects.toThrow(/append-only/);
      // Cross-Person evidence is impossible (composite foreign key).
      const type = (
        w.ok(
          await w.call(owner, 'post', '/organization/qualification-types', {
            name: `Guard ${w.letters()}`,
          }),
          201,
        ).body as { id: string }
      ).id;
      const q = w.ok(
        await w.call(owner, 'post', `/people/${other}/qualifications`, {
          qualificationTypeId: type,
        }),
        201,
      ).body as { id: string };
      await expect(
        prisma.$transaction(async (tx) => {
          const qv = await tx.qualificationVerification.create({
            data: {
              qualificationId: q.id,
              qualificationVersion: 1,
              personId: other,
              decision: 'VERIFIED',
              method: 'OTHER',
              decidedById: hr.user.id,
            },
          });
          await tx.$executeRaw`INSERT INTO qualification_evidence (verification_id, document_version_id, person_id)
            VALUES (${qv.id}::uuid, ${versionId}::uuid, ${other}::uuid)`;
        }),
      ).rejects.toThrow(/foreign key/);
      // A restricted category can never be program-visible.
      await expect(
        prisma.documentCategory.create({
          data: { name: `Bad ${w.letters()}`, restricted: true, programVisible: true },
        }),
      ).rejects.toThrow(/restricted_program_check/);
    });
  });
});

describe('Batch 2.10 document gating and limits', () => {
  it('production refuses memory and local storage at startup (P43)', () => {
    const base = {
      ...process.env,
      ...TEST_ENV,
      NODE_ENV: 'production',
      MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      KIOSK_PIN_PEPPER: randomBytes(32).toString('base64'),
      APP_PUBLIC_URL: 'https://hrms.example.org',
      ALLOWED_ORIGINS: 'https://hrms.example.org',
      TRUST_PROXY_HOPS: '1',
    };
    for (const storage of ['memory', 'local']) {
      expect(() => loadConfig({ ...base, DOCUMENT_STORAGE: storage })).toThrow(
        ConfigValidationError,
      );
    }
    expect(loadConfig({ ...base, DOCUMENT_STORAGE: 'none' }).documents.storage).toBe('none');
    expect(() => loadConfig({ ...base, DOCUMENT_STORAGE: 'google_drive' })).toThrow(
      /GOOGLE_DRIVE_SHARED_DRIVE_ID is required/,
    );
  });

  it('document routes answer 503 when storage is not configured, and in production', async () => {
    const none = await startApp(testConfig(quiet));
    try {
      const owner = await actorWith(none, ['OWNER'], 'Synthetic Owner (none)');
      const w = workClient(none);
      const res = await w.call(owner, 'get', `/people/${randomUUID()}/documents`);
      expect(res.status).toBe(503);
      // Configuration routes do not depend on storage.
      w.ok(await w.call(owner, 'get', '/organization/document-categories'), 200);
    } finally {
      await none.close();
    }
    const config = testConfig(quiet);
    const driveLike: DocumentStore = Object.assign(new MemoryDocumentStore(), {
      provider: 'google_drive' as const,
    });
    const prod = await startApp(
      {
        ...config,
        isProduction: true,
        documents: { ...config.documents, storage: 'google_drive', productionApproved: true },
      },
      { documentStore: driveLike },
    );
    try {
      const owner = await actorWith(prod, ['OWNER'], 'Synthetic Owner (prod gate)');
      const w = workClient(prod);
      const res = await w.call(owner, 'get', `/people/${randomUUID()}/documents`);
      expect(res.status).toBe(503);
      expect(res.text).toMatch(/malware scanning/);
      const up = await documentClient(prod).upload(
        owner,
        randomUUID(),
        { categoryId: randomUUID(), title: 'x' },
        syntheticPdf(),
      );
      expect(up.status).toBe(503);
    } finally {
      await prod.close();
    }
  });

  it('limits uploads per user (P29) with 429 and Retry-After', async () => {
    const limited = await startApp(testConfig({ ...quiet, DOCUMENT_UPLOAD_RATE_LIMIT: '3' }), {
      documentStore: new MemoryDocumentStore(),
    });
    try {
      const owner = await actorWith(limited, ['OWNER'], 'Synthetic Owner (rate)');
      const w = workClient(limited);
      const person = await w.person(owner);
      const category = (
        w.ok(
          await w.call(owner, 'post', '/organization/document-categories', {
            name: `Rate ${w.letters()}`,
          }),
          201,
        ).body as { id: string }
      ).id;
      const d = documentClient(limited);
      for (let i = 0; i < 3; i++) {
        expect(
          (await d.upload(owner, person, { categoryId: category, title: 't' }, syntheticPdf()))
            .status,
        ).toBe(201);
      }
      const res = await d.upload(
        owner,
        person,
        { categoryId: category, title: 't' },
        syntheticPdf(),
      );
      expect(res.status).toBe(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });
});
