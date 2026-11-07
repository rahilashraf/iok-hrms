import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type DocumentStore, StorageError } from './storage/document-store.js';
import { DOCUMENT_STORE } from './storage/store-factory.js';

/** What a reconciliation run found. Identifiers only: never names, titles or content. */
export interface ReconciliationReport {
  readonly provider: string;
  /** PENDING objects older than the threshold, now ORPHANED (an interrupted request). */
  readonly stalePendingOrphaned: readonly string[];
  /** Orphaned objects whose provider reference was recovered from the store by key. */
  readonly referencesRecovered: readonly string[];
  /** Orphaned objects awaiting a Shared Drive administrator (storage object ids). */
  readonly orphansAwaitingReview: readonly {
    id: string;
    providerRef: string | null;
    failure: string | null;
  }[];
  /** Store objects with the HRMS marker that no database row knows (e.g. after a restore). */
  readonly unknownStoreObjects: readonly { objectKey: string; ref: string }[];
  /** Committed versions whose object is missing, outside the boundary or altered. */
  readonly integrityProblems: readonly { storageObjectId: string; failure: string }[];
  /** True when the store could not be listed or checked (outage, credentials). */
  readonly incomplete: boolean;
}

/**
 * Durable orphan tracking and reconciliation between the document store and PostgreSQL
 * (Phase 2, Batch 2.10; approved 2026-11-07). It records, recovers and reports; it never
 * deletes, moves or edits a stored object (the Drive identity is a Contributor, and cleanup is
 * a manual procedure for a separately authorized Shared Drive administrator, documented in the
 * Google Workspace setup guide). Run it from the operator CLI:
 *
 *   pnpm --filter @iok/api cli documents-reconcile [--verify] [--stale-minutes <n>]
 */
@Injectable()
export class DocumentReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    @Inject(DOCUMENT_STORE) private readonly store: DocumentStore | null,
  ) {}

  async reconcile(
    options: { staleMinutes?: number; verify?: boolean } = {},
  ): Promise<ReconciliationReport> {
    const store = this.store;
    if (store === null) throw new Error('Document storage is not configured');
    const staleBefore = new Date(
      this.clock.now().getTime() - Math.max(15, options.staleMinutes ?? 60) * 60_000,
    );
    let incomplete = false;

    // 1. Interrupted requests: PENDING too long. Mark them ORPHANED (never COMMITTED later:
    //    the state machine only moves forward).
    const stale = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE document_storage_objects
      SET state = 'ORPHANED', failure = coalesce(failure, 'stale_pending'), updated_at = now()
      WHERE state = 'PENDING' AND provider = ${store.provider} AND created_at < ${staleBefore}::timestamptz
      RETURNING id`;

    // 2. Recover missing provider references by the HRMS key.
    const missingRefs = await this.prisma.documentStorageObject.findMany({
      where: { state: 'ORPHANED', providerRef: null, provider: store.provider },
      select: { id: true, objectKey: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    const recovered: string[] = [];
    for (const row of missingRefs) {
      try {
        const found = await store.find(row.objectKey);
        if (found) {
          await this.prisma.documentStorageObject.update({
            where: { id: row.id },
            data: { providerRef: found.ref },
          });
          recovered.push(row.id);
        }
      } catch {
        incomplete = true;
      }
    }

    // 3. Store objects no row knows.
    const unknown: { objectKey: string; ref: string }[] = [];
    try {
      const keys: { objectKey: string; ref: string }[] = [];
      for await (const object of store.list())
        keys.push({ objectKey: object.objectKey, ref: object.ref });
      for (let i = 0; i < keys.length; i += 500) {
        const batch = keys.slice(i, i + 500);
        const known = await this.prisma.documentStorageObject.findMany({
          where: { objectKey: { in: batch.map((k) => k.objectKey) } },
          select: { objectKey: true },
        });
        const knownKeys = new Set(known.map((k) => k.objectKey));
        unknown.push(...batch.filter((k) => !knownKeys.has(k.objectKey)));
      }
    } catch {
      incomplete = true;
    }

    // 4. Optionally, every committed version's object still exists unaltered.
    const problems: { storageObjectId: string; failure: string }[] = [];
    if (options.verify) {
      const committed = await this.prisma.documentStorageObject.findMany({
        where: { state: 'COMMITTED' },
        select: {
          id: true,
          provider: true,
          providerRef: true,
          objectKey: true,
          sha256: true,
          sizeBytes: true,
        },
        orderBy: { createdAt: 'asc' },
      });
      for (const row of committed) {
        if (row.provider !== store.provider || row.providerRef === null) {
          problems.push({ storageObjectId: row.id, failure: 'not_in_configured_store' });
          continue;
        }
        try {
          const meta = await store.stat(row.providerRef, row.objectKey);
          if (
            meta.sizeBytes !== row.sizeBytes ||
            (meta.sha256 !== null && meta.sha256 !== row.sha256)
          ) {
            problems.push({ storageObjectId: row.id, failure: 'altered' });
          }
        } catch (error) {
          const failure = error instanceof StorageError ? error.failure : 'UNEXPECTED';
          if (failure === 'UNAVAILABLE' || failure === 'AUTH') incomplete = true;
          problems.push({ storageObjectId: row.id, failure: failure.toLowerCase() });
        }
      }
    }

    const awaiting = await this.prisma.documentStorageObject.findMany({
      where: { state: 'ORPHANED' },
      select: { id: true, providerRef: true, failure: true },
      orderBy: { createdAt: 'asc' },
      take: 1000,
    });
    const report: ReconciliationReport = {
      provider: store.provider,
      stalePendingOrphaned: stale.map((r) => r.id),
      referencesRecovered: recovered,
      orphansAwaitingReview: awaiting,
      unknownStoreObjects: unknown,
      integrityProblems: problems,
      incomplete,
    };
    await this.audit.record({
      action: 'workforce.document.storage_reconciled',
      outcome: incomplete ? 'FAILURE' : 'SUCCESS',
      actor: { type: 'SYSTEM', label: 'documents-reconcile' },
      details: {
        provider: store.provider,
        stalePendingOrphaned: report.stalePendingOrphaned.length,
        referencesRecovered: recovered.length,
        orphansAwaitingReview: awaiting.length,
        unknownStoreObjects: unknown.length,
        integrityProblems: problems.length,
        verified: options.verify === true,
      },
    });
    return report;
  }

  /**
   * Record that a Shared Drive administrator has dealt with an orphaned object (removed it,
   * or kept it deliberately). HRMS itself never deletes it. The operator account must exist
   * and be active; the reason is audited.
   */
  async resolveOrphan(
    storageObjectId: string,
    operatorUserId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const operator = await tx.user.findUnique({
        where: { id: operatorUserId },
        select: { status: true },
      });
      if (operator?.status !== 'ACTIVE') throw new Error('The operator account must be active');
      const updated = await tx.$executeRaw`
        UPDATE document_storage_objects
        SET state = 'RESOLVED', resolved_by_id = ${operatorUserId}::uuid,
            resolved_at = ${this.clock.now()}::timestamptz, updated_at = now()
        WHERE id = ${storageObjectId}::uuid AND state = 'ORPHANED'`;
      if (updated !== 1) throw new Error('No orphaned storage object with this id');
      await this.audit.record(
        {
          action: 'workforce.document.orphan_resolved',
          outcome: 'SUCCESS',
          // Security review L7: run by an operator at the CLI, so the actor is the system; the
          // named administrator is recorded as a claim, not as the authenticated actor.
          actor: { type: 'SYSTEM', label: 'documents-resolve-orphan' },
          subject: { type: 'document_storage_object', id: storageObjectId },
          details: { statedOperatorUserId: operatorUserId },
          reason,
        },
        tx,
      );
    });
  }
}
