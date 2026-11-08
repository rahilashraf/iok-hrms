import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type ArchiveRecordRequest,
  DOCUMENT_UPLOAD_RATE,
  type DocumentListQuery,
  type DocumentListResponse,
  type DocumentMediaType,
  type DocumentVerification,
  type DocumentVersion,
  type DocumentVersionListQuery,
  type DocumentVersionListResponse,
  EXPIRING_SOON_DAYS,
  type ExpiringDocumentsQuery,
  type ExpiringDocumentsResponse,
  type ExpiryState,
  type MyDocumentListResponse,
  type UploadDocumentMetadata,
  uploadDocumentMetadataSchema,
  type UploadVersionMetadata,
  uploadVersionMetadataSchema,
  type VerifyDocumentRequest,
  type WorkforceDocument,
  workforceDocumentSchema,
} from '@iok/contracts';
import type { z } from 'zod';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import { AuthorizationService } from '../access/authorization.service.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import {
  type IdempotentResult,
  IdempotencyService,
} from '../common/idempotency/idempotency.service.js';
import { fromDbDate, toDbDate } from '../common/local-date.js';
import { APP_LOGGER, type AppLogger } from '../common/logging/logger.js';
import { FixedWindowRateLimiter } from '../common/security/rate-limit.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type PersonRow, PeopleService } from '../workforce/people.service.js';
import { assignmentCoveredSql, personCoveredSql, reaches } from '../workforce/scope-coverage.js';
import {
  type DocumentAccess,
  documentAccess,
  documentReachSql,
  documentVisibleSql,
  personReachSql,
} from './document-access.js';
import { type DocumentStore, StorageError } from './storage/document-store.js';
import type { DocumentScanner } from './storage/scanner.js';
import { DOCUMENT_SCANNER, DOCUMENT_STORE } from './storage/store-factory.js';
import {
  declaredTypeAccepted,
  detectMediaType,
  sanitizeFilename,
} from './storage/upload-validation.js';

type Tx = Prisma.TransactionClient;
type Reader = Tx | PrismaService;

const NOT_FOUND = 'No document with this ID.';
const PERSON_NOT_FOUND = 'No person with this ID.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
const FORBIDDEN = 'You do not have permission to perform this action.';
const UNAVAILABLE = 'The document store is unavailable. Try again later.';

/** An uploaded file as received (bounded in memory by the multipart limits). */
export interface UploadedFile {
  readonly buffer: Buffer;
  readonly originalname?: string;
  readonly mimetype?: string;
  readonly size: number;
}

/** Content ready to stream. */
export interface DocumentContent {
  readonly bytes: Buffer;
  readonly filename: string;
  readonly mediaType: DocumentMediaType;
}

const DOCUMENT_INCLUDE = {
  category: { select: { id: true, name: true, restricted: true } },
  versions: {
    orderBy: { versionNumber: 'desc' },
    take: 1,
    include: { verifications: { orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }], take: 1 } },
  },
} as const satisfies Prisma.WorkforceDocumentInclude;
type DocumentRow = Prisma.WorkforceDocumentGetPayload<{ include: typeof DOCUMENT_INCLUDE }>;
type VersionRow = Prisma.WorkforceDocumentVersionGetPayload<{
  include: { verifications: true };
}>;

interface LockedDocument {
  id: string;
  person_id: string;
  category_id: string;
  assignment_id: string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  version_count: number;
  version: number;
  restricted: boolean;
  program_visible: boolean;
  requires_expiry: boolean;
}

interface PreparedFile {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly mediaType: DocumentMediaType;
  readonly filename: string;
}

/**
 * Workforce documents (Phase 2, Batch 2.10; API-CONTRACTS §8, ARCHITECTURE §9).
 *
 * "Google Drive stores document bytes. PostgreSQL stores structured records and evidence.
 * HRMS owns authorization and workflow."
 *
 * Authorization ({@link DocumentAccess}, decided in SQL so lists, counts and single reads
 * agree): `documents.read` coverage through organization, program or supervisor grants;
 * restricted categories only with organization-wide `documents.read_restricted` (P23); program
 * readers see assignment-linked documents through the assignment's coverage and person-level
 * documents only for `programVisible` categories; age-protected and UNKNOWN-age Persons need
 * `workforce.read_minors`. SELF reaches only `/me/documents`. A hidden document or Person is
 * `404`, indistinguishable from a missing one; `403` only when the record is visible. Every
 * access runs under the shared access-control lock with the session and grants re-read.
 *
 * Storage consistency (never atomic across Drive and PostgreSQL):
 * 1. authorize first (no bytes are written for a caller who could not save the record);
 * 2. record a PENDING storage object (opaque key) in its own committed write;
 * 3. write the bytes to the store (one new object per version; never overwritten);
 * 4. save the provider reference, then commit the document, version and audit in ONE
 *    transaction that re-checks authorization under locks and marks the object COMMITTED;
 * 5. on any failure after step 2, mark the object ORPHANED (best effort; stale PENDING objects
 *    are found by reconciliation). Orphans are never readable: only a COMMITTED object can back
 *    a version (database trigger), and content is served only through a version. Cleanup is a
 *    manual procedure for a Shared Drive administrator; HRMS deletes nothing.
 *
 * Lock order: access-control lock → idempotency key → persons → documents → storage objects →
 * document versions.
 */
@Injectable()
export class DocumentsService {
  private readonly limiter: FixedWindowRateLimiter;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mutations: AccessMutations,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly idempotency: IdempotencyService,
    private readonly clock: Clock,
    @Inject(DOCUMENT_STORE) private readonly store: DocumentStore | null,
    @Inject(DOCUMENT_SCANNER) private readonly scanner: DocumentScanner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
  ) {
    this.limiter = new FixedWindowRateLimiter(
      clock,
      config.documents.uploadRateLimit,
      DOCUMENT_UPLOAD_RATE.windowMs,
    );
  }

  // -------------------------------------------------------------------------
  // Availability gate (P43) and upload throttle (P29)
  // -------------------------------------------------------------------------

  /**
   * Document routes are `503` unless storage is configured; in production also unless the
   * storage is Google Drive, the Owner approved production use and an approved malware scanner
   * exists (P28, P30, P43). No scanner exists in Batch 2.10, so production is always `503`.
   */
  assertAvailable(): DocumentStore {
    const store = this.store;
    if (store === null) {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail: 'Document storage is not configured.',
      });
    }
    if (
      this.config.isProduction &&
      !(
        store.provider === 'google_drive' &&
        this.config.documents.productionApproved &&
        this.scanner.approved
      )
    ) {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail:
          'Documents are not yet available. Approved storage and malware scanning are required first.',
      });
    }
    return store;
  }

  /** P29: uploads per user per 10 minutes; counted before the body is read. */
  admitUpload(auth: AuthContext): void {
    this.assertAvailable();
    const decision = this.limiter.hit(auth.user.id);
    if (!decision.allowed) {
      throw new AppException('RATE_LIMITED', {
        detail: 'Too many uploads. Please wait before trying again.',
        headers: { 'Retry-After': String(decision.resetSeconds) },
      });
    }
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  list(
    auth: AuthContext,
    personId: string,
    query: DocumentListQuery,
  ): Promise<DocumentListResponse> {
    this.assertAvailable();
    return this.read(auth, async (tx, access, today) => {
      await this.visiblePerson(tx, access, personId, today);
      const conditions: Prisma.Sql[] = [
        Prisma.sql`d.person_id = ${personId}::uuid`,
        documentVisibleSql(access, 'd', 'c', today),
      ];
      if (query.status) conditions.push(Prisma.sql`d.status = ${query.status}::archive_status`);
      if (query.categoryId) conditions.push(Prisma.sql`d.category_id = ${query.categoryId}::uuid`);
      const where = Prisma.join(conditions, ' AND ');
      const page = await tx.$queryRaw<{ id: string }[]>`
        SELECT d.id FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
        WHERE ${where} ORDER BY d.created_at DESC, d.id DESC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;
      const counted = await tx.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM workforce_documents d
        JOIN document_categories c ON c.id = d.category_id WHERE ${where}`;
      return {
        items: await this.render(
          tx,
          page.map((r) => r.id),
          today,
        ),
        page: query.page,
        pageSize: query.pageSize,
        total: Number(counted[0]?.total ?? 0n),
      };
    });
  }

  versions(
    auth: AuthContext,
    documentId: string,
    query: DocumentVersionListQuery,
  ): Promise<DocumentVersionListResponse> {
    this.assertAvailable();
    return this.read(auth, async (tx, access, today) => {
      await this.visibleDocument(tx, access, documentId, today);
      const before = query.cursor ? decodeCursor(query.cursor) : null;
      const rows = await tx.workforceDocumentVersion.findMany({
        where: {
          documentId,
          ...(before !== null ? { versionNumber: { lt: before } } : {}),
        },
        orderBy: { versionNumber: 'desc' },
        take: query.limit + 1,
        include: { verifications: { orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }] } },
      });
      const items = rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return {
        items: items.map((v) => ({
          ...toVersion(v, today),
          history: v.verifications.map(toVerification),
        })),
        nextCursor: rows.length > query.limit && last ? encodeCursor(last.versionNumber) : null,
      };
    });
  }

  /**
   * The bytes of one version. Authorization is decided on the DOCUMENT (the version id alone
   * grants nothing); the bytes are checked against the recorded SHA-256 and size before they
   * are released, and every successful download is audited first.
   */
  async content(
    auth: AuthContext,
    documentId: string,
    versionId: string,
  ): Promise<DocumentContent> {
    const store = this.assertAvailable();
    const target = await this.read(auth, async (tx, access, today) => {
      await this.visibleDocument(tx, access, documentId, today);
      return this.versionObject(tx, documentId, versionId);
    });
    return this.fetchVerified(store, auth, documentId, target, false);
  }

  /** `GET /documents/expiring`: documents and qualifications the caller may see. */
  expiring(auth: AuthContext, query: ExpiringDocumentsQuery): Promise<ExpiringDocumentsResponse> {
    this.assertAvailable();
    return this.read(auth, async (tx, access, today) => {
      // Batch 2.13 performance smoke: the scoped predicates give this report a high planner
      // cost, which triggered PostgreSQL JIT compilation (~0.4 s per query, twice per page) for
      // a ~0.1 s query. JIT is turned off for this transaction only; results are unchanged.
      await tx.$executeRaw`SET LOCAL jit = off`;
      const until = addDays(today, query.withinDays);
      const docs = Prisma.sql`
        SELECT 'document' AS kind, d.id, v.id AS version_id, d.person_id, d.title,
               c.id AS category_id, c.name AS category_name, c.restricted, v.expires_on
        FROM workforce_documents d
        JOIN document_categories c ON c.id = d.category_id
        JOIN workforce_document_versions v ON v.document_id = d.id AND v.version_number = d.version_count
        WHERE d.status = 'ACTIVE' AND v.expires_on BETWEEN ${today}::date AND ${until}::date
          AND ${documentVisibleSql(access, 'd', 'c', today)}`;
      const quals = Prisma.sql`
        SELECT 'qualification' AS kind, q.id, NULL::uuid AS version_id, q.person_id,
               t.name::text AS title, NULL::uuid AS category_id, NULL::text AS category_name,
               NULL::boolean AS restricted, q.expires_on
        FROM person_qualifications q JOIN qualification_types t ON t.id = q.qualification_type_id
        WHERE q.status = 'ACTIVE' AND q.expires_on BETWEEN ${today}::date AND ${until}::date
          AND ${personReachSql(access.read, access.minors, Prisma.sql`q.person_id`, today)}`;
      const rows = await tx.$queryRaw<
        {
          kind: 'document' | 'qualification';
          id: string;
          version_id: string | null;
          person_id: string;
          title: string;
          category_id: string | null;
          category_name: string | null;
          restricted: boolean | null;
          expires_on: Date;
          given: string;
          family: string | null;
          preferred: string | null;
        }[]
      >`
        SELECT e.*, p.legal_given_names AS given, p.legal_family_name AS family,
               p.preferred_name AS preferred
        FROM (${docs} UNION ALL ${quals}) e JOIN persons p ON p.id = e.person_id
        ORDER BY e.expires_on ASC, e.kind ASC, e.id ASC
        LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`;
      const counted = await tx.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM (${docs} UNION ALL ${quals}) e`;
      return {
        asOf: today,
        withinDays: query.withinDays,
        items: rows.map((r) => {
          const expiresOn = fromDbDate(r.expires_on);
          return {
            kind: r.kind,
            id: r.id,
            versionId: r.version_id,
            person: {
              id: r.person_id,
              displayName: r.preferred ?? [r.given, r.family].filter((x) => x !== null).join(' '),
            },
            title: r.title,
            category:
              r.category_id && r.category_name !== null
                ? { id: r.category_id, name: r.category_name, restricted: r.restricted === true }
                : null,
            expiresOn,
            daysRemaining: daysBetween(today, expiresOn),
          };
        }),
        page: query.page,
        pageSize: query.pageSize,
        total: Number(counted[0]?.total ?? 0n),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Self-service (`/me/documents`): SELF grants, own linked Person, VISIBLE categories only
  // -------------------------------------------------------------------------

  mine(auth: AuthContext): Promise<MyDocumentListResponse> {
    this.assertAvailable();
    return this.own(auth, async (tx, personId, today) => {
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT d.id FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
        WHERE d.person_id = ${personId}::uuid AND d.status = 'ACTIVE'
          AND c.self_service_visibility = 'VISIBLE'
        ORDER BY d.created_at DESC, d.id DESC LIMIT 200`;
      const docs = await this.render(
        tx,
        ids.map((r) => r.id),
        today,
      );
      return {
        items: docs.map((d) => ({
          id: d.id,
          category: { id: d.category.id, name: d.category.name },
          title: d.title,
          currentVersion: {
            id: d.currentVersion.id,
            versionNumber: d.currentVersion.versionNumber,
            mediaType: d.currentVersion.mediaType,
            sizeBytes: d.currentVersion.sizeBytes,
            filename: d.currentVersion.filename,
            issuedOn: d.currentVersion.issuedOn,
            expiresOn: d.currentVersion.expiresOn,
            expiryState: d.currentVersion.expiryState,
            uploadedAt: d.currentVersion.uploadedAt,
            verificationDecision: d.currentVersion.verification?.decision ?? null,
          },
        })),
      };
    });
  }

  async myContent(
    auth: AuthContext,
    documentId: string,
    versionId: string,
  ): Promise<DocumentContent> {
    const store = this.assertAvailable();
    const target = await this.own(auth, async (tx, personId) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT d.id FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
        WHERE d.id = ${documentId}::uuid AND d.person_id = ${personId}::uuid
          AND d.status = 'ACTIVE' AND c.self_service_visibility = 'VISIBLE'`;
      if (rows.length === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
      return this.versionObject(tx, documentId, versionId);
    });
    return this.fetchVerified(store, auth, documentId, target, true);
  }

  // -------------------------------------------------------------------------
  // Uploads
  // -------------------------------------------------------------------------

  async upload(
    auth: AuthContext,
    personId: string,
    rawMetadata: unknown,
    file: UploadedFile | undefined,
    key: string | null,
  ): Promise<IdempotentResult<WorkforceDocument>> {
    const store = this.assertAvailable();
    const metadata = parseMetadata(uploadDocumentMetadataSchema, rawMetadata);
    const prepared = prepareFile(file);
    const request = {
      actorUserId: auth.user.id,
      key,
      scope: `POST /people/${personId}/documents`,
      body: { metadata, sha256: prepared.sha256, size: prepared.bytes.length },
    };
    // Authorize before any byte reaches the store (re-checked under locks below). A replay
    // never writes the bytes again, and is answered only while the caller can still see the
    // document (security review M2: a revoked grant must not replay a stored response).
    const replay = await this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const stored = await this.idempotency.peek(tx, request, parseDocument);
        if (stored) return this.stillVisible(tx, auth, grants, stored);
        await this.checkNewDocument(tx, auth, grants, personId, metadata, null);
        return null;
      },
      { lock: 'shared' },
    );
    if (replay) return replay;
    return this.withStoredObject(store, auth, prepared, (objectId) =>
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const result = await this.idempotency.run(tx, request, parseDocument, async () => {
            const { person, category } = await this.checkNewDocument(
              tx,
              auth,
              grants,
              personId,
              metadata,
              'lock',
            );
            const document = await tx.workforceDocument.create({
              data: {
                personId: person.id,
                categoryId: category.id,
                assignmentId: metadata.assignmentId ?? null,
                title: metadata.title,
                createdById: auth.user.id,
                updatedById: auth.user.id,
              },
            });
            const version = await this.insertVersion(
              tx,
              auth,
              document.id,
              person.id,
              1,
              objectId,
              prepared,
              metadata,
            );
            await tx.workforceDocument.update({
              where: { id: document.id },
              data: { versionCount: 1 },
            });
            await this.audit.record(
              {
                action: 'workforce.document.uploaded',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'workforce_document', id: document.id },
                // Identifiers, category, size and type only: never the file name or title.
                details: {
                  personId: person.id,
                  documentId: document.id,
                  versionId: version.id,
                  categoryId: category.id,
                  restricted: category.restricted,
                  assignmentId: metadata.assignmentId ?? null,
                  sizeBytes: prepared.bytes.length,
                  mediaType: prepared.mediaType,
                },
              },
              tx,
            );
            const [rendered] = await this.render(tx, [document.id], await this.people.today(tx));
            if (!rendered) throw new Error('document disappeared inside its transaction');
            return { status: 201, body: rendered };
          });
          return result.replayed ? this.stillVisible(tx, auth, grants, result) : result;
        },
        { lock: 'shared' },
      ),
    );
  }

  async addVersion(
    auth: AuthContext,
    documentId: string,
    rawMetadata: unknown,
    file: UploadedFile | undefined,
    key: string | null,
  ): Promise<IdempotentResult<WorkforceDocument>> {
    const store = this.assertAvailable();
    const metadata = parseMetadata(uploadVersionMetadataSchema, rawMetadata);
    const prepared = prepareFile(file);
    const request = {
      actorUserId: auth.user.id,
      key,
      scope: `POST /documents/${documentId}/versions`,
      body: { metadata, sha256: prepared.sha256, size: prepared.bytes.length },
    };
    const replay = await this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const stored = await this.idempotency.peek(tx, request, parseDocument);
        if (stored) return this.stillVisible(tx, auth, grants, stored);
        await this.checkNewVersion(tx, auth, grants, documentId, metadata, prepared, null);
        return null;
      },
      { lock: 'shared' },
    );
    if (replay) return replay;
    return this.withStoredObject(store, auth, prepared, (objectId) =>
      this.mutations.run(
        auth,
        [],
        async (tx, grants) => {
          const result = await this.idempotency.run(tx, request, parseDocument, async () => {
            const doc = await this.checkNewVersion(
              tx,
              auth,
              grants,
              documentId,
              metadata,
              prepared,
              'lock',
            );
            const number = doc.version_count + 1;
            const version = await this.insertVersion(
              tx,
              auth,
              doc.id,
              doc.person_id,
              number,
              objectId,
              prepared,
              metadata,
            );
            await tx.workforceDocument.update({
              where: { id: doc.id },
              data: { versionCount: number, updatedById: auth.user.id, version: { increment: 1 } },
            });
            await this.audit.record(
              {
                action: 'workforce.document.version_added',
                outcome: 'SUCCESS',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'workforce_document', id: doc.id },
                details: {
                  personId: doc.person_id,
                  documentId: doc.id,
                  versionId: version.id,
                  versionNumber: number,
                  sizeBytes: prepared.bytes.length,
                  mediaType: prepared.mediaType,
                },
              },
              tx,
            );
            const [rendered] = await this.render(tx, [doc.id], await this.people.today(tx));
            if (!rendered) throw new Error('document disappeared inside its transaction');
            return { status: 201, body: rendered };
          });
          return result.replayed ? this.stillVisible(tx, auth, grants, result) : result;
        },
        { lock: 'shared' },
      ),
    );
  }

  // -------------------------------------------------------------------------
  // Verification and archive
  // -------------------------------------------------------------------------

  verify(
    auth: AuthContext,
    documentId: string,
    versionId: string,
    input: VerifyDocumentRequest,
  ): Promise<DocumentVerification> {
    this.assertAvailable();
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        const today = await this.people.today(tx);
        const doc = await this.lockDocument(tx, access, documentId, today, 'share');
        if (!(await this.reaches(tx, access.verify, access.restricted, doc.id, today))) {
          throw forbidden('documents.verify', 'document:verify');
        }
        const versions = await tx.$queryRaw<{ id: string; uploaded_by_id: string }[]>`
          SELECT id, uploaded_by_id FROM workforce_document_versions
          WHERE id = ${versionId}::uuid AND document_id = ${doc.id}::uuid FOR UPDATE`;
        const version = versions[0];
        if (!version) throw new AccessRefusal('NOT_FOUND', 'No version with this ID.');
        await this.assertNotSelf(tx, auth, doc.person_id, version.uploaded_by_id, {
          type: 'workforce_document',
          id: doc.id,
        });
        if (doc.status !== 'ACTIVE') {
          throw new AccessRefusal('CONFLICT', 'An archived document cannot be verified.');
        }
        const latest = await tx.documentVerification.findFirst({
          where: { versionId },
          orderBy: [{ decidedAt: 'desc' }, { id: 'desc' }],
        });
        assertDecisionOrder(latest?.decision ?? null, input.decision);
        const created = await tx.documentVerification.create({
          data: {
            versionId,
            documentId: doc.id,
            decision: input.decision,
            method: input.method,
            note: input.note ?? null,
            decidedById: auth.user.id,
            decidedAt: this.clock.now(),
          },
        });
        await this.audit.record(
          {
            action: `workforce.document.${DECISION_VERB[input.decision]}`,
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'workforce_document', id: doc.id },
            details: { personId: doc.person_id, versionId, method: input.method },
          },
          tx,
        );
        return toVerification(created);
      },
      { lock: 'shared' },
    );
  }

  archive(
    auth: AuthContext,
    documentId: string,
    input: ArchiveRecordRequest,
  ): Promise<WorkforceDocument> {
    this.assertAvailable();
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        const today = await this.people.today(tx);
        const doc = await this.lockDocument(tx, access, documentId, today, 'update');
        if (!(await this.reaches(tx, access.manage, access.restricted, doc.id, today))) {
          throw forbidden('documents.manage', 'document:archive');
        }
        if (doc.version !== input.version) throw new AccessRefusal('CONFLICT', STALE);
        if (doc.status === 'ARCHIVED') {
          throw new AccessRefusal('CONFLICT', 'The document is already archived.');
        }
        await tx.workforceDocument.update({
          where: { id: doc.id },
          data: {
            status: 'ARCHIVED',
            archivedAt: this.clock.now(),
            archivedById: auth.user.id,
            updatedById: auth.user.id,
            version: { increment: 1 },
          },
        });
        await this.audit.record(
          {
            action: 'workforce.document.archived',
            outcome: 'SUCCESS',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'workforce_document', id: doc.id },
            details: { personId: doc.person_id },
            reason: input.reason,
          },
          tx,
        );
        const [rendered] = await this.render(tx, [doc.id], today);
        if (!rendered) throw new Error('document disappeared inside its transaction');
        return rendered;
      },
      { lock: 'shared' },
    );
  }

  // -------------------------------------------------------------------------
  // Shared by the qualifications service
  // -------------------------------------------------------------------------

  /**
   * The ids, among `versionIds`, of versions of ACTIVE documents of `personId` that the
   * caller can see (evidence for a qualification decision).
   */
  async visibleEvidence(
    tx: Tx,
    access: DocumentAccess,
    personId: string,
    versionIds: readonly string[],
    today: string,
  ): Promise<Set<string>> {
    if (versionIds.length === 0) return new Set();
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT v.id FROM workforce_document_versions v
      JOIN workforce_documents d ON d.id = v.document_id
      JOIN document_categories c ON c.id = d.category_id
      WHERE v.id = ANY(${[...versionIds]}::uuid[]) AND d.person_id = ${personId}::uuid
        AND d.status = 'ACTIVE' AND ${documentVisibleSql(access, 'd', 'c', today)}
      FOR SHARE OF v`;
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Refuse a verification by the Person themselves (through the account link) or by the
   * author of the record or version. `403`, audited `access.escalation_blocked`
   * (`self_verification`).
   */
  async assertNotSelf(
    tx: Tx,
    auth: AuthContext,
    personId: string,
    authorIds: string | readonly string[],
    subject: { type: string; id: string },
  ): Promise<void> {
    const linked = await tx.$queryRaw<{ person_id: string | null }[]>`
      SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
    const own = linked[0]?.person_id === personId;
    const authored = (typeof authorIds === 'string' ? [authorIds] : authorIds).includes(
      auth.user.id,
    );
    if (!own && !authored) return;
    throw new AccessRefusal(
      'FORBIDDEN',
      own
        ? 'You cannot verify your own documents or qualifications.'
        : 'You cannot verify a record or version you recorded yourself.',
      {
        action: 'access.escalation_blocked',
        subject,
        details: { reason: 'self_verification', ownRecord: own, ownUpload: authored },
      },
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** A stored idempotent response, returned only if the caller can still see the document. */
  private async stillVisible(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    stored: IdempotentResult<WorkforceDocument>,
  ): Promise<IdempotentResult<WorkforceDocument>> {
    const access = await documentAccess(this.authz, tx, auth, grants);
    await this.visibleDocument(tx, access, stored.body.id, await this.people.today(tx));
    return stored;
  }

  /** A read under the shared access-control lock, with the session and grants re-read. */
  private read<T>(
    auth: AuthContext,
    work: (tx: Tx, access: DocumentAccess, today: string) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const access = await documentAccess(this.authz, tx, auth, grants);
        if (!reaches(access.read)) throw forbidden('documents.read', 'documents');
        return work(tx, access, await this.people.today(tx));
      },
      { lock: 'shared' },
    );
  }

  /** The caller's own linked Person, with `documents.read` covering it (SELF or wider). */
  private own<T>(
    auth: AuthContext,
    work: (tx: Tx, personId: string, today: string) => Promise<T>,
  ): Promise<T> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        const rows = await tx.$queryRaw<{ person_id: string | null }[]>`
          SELECT person_id FROM users WHERE id = ${auth.user.id}::uuid`;
        const personId = rows[0]?.person_id ?? null;
        if (personId === null) {
          throw new AccessRefusal('NOT_FOUND', 'No person is linked to your account.');
        }
        const self: AuthContext = { ...auth, user: { ...auth.user, personId } };
        if (
          !(await this.authz.grantsCover(
            grants,
            self,
            'documents.read',
            { type: 'person', personId },
            tx,
          ))
        ) {
          throw forbidden('documents.read', 'self:documents');
        }
        return work(tx, personId, await this.people.today(tx));
      },
      { lock: 'shared' },
    );
  }

  /** The Person, if `documents.read` reaches them (age protection included); else `404`. */
  private async visiblePerson(
    tx: Tx,
    access: DocumentAccess,
    personId: string,
    today: string,
    lock?: 'update' | 'share',
  ): Promise<PersonRow> {
    const person = await this.people.loadPerson(tx, personId, today, lock);
    if (!person) throw new AccessRefusal('NOT_FOUND', PERSON_NOT_FOUND);
    const ok = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${personReachSql(access.read, access.minors, Prisma.sql`${personId}::uuid`, today)} AS ok`;
    if (ok[0]?.ok !== true) throw new AccessRefusal('NOT_FOUND', PERSON_NOT_FOUND);
    return person;
  }

  /** The document, if visible to the caller; else `404`. */
  private async visibleDocument(
    tx: Tx,
    access: DocumentAccess,
    documentId: string,
    today: string,
  ): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT d.id FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
      WHERE d.id = ${documentId}::uuid AND ${documentVisibleSql(access, 'd', 'c', today)}`;
    if (rows.length === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
  }

  /**
   * Lock the document's Person, then the document (lock order), and require it visible.
   * Visibility is evaluated again after the locks.
   */
  private async lockDocument(
    tx: Tx,
    access: DocumentAccess,
    documentId: string,
    today: string,
    mode: 'update' | 'share',
  ): Promise<LockedDocument> {
    const owner = await tx.$queryRaw<{ person_id: string }[]>`
      SELECT person_id FROM workforce_documents WHERE id = ${documentId}::uuid`;
    const personId = owner[0]?.person_id;
    if (!personId) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    await this.people.loadPerson(tx, personId, today, mode === 'update' ? 'update' : 'share');
    const suffix = mode === 'update' ? Prisma.sql`FOR UPDATE OF d` : Prisma.sql`FOR SHARE OF d`;
    const rows = await tx.$queryRaw<LockedDocument[]>`
      SELECT d.id, d.person_id, d.category_id, d.assignment_id, d.status::text AS status,
             d.version_count, d.version, c.restricted, c.program_visible, c.requires_expiry
      FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
      WHERE d.id = ${documentId}::uuid ${suffix}`;
    const doc = rows[0];
    if (!doc) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    await this.visibleDocument(tx, access, doc.id, today);
    return doc;
  }

  /** Whether coverage `c` (manage or verify) reaches the existing document. */
  private async reaches(
    tx: Tx,
    c: DocumentAccess['manage'],
    restricted: boolean,
    documentId: string,
    today: string,
  ): Promise<boolean> {
    if (!reaches(c)) return false;
    const rows = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${documentReachSql(c, restricted, 'd', 'c', today)} AS ok
      FROM workforce_documents d JOIN document_categories c ON c.id = d.category_id
      WHERE d.id = ${documentId}::uuid`;
    return rows[0]?.ok === true;
  }

  /**
   * Authorization and validation of a new document (before the upload, and again under
   * locks inside the transaction when `lock` is set).
   */
  private async checkNewDocument(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    personId: string,
    metadata: UploadDocumentMetadata,
    lock: 'lock' | null,
  ): Promise<{
    person: PersonRow;
    category: {
      id: string;
      restricted: boolean;
      program_visible: boolean;
      requires_expiry: boolean;
    };
  }> {
    const access = await documentAccess(this.authz, tx, auth, grants);
    if (!reaches(access.manage)) throw forbidden('documents.manage', 'documents:upload');
    const today = await this.people.today(tx);
    const person = await this.visiblePerson(
      tx,
      access,
      personId,
      today,
      lock ? 'update' : undefined,
    );
    if (person.status === 'MERGED') {
      throw new AccessRefusal('CONFLICT', 'A merged person cannot be changed.');
    }
    const categories = await tx.$queryRaw<
      {
        id: string;
        status: string;
        restricted: boolean;
        program_visible: boolean;
        requires_expiry: boolean;
      }[]
    >`
      SELECT id, status::text AS status, restricted, program_visible, requires_expiry
      FROM document_categories WHERE id = ${metadata.categoryId}::uuid
      ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
    const category = categories[0];
    if (!category || category.status !== 'ACTIVE') {
      throw invalid('metadata.categoryId', 'must be an active document category');
    }
    if (category.requires_expiry && !metadata.expiresOn) {
      throw invalid('metadata.expiresOn', 'is required for this category');
    }
    if (metadata.assignmentId) {
      const assignments = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text AS status FROM assignments
        WHERE id = ${metadata.assignmentId}::uuid AND person_id = ${personId}::uuid
        ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
      if (assignments[0]?.status !== 'ACTIVE') {
        throw invalid('metadata.assignmentId', "must be one of this person's assignments");
      }
    }
    // The new document must be reachable by BOTH the caller's read and manage coverage, by the
    // same rules as an existing one (restricted: organization-wide with read_restricted).
    for (const [c, permission] of [
      [access.read, 'documents.read'],
      [access.manage, 'documents.manage'],
    ] as const) {
      let ok: boolean;
      if (category.restricted) ok = c.org && access.restricted;
      else if (c.org) ok = true;
      else if (metadata.assignmentId) {
        const rows = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT ${assignmentCoveredSql(c, 'a', today)} AS ok FROM assignments a
          WHERE a.id = ${metadata.assignmentId}::uuid`;
        ok = rows[0]?.ok === true;
      } else if (category.program_visible) {
        const rows = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT ${personCoveredSql(c, Prisma.sql`${personId}::uuid`, today)} AS ok`;
        ok = rows[0]?.ok === true;
      } else ok = false;
      if (!ok) throw forbidden(permission, 'documents:upload');
    }
    return { person, category };
  }

  private async checkNewVersion(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    documentId: string,
    metadata: UploadVersionMetadata,
    prepared: PreparedFile,
    lock: 'lock' | null,
  ): Promise<LockedDocument> {
    const access = await documentAccess(this.authz, tx, auth, grants);
    if (!reaches(access.manage)) throw forbidden('documents.manage', 'documents:version');
    const today = await this.people.today(tx);
    const doc = await this.lockDocument(tx, access, documentId, today, lock ? 'update' : 'share');
    if (!(await this.reaches(tx, access.manage, access.restricted, doc.id, today))) {
      throw forbidden('documents.manage', 'documents:version');
    }
    if (doc.status === 'ARCHIVED') {
      throw new AccessRefusal('CONFLICT', 'An archived document cannot gain versions.');
    }
    if (doc.version !== metadata.version) throw new AccessRefusal('CONFLICT', STALE);
    if (doc.requires_expiry && !metadata.expiresOn) {
      throw invalid('metadata.expiresOn', 'is required for this category');
    }
    const current = await tx.$queryRaw<{ sha256: string }[]>`
      SELECT sha256 FROM workforce_document_versions
      WHERE document_id = ${doc.id}::uuid AND version_number = ${doc.version_count}`;
    if (current[0]?.sha256 === prepared.sha256) {
      throw new AccessRefusal('CONFLICT', 'This file is identical to the current version.');
    }
    return doc;
  }

  private async insertVersion(
    tx: Tx,
    auth: AuthContext,
    documentId: string,
    personId: string,
    versionNumber: number,
    objectId: string,
    prepared: PreparedFile,
    metadata: { issuedOn?: string; expiresOn?: string },
  ): Promise<{ id: string }> {
    // The object becomes COMMITTED in the same transaction that records the version: if the
    // transaction fails, it stays PENDING and is marked ORPHANED afterwards.
    const committed = await tx.$executeRaw`
      UPDATE document_storage_objects SET state = 'COMMITTED', updated_at = now()
      WHERE id = ${objectId}::uuid AND state = 'PENDING' AND created_by_id = ${auth.user.id}::uuid`;
    if (committed !== 1) {
      // Reconciliation marked it ORPHANED meanwhile (an exceptionally slow upload).
      throw new AccessRefusal('SERVICE_UNAVAILABLE', UNAVAILABLE);
    }
    return tx.workforceDocumentVersion.create({
      data: {
        documentId,
        personId,
        versionNumber,
        storageObjectId: objectId,
        sha256: prepared.sha256,
        sizeBytes: prepared.bytes.length,
        mediaType: prepared.mediaType,
        filename: prepared.filename,
        issuedOn: metadata.issuedOn ? toDbDate(metadata.issuedOn) : null,
        expiresOn: metadata.expiresOn ? toDbDate(metadata.expiresOn) : null,
        scanStatus: this.scanner.initialStatus(),
        uploadedById: auth.user.id,
        uploadedAt: this.clock.now(),
      },
      select: { id: true },
    });
  }

  /**
   * Steps 2–5 of the storage protocol around `commit` (see the class comment). The ledger
   * writes use the root client, so they are durable whatever happens to `commit`.
   */
  private async withStoredObject<T>(
    store: DocumentStore,
    auth: AuthContext,
    prepared: PreparedFile,
    commit: (objectId: string) => Promise<IdempotentResult<T>>,
  ): Promise<IdempotentResult<T>> {
    const objectKey = `doc-${randomUUID()}`;
    const ledger = await this.prisma.documentStorageObject.create({
      data: {
        provider: store.provider,
        objectKey,
        sha256: prepared.sha256,
        sizeBytes: prepared.bytes.length,
        mediaType: prepared.mediaType,
        createdById: auth.user.id,
      },
      select: { id: true },
    });
    let stored;
    try {
      stored = await store.put({
        objectKey,
        bytes: prepared.bytes,
        sha256: prepared.sha256,
        mediaType: prepared.mediaType,
      });
    } catch (error) {
      const failure = error instanceof StorageError ? error.failure : 'UNEXPECTED';
      await this.orphan(ledger.id, `store_put_failed:${failure}`);
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
    try {
      await this.prisma.documentStorageObject.update({
        where: { id: ledger.id },
        data: { providerRef: stored.ref },
      });
    } catch {
      // The reference is recoverable from the store by its key (reconciliation).
      await this.orphan(ledger.id, 'ref_not_recorded');
      throw new AppException('SERVICE_UNAVAILABLE', { detail: UNAVAILABLE });
    }
    let result: IdempotentResult<T>;
    try {
      result = await commit(ledger.id);
    } catch (error) {
      await this.orphan(ledger.id, 'database_commit_failed');
      throw error;
    }
    // A concurrent identical request (same Idempotency-Key) committed first: this object was
    // never used.
    if (result.replayed) await this.orphan(ledger.id, 'idempotent_replay');
    return result;
  }

  /** Mark a stored object ORPHANED for administrator review (best effort; logged). */
  private async orphan(objectId: string, failure: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`
        UPDATE document_storage_objects SET state = 'ORPHANED', failure = ${failure}, updated_at = now()
        WHERE id = ${objectId}::uuid AND state = 'PENDING'`;
    } catch {
      // Left PENDING: reconciliation marks stale PENDING objects ORPHANED.
    }
    this.logger.warn({ storageObjectId: objectId, failure }, 'Document storage object orphaned');
  }

  /** The version's stored object, after the document was authorized. */
  private async versionObject(
    tx: Tx,
    documentId: string,
    versionId: string,
  ): Promise<{
    versionId: string;
    personId: string;
    provider: string;
    ref: string | null;
    objectKey: string;
    sha256: string;
    sizeBytes: number;
    mediaType: DocumentMediaType;
    filename: string;
    scanStatus: string;
  }> {
    const rows = await tx.$queryRaw<
      {
        version_id: string;
        person_id: string;
        provider: string;
        provider_ref: string | null;
        object_key: string;
        state: string;
        sha256: string;
        size_bytes: number;
        media_type: DocumentMediaType;
        filename: string;
        scan_status: string;
      }[]
    >`
      SELECT v.id AS version_id, v.person_id, o.provider, o.provider_ref, o.object_key,
             o.state::text AS state, v.sha256, v.size_bytes, v.media_type, v.filename,
             v.scan_status::text AS scan_status
      FROM workforce_document_versions v JOIN document_storage_objects o ON o.id = v.storage_object_id
      WHERE v.id = ${versionId}::uuid AND v.document_id = ${documentId}::uuid`;
    const row = rows[0];
    if (!row) throw new AccessRefusal('NOT_FOUND', 'No version with this ID.');
    if (row.scan_status === 'INFECTED') {
      throw new AccessRefusal('CONFLICT', 'This version is blocked by malware scanning.');
    }
    return {
      versionId: row.version_id,
      personId: row.person_id,
      provider: row.provider,
      ref: row.state === 'COMMITTED' ? row.provider_ref : null,
      objectKey: row.object_key,
      sha256: row.sha256,
      sizeBytes: row.size_bytes,
      mediaType: row.media_type,
      filename: row.filename,
      scanStatus: row.scan_status,
    };
  }

  /** Fetch, verify integrity, audit, release. Failures are audited and never leak details. */
  private async fetchVerified(
    store: DocumentStore,
    auth: AuthContext,
    documentId: string,
    target: Awaited<ReturnType<DocumentsService['versionObject']>>,
    self: boolean,
  ): Promise<DocumentContent> {
    const fail = async (failure: string, code: 'integrity' | 'unavailable') => {
      await this.audit.record({
        action: 'workforce.document.content_unavailable',
        outcome: 'FAILURE',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'workforce_document', id: documentId },
        details: { personId: target.personId, versionId: target.versionId, failure },
      });
      this.logger.warn(
        { documentId, versionId: target.versionId, failure },
        'Document content unavailable',
      );
      return new AppException('SERVICE_UNAVAILABLE', {
        detail:
          code === 'integrity'
            ? 'The document content is missing or failed its integrity check. An administrator must review it.'
            : UNAVAILABLE,
      });
    };
    if (target.ref === null || target.provider !== store.provider) {
      throw await fail('object_not_in_configured_store', 'integrity');
    }
    let bytes: Buffer;
    try {
      bytes = await store.get(target.ref, target.objectKey);
    } catch (error) {
      const failure = error instanceof StorageError ? error.failure : 'UNEXPECTED';
      const integrity =
        failure === 'NOT_FOUND' || failure === 'INTEGRITY' || failure === 'BOUNDARY';
      throw await fail(`store_get_failed:${failure}`, integrity ? 'integrity' : 'unavailable');
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== target.sizeBytes || digest !== target.sha256) {
      throw await fail('digest_mismatch', 'integrity');
    }
    await this.audit.record({
      action: 'workforce.document.downloaded',
      outcome: 'SUCCESS',
      actor: { type: 'USER', userId: auth.user.id },
      subject: { type: 'workforce_document', id: documentId },
      details: {
        personId: target.personId,
        versionId: target.versionId,
        sizeBytes: bytes.length,
        ...(self ? { self: true } : {}),
      },
    });
    return { bytes, filename: target.filename, mediaType: target.mediaType };
  }

  /** Documents with their current version and its latest decision, in the given order. */
  private async render(
    reader: Reader,
    ids: readonly string[],
    today: string,
  ): Promise<WorkforceDocument[]> {
    if (ids.length === 0) return [];
    const rows = await reader.workforceDocument.findMany({
      where: { id: { in: [...ids] } },
      include: DOCUMENT_INCLUDE,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [toDocument(row, today)] : [];
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DECISION_VERB = { VERIFIED: 'verified', REJECTED: 'rejected', REVOKED: 'revoked' } as const;

/** The decision order on one version (the database enforces it too). */
export function assertDecisionOrder(
  latest: 'VERIFIED' | 'REJECTED' | 'REVOKED' | null,
  decision: 'VERIFIED' | 'REJECTED' | 'REVOKED',
): void {
  if (decision === 'REVOKED' && latest !== 'VERIFIED') {
    throw new AccessRefusal('CONFLICT', 'Only a verified version can be revoked.');
  }
  if (latest === 'VERIFIED' && decision !== 'REVOKED') {
    throw new AccessRefusal('CONFLICT', 'This version is already verified; revoke it first.');
  }
  if (latest === decision) {
    throw new AccessRefusal('CONFLICT', 'This version already has this decision.');
  }
}

function forbidden(permission: string, where: string): AccessRefusal {
  return new AccessRefusal('FORBIDDEN', FORBIDDEN, {
    action: 'access.denied',
    details: { required: [permission], where },
  });
}

function invalid(path: string, message: string): AccessRefusal {
  return new AccessRefusal('VALIDATION_FAILED', 'The request is invalid.', undefined, {
    errors: [{ location: 'body', path, code: 'custom', message }],
  });
}

function parseMetadata<S extends z.ZodType>(schema: S, raw: unknown): z.infer<S> {
  let value: unknown;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : undefined;
  } catch {
    value = undefined;
  }
  if (value === undefined) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The request is invalid.',
      errors: [
        { location: 'body', path: 'metadata', code: 'custom', message: 'must be a JSON object' },
      ],
    });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The request is invalid.',
      errors: parsed.error.issues.map((issue) => ({
        location: 'body' as const,
        path: ['metadata', ...issue.path].join('.'),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

/** Content checks on the received bytes (P29). Never trusts the declared type or name. */
function prepareFile(file: UploadedFile | undefined): PreparedFile {
  if (!file) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The request is invalid.',
      errors: [{ location: 'body', path: 'file', code: 'custom', message: 'is required' }],
    });
  }
  const detection = detectMediaType(file.buffer);
  if (!detection.ok) {
    if (detection.reason === 'unsupported') {
      throw new AppException('UNSUPPORTED_MEDIA_TYPE', {
        detail: 'Only PDF, JPEG and PNG files are accepted.',
      });
    }
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The request is invalid.',
      errors: [
        {
          location: 'body',
          path: 'file',
          code: 'custom',
          message: detection.reason === 'empty' ? 'must not be empty' : 'is incomplete or damaged',
        },
      ],
    });
  }
  if (!declaredTypeAccepted(file.mimetype, detection.mediaType)) {
    throw new AppException('UNSUPPORTED_MEDIA_TYPE', {
      detail: 'The declared file type does not match its content.',
    });
  }
  return {
    bytes: file.buffer,
    sha256: createHash('sha256').update(file.buffer).digest('hex'),
    mediaType: detection.mediaType,
    filename: sanitizeFilename(file.originalname, detection.mediaType),
  };
}

function parseDocument(stored: unknown): WorkforceDocument {
  return workforceDocumentSchema.parse(stored);
}

export function expiryState(expiresOn: string | null, today: string): ExpiryState {
  if (expiresOn === null) return 'NONE';
  if (expiresOn < today) return 'EXPIRED';
  if (expiresOn <= addDays(today, EXPIRING_SOON_DAYS)) return 'EXPIRING_SOON';
  return 'VALID';
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function encodeCursor(versionNumber: number): string {
  return Buffer.from(`v${versionNumber}`).toString('base64url');
}

function decodeCursor(cursor: string): number {
  const match = /^v([1-9][0-9]{0,8})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match?.[1]) {
    throw new AppException('VALIDATION_FAILED', {
      detail: 'The request is invalid.',
      errors: [{ location: 'query', path: 'cursor', code: 'custom', message: 'is not valid' }],
    });
  }
  return Number(match[1]);
}

function toVerification(row: {
  id: string;
  decision: 'VERIFIED' | 'REJECTED' | 'REVOKED';
  method: DocumentVerification['method'];
  note: string | null;
  decidedById: string;
  decidedAt: Date;
}): DocumentVerification {
  return {
    id: row.id,
    decision: row.decision,
    method: row.method,
    note: row.note,
    decidedById: row.decidedById,
    decidedAt: row.decidedAt.toISOString(),
  };
}

function toVersion(row: VersionRow, today: string): DocumentVersion {
  const expiresOn = row.expiresOn ? fromDbDate(row.expiresOn) : null;
  const latest = row.verifications[0];
  return {
    id: row.id,
    documentId: row.documentId,
    versionNumber: row.versionNumber,
    mediaType: row.mediaType as DocumentMediaType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    filename: row.filename,
    issuedOn: row.issuedOn ? fromDbDate(row.issuedOn) : null,
    expiresOn,
    expiryState: expiryState(expiresOn, today),
    scanStatus: row.scanStatus,
    uploadedById: row.uploadedById,
    uploadedAt: row.uploadedAt.toISOString(),
    verification: latest ? toVerification(latest) : null,
  };
}

function toDocument(row: DocumentRow, today: string): WorkforceDocument {
  const current = row.versions[0];
  if (!current) throw new Error('a committed document has at least one version');
  return {
    id: row.id,
    personId: row.personId,
    category: row.category,
    assignmentId: row.assignmentId,
    title: row.title,
    status: row.status,
    currentVersion: toVersion(current, today),
    versionCount: row.versionCount,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  };
}
