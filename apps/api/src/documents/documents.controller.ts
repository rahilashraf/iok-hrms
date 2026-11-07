import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ArchiveRecordRequest,
  archiveRecordRequestSchema,
  documentIdParamsSchema,
  type DocumentListQuery,
  documentListQuerySchema,
  type DocumentListResponse,
  type DocumentVerification,
  type DocumentVersionListQuery,
  documentVersionListQuerySchema,
  type DocumentVersionListResponse,
  type DocumentVersionParams,
  documentVersionParamsSchema,
  type ExpiringDocumentsQuery,
  expiringDocumentsQuerySchema,
  type ExpiringDocumentsResponse,
  idParamsSchema,
  type MyDocumentListResponse,
  type VerifyDocumentRequest,
  verifyDocumentRequestSchema,
  type WorkforceDocument,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import type { IdempotentResult } from '../common/idempotency/idempotency.service.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { attachmentDisposition } from './storage/upload-validation.js';
import {
  type DocumentContent,
  DocumentsService,
  type UploadedFile as File,
} from './documents.service.js';
import { DocumentFile, UploadGate } from './upload.js';

type Id = { id: string };

/**
 * Workforce documents (Phase 2, Batch 2.10; API-CONTRACTS §8). Routes declare the permission
 * for a resource; the service decides coverage in SQL (see `DocumentsService`). Every route
 * answers `503` while document storage is unavailable (P43).
 */
@Controller()
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get('people/:id/documents')
  @RequirePermissionsForResource('documents.read')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(documentListQuerySchema) q: DocumentListQuery,
  ): Promise<DocumentListResponse> {
    return this.documents.list(auth, p.id, q);
  }

  @Post('people/:id/documents')
  @RequirePermissionsForResource('documents.manage')
  @UseInterceptors(UploadGate, DocumentFile)
  async upload(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @Body() body: Record<string, unknown> | undefined,
    @UploadedFile() file: File | undefined,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WorkforceDocument> {
    return respond(res, await this.documents.upload(auth, p.id, body?.metadata, file, key));
  }

  @Get('documents/expiring')
  @RequirePermissionsForResource('documents.read')
  expiring(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(expiringDocumentsQuerySchema) q: ExpiringDocumentsQuery,
  ): Promise<ExpiringDocumentsResponse> {
    return this.documents.expiring(auth, q);
  }

  @Get('documents/:id/versions')
  @RequirePermissionsForResource('documents.read')
  versions(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentIdParamsSchema) p: Id,
    @ValidatedQuery(documentVersionListQuerySchema) q: DocumentVersionListQuery,
  ): Promise<DocumentVersionListResponse> {
    return this.documents.versions(auth, p.id, q);
  }

  @Post('documents/:id/versions')
  @RequirePermissionsForResource('documents.manage')
  @UseInterceptors(UploadGate, DocumentFile)
  async addVersion(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentIdParamsSchema) p: Id,
    @Body() body: Record<string, unknown> | undefined,
    @UploadedFile() file: File | undefined,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WorkforceDocument> {
    return respond(res, await this.documents.addVersion(auth, p.id, body?.metadata, file, key));
  }

  @Get('documents/:id/versions/:versionId/content')
  @RequirePermissionsForResource('documents.read')
  async content(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentVersionParamsSchema) p: DocumentVersionParams,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.documents.content(auth, p.id, p.versionId));
  }

  @Post('documents/:id/versions/:versionId/verifications')
  @RequirePermissionsForResource('documents.verify')
  verify(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentVersionParamsSchema) p: DocumentVersionParams,
    @ValidatedBody(verifyDocumentRequestSchema) body: VerifyDocumentRequest,
  ): Promise<DocumentVerification> {
    return this.documents.verify(auth, p.id, p.versionId, body);
  }

  @Post('documents/:id/archive')
  @HttpCode(200)
  @RequirePermissionsForResource('documents.manage')
  archive(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentIdParamsSchema) p: Id,
    @ValidatedBody(archiveRecordRequestSchema) body: ArchiveRecordRequest,
  ): Promise<WorkforceDocument> {
    return this.documents.archive(auth, p.id, body);
  }

  // Self-service ----------------------------------------------------------------

  @Get('me/documents')
  @RequirePermissionsForResource('documents.read')
  mine(@CurrentAuth() auth: AuthContext): Promise<MyDocumentListResponse> {
    return this.documents.mine(auth);
  }

  @Get('me/documents/:id/versions/:versionId/content')
  @RequirePermissionsForResource('documents.read')
  async myContent(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(documentVersionParamsSchema) p: DocumentVersionParams,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.documents.myContent(auth, p.id, p.versionId));
  }
}

function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}

/** Downloads only: attachment, the detected type, no sniffing, never cached. */
function send(res: Response, content: DocumentContent): void {
  res.status(200);
  res.setHeader('Content-Type', content.mediaType);
  res.setHeader('Content-Length', String(content.bytes.length));
  res.setHeader('Content-Disposition', attachmentDisposition(content.filename));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.end(content.bytes);
}
